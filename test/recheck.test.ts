import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveRepoFiles, writeRepoEnv } from '../src/config/repo-env.js';
import { setLang } from '../src/i18n.js';
import { BaselineRecheckUndecided } from '../src/verify/recheck.js';
import { git, type Harness, harness, tmpDir, waitFor, writeFile } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  setLang('zh');
  await h?.close();
  h = undefined;
});

/** Commits `content` as `file` in `repo` and returns the commit. */
function commit(repo: string, file: string, content: string): string {
  writeFile(join(repo, file), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `change ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
}

/** The entries of `dir` named like a trial's (a recheck's are), none while it does not exist. */
const trialNamed = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('trial-')) : [];

/** The worktrees git knows of in `repo`, its own included. */
const worktrees = (repo: string) =>
  git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '));

/** The lines of `file`; none while it does not exist. */
const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

/** A command that waits until `go` is written in `gate`. */
const waitForGate = (gate: string) => `while [ ! -f ${gate}/go ]; do sleep 0.02; done`;

describe('BaselineRechecks', () => {
  /** The Master's rechecks, of the harness's engine. */
  const rechecks = () => (h as Harness).master.engine.rechecks;
  /** The worktrees and temporary directories named like a trial's, under worktrees/ and tmp/. */
  const leftovers = () => {
    const { worktreesDir, tmpDir: tmp } = (h as Harness).master.paths;
    return [...trialNamed(worktreesDir), ...trialNamed(tmp)];
  };

  it('fails when the command fails on the base commit too, passes when it passes there', async () => {
    h = await harness({ verifyCommands: [] });
    const out = tmpDir('ares1-recheck-out-');
    const broken = commit(h.repoDir, 'check.sh', 'echo "check: broken on purpose"\nexit 3\n');
    const fixed = commit(h.repoDir, 'check.sh', 'echo "check: fine"\n');
    const command = `pwd > ${out}/pwd && echo "$TMPDIR" > ${out}/tmp && sh check.sh`;

    const failed = await rechecks().recheck(h.repo, { commit: broken, phase: 'verify', command });
    expect(failed).toEqual({
      passed: false,
      phase: 'verify',
      command,
      outputTail: expect.stringContaining('check: broken on purpose'),
    });
    // In a worktree of its own named like a trial's, with a temporary directory of the same name.
    const worktree = basename(readFileSync(join(out, 'pwd'), 'utf8').trim());
    expect(worktree.startsWith(`trial-${h.repo.id}-recheck`)).toBe(true);
    const tmp = readFileSync(join(out, 'tmp'), 'utf8').trim();
    expect(tmp).toBe(join(h.master.paths.tmpDir, worktree));

    // The branch's head passes: the recheck runs on the commit it is given.
    const passed = await rechecks().recheck(h.repo, { commit: fixed, phase: 'verify', command });
    expect(passed).toEqual({
      passed: true,
      phase: 'verify',
      command,
      outputTail: expect.stringContaining('check: fine'),
    });
    // The log of the repo's rechecks has the latest one only.
    const log = readFileSync(join(h.master.paths.logsDir, 'recheck-demo.log'), 'utf8');
    expect(log).toContain(`# ${fixed} verify: ${command}`);
    expect(log).toContain('check: fine');
    expect(log).not.toContain('broken on purpose');

    // Nothing left behind: worktrees, temporary directories, git's list of worktrees.
    expect(leftovers()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    expect(rechecks().rechecking().size).toBe(0);
    expect(dirname(tmp)).toBe(h.master.paths.tmpDir);
  });

  it('runs only the setup commands for a setup command, and them first for a verify command', async () => {
    const out = tmpDir('ares1-recheck-out-');
    const setup = `echo setup >> ${out}/setup`;
    const verify = `echo verify >> ${out}/verify && exit 4`;
    h = await harness({ setupCommands: [setup], verifyCommands: [verify] });
    const head = git(h.repoDir, 'rev-parse', 'HEAD');

    const result = await rechecks().recheck(h.repo, {
      commit: head,
      phase: 'setup',
      command: setup,
    });
    expect(result).toMatchObject({ passed: true, phase: 'setup', command: setup });
    expect(lines(join(out, 'setup'))).toEqual(['setup']);
    expect(existsSync(join(out, 'verify'))).toBe(false);

    const failed = await rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: verify,
    });
    expect(failed).toMatchObject({ passed: false, phase: 'verify', command: verify });
    expect(lines(join(out, 'setup'))).toEqual(['setup', 'setup']);
    expect(lines(join(out, 'verify'))).toEqual(['verify']);
  });

  it('names the setup command that failed on the base commit, without running the verify command', async () => {
    const out = tmpDir('ares1-recheck-out-');
    const failing = 'echo "no deps here" && exit 2';
    h = await harness({ setupCommands: ['echo prepared', failing] });
    const head = git(h.repoDir, 'rev-parse', 'HEAD');
    const verify = `echo verify >> ${out}/verify`;

    const result = await rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: verify,
    });
    expect(result).toEqual({
      passed: false,
      phase: 'setup',
      command: failing,
      outputTail: expect.stringContaining('no deps here'),
    });
    expect(existsSync(join(out, 'verify'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('rechecks the same repo, commit, phase and command once, sharing the recheck under way', async () => {
    h = await harness({ verifyCommands: [] });
    const out = tmpDir('ares1-recheck-out-');
    const head = git(h.repoDir, 'rev-parse', 'HEAD');
    const command = `echo run >> ${out}/count && exit 1`;
    const input = { commit: head, phase: 'verify' as const, command };

    const first = rechecks().recheck(h.repo, input);
    const second = rechecks().recheck(h.repo, input);
    expect(second).toBe(first);
    expect(rechecks().rechecking()).toEqual(new Set([h.repo.id]));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.passed).toBe(false);
    expect(lines(join(out, 'count'))).toEqual(['run']);

    // Over, its result is kept: asked again, nothing runs.
    expect(await rechecks().recheck(h.repo, input)).toEqual(a);
    expect(lines(join(out, 'count'))).toEqual(['run']);

    // Another commit, or another phase, is another recheck.
    const next = commit(h.repoDir, 'other.txt', 'x\n');
    await rechecks().recheck(h.repo, { ...input, commit: next });
    expect(lines(join(out, 'count'))).toHaveLength(2);
    await rechecks().recheck(h.repo, { ...input, phase: 'setup' });
    // A setup command is not run itself: the repo has none, so it passes without running.
    expect(lines(join(out, 'count'))).toHaveLength(2);
    expect(rechecks().rechecking().size).toBe(0);
  });

  it('rechecks one command of a repo at a time, and idle waits for them all', async () => {
    h = await harness({ verifyCommands: [] });
    const out = tmpDir('ares1-recheck-out-');
    const gate = tmpDir('ares1-gate-');
    const head = git(h.repoDir, 'rev-parse', 'HEAD');

    const first = rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: waitForGate(gate),
    });
    const second = rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: `echo second >> ${out}/second`,
    });
    await waitFor(() => trialNamed(h?.master.paths.worktreesDir ?? '').length === 1, 'a recheck');
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The second waits for the first.
    expect(existsSync(join(out, 'second'))).toBe(false);
    expect(trialNamed(h.master.paths.worktreesDir)).toHaveLength(1);

    writeFile(join(gate, 'go'), '');
    await rechecks().idle();
    expect(rechecks().rechecking().size).toBe(0);
    expect((await first).passed).toBe(true);
    expect((await second).passed).toBe(true);
    expect(lines(join(out, 'second'))).toEqual(['second']);
    expect(leftovers()).toEqual([]);
  });

  it("writes the repo's secret files into the worktree and masks their values and its variables", async () => {
    h = await harness({ verifyCommands: [] });
    const key = 'sk-recheck-0a1b2c3d4e';
    const token = 'tok-recheck-9f8e7d6c';
    writeRepoEnv(h.master.paths, h.repo.id, { API_KEY: key });
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': `TOKEN=${token}\n` });
    const head = git(h.repoDir, 'rev-parse', 'HEAD');
    const command = 'grep TOKEN= .env && echo "key=$API_KEY" && exit 1';

    const result = await rechecks().recheck(h.repo, { commit: head, phase: 'verify', command });
    expect(result.passed).toBe(false);
    expect(result.outputTail).toContain('***');
    expect(result.outputTail).toContain('key=***');
    expect(result.outputTail).not.toContain(key);
    expect(result.outputTail).not.toContain(token);
    const log = readFileSync(join(h.master.paths.logsDir, 'recheck-demo.log'), 'utf8');
    expect(log).toContain('key=***');
    expect(log).not.toContain(key);
    expect(log).not.toContain(token);
    // The worktree with the file is gone.
    expect(leftovers()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
  });

  it("is left alone by the trials' sweep while it runs", async () => {
    h = await harness({ verifyCommands: [] });
    const { worktreesDir, tmpDir: tmp } = h.master.paths;
    const gate = tmpDir('ares1-gate-');
    const head = git(h.repoDir, 'rev-parse', 'HEAD');
    // Left by a Master that stopped, of a repo since removed: the sweep deletes them.
    writeFile(join(worktreesDir, 'trial-repo-0000000000-beef', 'file.txt'), 'x\n');
    writeFile(join(tmp, 'trial-repo-0000000000-beef', 'file.txt'), 'x\n');

    const running = rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: `${waitForGate(gate)} && exit 1`,
    });
    const ours = (dir: string) =>
      trialNamed(dir).filter((name) => name.startsWith(`trial-${h?.repo.id}-recheck`));
    await waitFor(() => ours(worktreesDir).length === 1, 'the recheck worktree');
    expect(ours(tmp)).toHaveLength(1);

    await h.master.trials.sweepLeftovers();
    expect(trialNamed(worktreesDir)).toEqual(ours(worktreesDir));
    expect(trialNamed(tmp)).toEqual(ours(tmp));
    expect(ours(worktreesDir)).toHaveLength(1);
    expect(ours(tmp)).toHaveLength(1);

    writeFile(join(gate, 'go'), '');
    expect((await running).passed).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('stops: the command is killed, the recheck decides nothing, and none starts after', async () => {
    h = await harness({ verifyCommands: [] });
    const gate = tmpDir('ares1-gate-');
    const head = git(h.repoDir, 'rev-parse', 'HEAD');
    const running = rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: waitForGate(gate),
    });
    running.catch(() => {});
    await waitFor(() => leftovers().length === 2, 'the recheck worktree and temporary directory');

    await rechecks().stop();
    await expect(running).rejects.toBeInstanceOf(BaselineRecheckUndecided);
    await expect(running).rejects.toMatchObject({ reason: 'stopped' });
    expect(leftovers()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    expect(rechecks().rechecking().size).toBe(0);

    await expect(
      rechecks().recheck(h.repo, { commit: head, phase: 'verify', command: 'true' }),
    ).rejects.toMatchObject({ reason: 'stopped' });
    expect(leftovers()).toEqual([]);
  });

  it('decides nothing when a program is missing or the commit is not there, and keeps no result', async () => {
    setLang('en');
    h = await harness({ verifyCommands: [] });
    const out = tmpDir('ares1-recheck-out-');
    const head = git(h.repoDir, 'rev-parse', 'HEAD');

    const missing = rechecks().recheck(h.repo, {
      commit: head,
      phase: 'verify',
      command: 'ares1-no-such-program --check',
    });
    await expect(missing).rejects.toMatchObject({ reason: 'environment' });
    const message = await missing.catch((err: Error) => err.message);
    expect(message).toContain('ares1-no-such-program');
    expect(message).not.toMatch(/\p{Script=Han}/u);
    expect(leftovers()).toEqual([]);

    const command = `echo run >> ${out}/count`;
    const gone = { commit: 'f'.repeat(40), phase: 'verify' as const, command };
    await expect(rechecks().recheck(h.repo, gone)).rejects.toMatchObject({ reason: 'error' });
    expect(lines(join(out, 'count'))).toEqual([]);
    expect(leftovers()).toEqual([]);
    // Not kept: asked again, it is tried again.
    const again = rechecks().recheck(h.repo, gone);
    expect(rechecks().rechecking()).toEqual(new Set([h.repo.id]));
    await expect(again).rejects.toMatchObject({ reason: 'error' });
  });
});
