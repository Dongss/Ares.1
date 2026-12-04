import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../src/i18n.js';
import { noticeFor } from '../src/notify/notice.js';
import type { EventRow, Run } from '../src/store/types.js';
import {
  done,
  FakeGitHub,
  git,
  type Harness,
  harness,
  initRepo,
  TEST_AGENTS_YAML,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;

/**
 * demo in backlog.repos, its Runs merged by themselves; with `push` unless said otherwise, to its
 * default remote (origin) unless `remote` names another.
 */
const config = (opts: { push?: boolean; remote?: string } = {}) => `
backlog:
  repos:
    demo:
      template: dev
      scout: { agent: scout, auto: false }
      auto_merge: true
      push: ${opts.push ?? true}
${opts.remote === undefined ? '' : `      remote: ${opts.remote}`}
`;

let h: Harness | undefined;
let gh: FakeGitHub;

afterEach(async () => {
  await h?.close();
  h = undefined;
  setLang('zh');
});

/**
 * A Master whose repo demo (main checked out, one commit) has a bare repo as its remote origin,
 * with no branch yet. Its GitHub is fake, so that any call to it shows in `gh.calls`.
 */
async function start(cfg = config()): Promise<{ t: Harness; remote: string }> {
  const repoDir = initRepo();
  const remote = tmpDir('ares1-remote-');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repoDir, 'remote', 'add', 'origin', remote);
  gh = new FakeGitHub();
  h = await harness({ agents: AGENTS, config: cfg, github: gh, repoDir });
  let n = 0;
  // Each Run adds a file of its own, so that every Run has something to merge.
  h.scripts.coder = (ctx) => {
    n++;
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    writeFile(join(ctx.input.workdir, `run-${n}.txt`), `${n}\n`);
    return done(`写了 run-${n}.txt`);
  };
  return { t: h, remote };
}

/** A requirement written into demo's local backlog and started, once its Run merged. */
async function mergeARun(t: Harness, title = '加一个文件'): Promise<string> {
  const written = t.master.backlog.write('demo', { title, what: '加一个文件' });
  const runId = t.master.store.getProposal(written.id).runId ?? '';
  await t.waitStatus(runId, 'completed');
  return git(t.repoDir, 'rev-parse', 'main');
}

/** The commit the branch main points at on the bare repo `remote`; '' when it has none. */
const remoteMain = (remote: string) =>
  git(remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main');

/**
 * A second clone of the remote that commits `file` (holding `content`) and pushes it; returns its
 * commit.
 */
function pushFromElsewhere(remote: string, file: string, content = `${file}\n`): string {
  const other = tmpDir('ares1-other-');
  execFileSync('git', ['clone', '-q', remote, other]);
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'user.name', 'Other');
  writeFile(join(other, file), content);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', file);
  git(other, 'push', '-q', 'origin', 'main');
  return git(other, 'rev-parse', 'HEAD');
}

/** Commit `file` (holding `content`) on the checked-out main of `dir`; returns the commit. */
function commitLocally(dir: string, file: string, content = `${file}\n`): string {
  writeFile(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Whether commit `commit` is in the history of `branch` of the repo at `dir`. */
function hasCommit(dir: string, commit: string, branch = 'main'): boolean {
  try {
    git(dir, 'merge-base', '--is-ancestor', commit, branch);
    return true;
  } catch {
    return false;
  }
}

/** The parents of `commit` in the repo at `dir`, in order. */
const parentsOf = (dir: string, commit: string) =>
  git(dir, 'rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);

/**
 * The types of the events each transaction of the store records from now on, one list per
 * outermost transaction that recorded any.
 */
function recordTransactions(t: Harness): string[][] {
  const store = t.master.store;
  const recorded: string[][] = [];
  let open: string[] | undefined;
  const tx = store.tx.bind(store);
  vi.spyOn(store, 'tx').mockImplementation(((fn: () => unknown) => {
    if (open) return fn();
    open = [];
    try {
      return tx(fn);
    } finally {
      if (open.length > 0) recorded.push(open);
      open = undefined;
    }
  }) as typeof store.tx);
  store.bus.on('event', (e: EventRow) => open?.push(e.type));
  return recorded;
}

const GIT_EVENTS = [
  'github.pushed',
  'github.pulled',
  'github.pull_blocked',
  'github.diverged',
  'github.diverged_run',
  'github.merged_remote',
  'github.error',
] as const;

/** The global events of `type`, oldest first. */
const eventsOf = (t: Harness, type: string) => t.master.store.listGlobalEventsOfType(type);
const eventData = (t: Harness, type: string) => eventsOf(t, type).map((e) => e.data);
/** What a global event notifies (`noticeFor`); undefined for no event. */
const noticeOf = (e: EventRow | undefined) => (e ? noticeFor(e, undefined) : undefined);
/** How many events of the git remote there are, by type. */
const counts = (t: Harness) =>
  Object.fromEntries(GIT_EVENTS.map((type) => [type, eventsOf(t, type).length]));

describe('local backlog: pushing to and pulling from a git remote', () => {
  it('creates the branch on a remote without it, and pushes what a Run merged in the next round', async () => {
    const { t, remote } = await start();
    const first = git(t.repoDir, 'rev-parse', 'main');
    await t.master.backlog.poll();
    // The remote had no main: the push created it.
    expect(remoteMain(remote)).toBe(first);
    expect(eventData(t, 'github.pushed')).toEqual([
      { repo: 'demo', branch: 'main', head: first, platform: 'git', remoteName: 'origin' },
    ]);
    // The clone's remote-tracking branch follows.
    expect(git(t.repoDir, 'rev-parse', 'refs/remotes/origin/main')).toBe(first);

    const merged = await mergeARun(t);
    expect(merged).not.toBe(first);
    // Merged locally only, until the round.
    expect(remoteMain(remote)).toBe(first);
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merged);
    expect(eventData(t, 'github.pushed')[1]).toEqual({
      repo: 'demo',
      branch: 'main',
      head: merged,
      platform: 'git',
      remoteName: 'origin',
    });

    // Nothing moved since: nothing is pushed again.
    await t.master.backlog.poll();
    expect(counts(t)).toEqual({
      'github.pushed': 2,
      'github.pulled': 0,
      'github.pull_blocked': 0,
      'github.diverged': 0,
      'github.diverged_run': 0,
      'github.merged_remote': 0,
      'github.error': 0,
    });
    // Pushing is not news: nothing notifies.
    expect(eventsOf(t, 'github.pushed').map(noticeOf)).toEqual([null, null]);
    expect(t.master.backlog.status().lastError).toBeNull();
    expect(gh.calls).toEqual([]);
  });

  it('pulls and pushes with the work switch off too', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const merged = await mergeARun(t);
    t.master.store.setWorking(false);
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merged);

    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    await t.master.backlog.poll();
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(theirs);
  });

  it('pushes to the remote `remote` names', async () => {
    const repoDir = initRepo();
    const upstream = tmpDir('ares1-upstream-');
    git(upstream, 'init', '-q', '--bare', '-b', 'main');
    git(repoDir, 'remote', 'add', 'upstream', upstream);
    gh = new FakeGitHub();
    h = await harness({
      agents: AGENTS,
      config: config({ remote: 'upstream' }),
      github: gh,
      repoDir,
    });
    await h.master.backlog.poll();
    expect(remoteMain(upstream)).toBe(git(repoDir, 'rev-parse', 'main'));
    expect(eventData(h, 'github.pushed')[0]).toMatchObject({
      platform: 'git',
      remoteName: 'upstream',
    });
  });

  it("fast-forwards the target branch to the remote's new commits, and reads the templates again", async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const before = git(t.repoDir, 'rev-parse', 'main');
    const refresh = vi.spyOn(t.master.repoWorkflows, 'refresh');
    await t.master.backlog.poll();
    // Nothing pulled: only the read at the start of the round.
    expect(refresh).toHaveBeenCalledTimes(1);

    refresh.mockClear();
    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    await t.master.backlog.poll();
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(theirs);
    // The checked-out worktree moved with the branch.
    expect(git(t.repoDir, 'status', '--porcelain')).toBe('');
    expect(git(t.repoDir, 'show', 'HEAD:theirs.txt')).toBe('theirs.txt');
    expect(eventData(t, 'github.pulled')).toEqual([
      {
        repo: 'demo',
        branch: 'main',
        from: before,
        to: theirs,
        platform: 'git',
        remoteName: 'origin',
      },
    ]);
    expect(git(t.repoDir, 'rev-parse', 'refs/remotes/origin/main')).toBe(theirs);
    // The read at the start, the one github.pulled sets off, and the one before the Runs are
    // created, which the round waits for.
    expect(refresh).toHaveBeenCalledTimes(3);
    // The remote has it: it is not pushed back.
    expect(eventsOf(t, 'github.pushed')).toHaveLength(1);
    expect(noticeOf(eventsOf(t, 'github.pulled')[0])).toBeNull();

    // A Run built on it is pushed as a fast-forward.
    const merged = await mergeARun(t);
    expect(git(t.repoDir, 'merge-base', '--is-ancestor', theirs, merged)).toBe('');
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merged);
    expect(t.master.backlog.status().lastError).toBeNull();
  });

  it('records once that uncommitted changes where the target branch is checked out keep it from being pulled', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const before = git(t.repoDir, 'rev-parse', 'main');
    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    writeFile(join(t.repoDir, 'README.md'), '# changed by hand\n');

    await t.master.backlog.poll();
    await t.master.backlog.poll();
    await t.master.backlog.poll();
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(before);
    const blocked = eventsOf(t, 'github.pull_blocked');
    expect(blocked.map((e) => e.data)).toEqual([
      expect.objectContaining({
        repo: 'demo',
        branch: 'main',
        reason: 'dirty',
        status: ' M README.md',
        platform: 'git',
        remoteName: 'origin',
      }),
    ]);
    const notice = noticeOf(blocked[0]);
    expect(notice?.kind).toBe('pull');
    expect(notice?.body).toContain('远端仓库 origin 上的新提交');
    // The remote has a newer commit: the old one is not pushed over it.
    expect(eventsOf(t, 'github.pushed')).toHaveLength(1);
    expect(eventsOf(t, 'github.error')).toEqual([]);

    // The changes discarded: the next round pulls.
    git(t.repoDir, 'checkout', '--', 'README.md');
    await t.master.backlog.poll();
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(theirs);
    expect(eventsOf(t, 'github.pulled')).toHaveLength(1);

    // Blocked again later: recorded again, a new streak.
    pushFromElsewhere(remote, 'more.txt');
    writeFile(join(t.repoDir, 'README.md'), '# changed again\n');
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.pull_blocked')).toHaveLength(2);
  });

  it('records a remote it cannot reach, telling the first failure in a row, and pushes once it can', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const missing = join(tmpDir('ares1-gone-'), 'nothing-here');
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    const merged = await mergeARun(t);

    await t.master.backlog.poll();
    // The fetch failed, and the push of what the Run merged was not tried after it: it would
    // have failed the same way, one more error of the same streak.
    let errors = eventData(t, 'github.error');
    expect(errors).toEqual([
      {
        repo: 'demo',
        message: expect.stringContaining('从远端 origin 拉取 main 失败'),
        platform: 'git',
        remoteName: 'origin',
      },
    ]);
    const status = t.master.backlog.status();
    expect(status.lastError?.message).toContain('从远端 origin 拉取 main 失败');
    expect(status.repos[0]?.remoteSync?.error?.op).toBe('pull');
    // The work goes on: the poll recorded itself.
    expect(status.lastPollAt).not.toBeNull();

    await t.master.backlog.poll();
    errors = eventData(t, 'github.error');
    expect(errors.slice(1)).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('从远端 origin 拉取 main 失败'),
        repeated: true,
      }),
    ]);
    // Only the first notifies, naming the repo.
    const notices = eventsOf(t, 'github.error').map(noticeOf);
    expect(notices.filter((n) => n !== null)).toEqual([
      expect.objectContaining({ kind: 'github', title: expect.stringContaining('demo') }),
    ]);
    expect(notices[0]?.title).toContain('远端仓库访问失败');
    expect(remoteMain(remote)).not.toBe(merged);

    // Fixed: the next round pushes, and the error is gone.
    git(t.repoDir, 'remote', 'set-url', 'origin', remote);
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merged);
    expect(eventData(t, 'github.pushed').at(-1)).toMatchObject({ head: merged });
    expect(t.master.backlog.status().lastError).toBeNull();
    expect(eventsOf(t, 'github.error')).toHaveLength(2);

    // Failing again later: a new streak, told again.
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error').slice(2)).toEqual([
      expect.not.objectContaining({ repeated: true }),
    ]);
  });

  it('records a push the remote refuses while the fetch works, and pushes once it can', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    git(t.repoDir, 'remote', 'set-url', '--push', 'origin', join(tmpDir('ares1-gone-'), 'nope'));
    const merged = await mergeARun(t);

    await t.master.backlog.poll();
    expect(eventData(t, 'github.error')).toEqual([
      {
        repo: 'demo',
        message: expect.stringContaining('推送 main 到远端 origin 失败'),
        platform: 'git',
        remoteName: 'origin',
      },
    ]);
    const status = t.master.backlog.status();
    expect(status.lastError?.message).toContain('推送 main 到远端 origin 失败');
    expect(status.repos[0]?.remoteSync?.error?.op).toBe('push');
    expect(status.repos[0]?.remoteSync?.lastPull).not.toBeNull();
    expect(remoteMain(remote)).not.toBe(merged);

    // The fetch still reaches the remote, yet the streak goes on: the push failed again.
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error').slice(1)).toEqual([
      expect.objectContaining({ repeated: true }),
    ]);

    git(t.repoDir, 'remote', 'set-url', '--delete', '--push', 'origin', '.*');
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merged);
    expect(t.master.backlog.status().lastError).toBeNull();
    expect(eventsOf(t, 'github.error')).toHaveLength(2);
  });

  it('forgets what it kept of a repo set to push: false, which neither pulls nor pushes', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const missing = join(tmpDir('ares1-gone-'), 'nothing-here');
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error')).toEqual([expect.not.objectContaining({ repeated: true })]);

    writeFile(join(t.home, 'config.yaml'), config({ push: false }));
    expect(t.master.configWatcher.reload()).toBe(true);
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.error')).toHaveLength(1);

    // Pushing again starts over: the fetch's failure starts a streak of its own, told again.
    writeFile(join(t.home, 'config.yaml'), config());
    expect(t.master.configWatcher.reload()).toBe(true);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error').slice(1)).toEqual([
      expect.objectContaining({ message: expect.stringContaining('从远端 origin 拉取 main 失败') }),
    ]);
    expect(eventData(t, 'github.error')[1]).not.toHaveProperty('repeated');

    // And the commit pushed before is forgotten: once the remote is back, it is pushed again,
    // though the target branch has not moved.
    const pushes = eventsOf(t, 'github.pushed').length;
    git(t.repoDir, 'remote', 'set-url', 'origin', remote);
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.pushed')).toHaveLength(pushes + 1);
    expect(eventsOf(t, 'github.error')).toHaveLength(2);
  });

  it('neither pulls nor pushes a repo without push', async () => {
    const { t, remote } = await start(config({ push: false }));
    await t.master.backlog.poll();
    const merged = await mergeARun(t);
    await t.master.backlog.poll();
    // The remote never got a branch.
    expect(remoteMain(remote)).toBe('');

    // Nor is a commit there pulled.
    git(t.repoDir, 'push', '-q', 'origin', 'main');
    pushFromElsewhere(remote, 'theirs.txt');
    await t.master.backlog.poll();
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(merged);
    expect(counts(t)).toEqual({
      'github.pushed': 0,
      'github.pulled': 0,
      'github.pull_blocked': 0,
      'github.diverged': 0,
      'github.diverged_run': 0,
      'github.merged_remote': 0,
      'github.error': 0,
    });
  });
});

describe('local backlog: a target branch diverged from its git remote', () => {
  it("merges the remote's commits in by itself when they merge cleanly and the checks pass, and pushes the merge in the same round", async () => {
    const { t, remote } = await start();
    const out = tmpDir('ares1-checks-');
    // They pass only on the merge of both sides.
    t.master.store.updateRepo(t.repo.id, {
      verifyCommands: ['test -f theirs.txt && test -f ours.txt', `pwd >> ${out}/dirs`],
    });
    await t.master.backlog.poll();
    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    const ours = commitLocally(t.repoDir, 'ours.txt');
    const refresh = vi.spyOn(t.master.repoWorkflows, 'refresh');

    await t.master.backlog.poll();
    // The target branch is the merge of the two, the local commit first.
    const merge = git(t.repoDir, 'rev-parse', 'main');
    expect(parentsOf(t.repoDir, merge)).toEqual([ours, theirs]);
    expect(git(t.repoDir, 'log', '-1', '--format=%B', merge)).toContain('远端仓库 origin');
    // The checkout moved along.
    expect(git(t.repoDir, 'status', '--porcelain')).toBe('');
    expect(git(t.repoDir, 'show', 'HEAD:theirs.txt')).toBe('theirs.txt');
    const merged = eventsOf(t, 'github.merged_remote');
    expect(merged.map((e) => [e.runId, e.data])).toEqual([
      [
        null,
        {
          repo: 'demo',
          branch: 'main',
          local: ours,
          remote: theirs,
          merge,
          platform: 'git',
          remoteName: 'origin',
        },
      ],
    ]);
    // Nothing for a human to do.
    expect(noticeOf(merged[0])).toBeNull();
    // Pushed in the same round.
    expect(remoteMain(remote)).toBe(merge);
    expect(eventData(t, 'github.pushed').at(-1)).toEqual({
      repo: 'demo',
      branch: 'main',
      head: merge,
      platform: 'git',
      remoteName: 'origin',
    });
    expect(git(t.repoDir, 'rev-parse', 'refs/remotes/origin/main')).toBe(merge);
    // As after a pull, the templates are read again before the round's Runs: at the start, the
    // read github.merged_remote sets off, and the one the round waits for.
    expect(refresh).toHaveBeenCalledTimes(3);
    // The checks ran once, in a temporary worktree deleted since.
    const dirs = readFileSync(join(out, 'dirs'), 'utf8').trim().split('\n');
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).toMatch(/ares1-merge-/);
    expect(existsSync(dirs[0] as string)).toBe(false);
    expect(t.master.store.listRuns()).toEqual([]);
    expect(eventsOf(t, 'github.diverged')).toEqual([]);
    expect(eventsOf(t, 'github.error')).toEqual([]);
    expect(t.master.backlog.status().lastError).toBeNull();

    // Nothing more to do in the next round.
    await t.master.backlog.poll();
    expect(counts(t)).toEqual({
      'github.pushed': 2,
      'github.pulled': 0,
      'github.pull_blocked': 0,
      'github.diverged': 0,
      'github.diverged_run': 0,
      'github.merged_remote': 1,
      'github.error': 0,
    });
    expect(readFileSync(join(out, 'dirs'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(gh.calls).toEqual([]);
  });

  it('hands a conflicting divergence to a Run of no proposal, tells it once, and pushes once the Run merged', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    // feature.txt, which the checks look for, on both sides.
    await mergeARun(t);
    await t.master.backlog.poll();
    const [proposal] = t.master.store.listProposals({ repoId: t.repo.id });
    if (!proposal) throw new Error('no proposal');

    // The merge Run's coding agent keeps both sides, once let go.
    let coding = 0;
    const seen: string[] = [];
    const prompts: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      coding++;
      prompts.push(ctx.input.prompt);
      const file = join(ctx.input.workdir, 'README.md');
      seen.push(readFileSync(file, 'utf8'));
      await held;
      writeFile(file, '# ours\n# theirs\n');
      return done('两边的改动都保留了');
    };
    // Both sides change README.md.
    const theirs = pushFromElsewhere(remote, 'README.md', '# theirs\n');
    const ours = commitLocally(t.repoDir, 'README.md', '# ours\n');
    const transactions = recordTransactions(t);

    await t.master.backlog.poll();
    // Neither side moved; nothing was pushed.
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(ours);
    expect(remoteMain(remote)).toBe(theirs);
    expect(eventsOf(t, 'github.pushed')).toHaveLength(2);
    expect(eventsOf(t, 'github.merged_remote')).toEqual([]);

    // One Run, of no issue and no proposal, merges the remote's commit.
    const run = t.master.store.listRuns().find((r) => r.mergeRemote !== null) as Run;
    expect(run).toMatchObject({ mergeRemote: theirs, issue: null, templateId: 'dev' });
    expect(t.master.store.listRuns()).toHaveLength(2);
    expect(t.master.store.proposalOfRun(run.id)).toBeUndefined();
    expect(t.master.store.listProposals().some((p) => p.runId === run.id)).toBe(false);
    expect(run.goal.split('\n')[0]).toContain('远端仓库 origin');
    expect(run.goal).not.toContain('GitHub');
    expect(run.goal).toContain('冲突的文件：README.md');

    const diverged = eventsOf(t, 'github.diverged');
    expect(diverged.map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        branch: 'main',
        local: ours,
        remote: theirs,
        conflict: true,
        files: ['README.md'],
        runId: run.id,
        platform: 'git',
        remoteName: 'origin',
      },
    ]);
    const created = eventsOf(t, 'github.diverged_run');
    expect(created.map((e) => [e.runId, e.data])).toEqual([
      [
        null,
        {
          repo: 'demo',
          branch: 'main',
          local: ours,
          remote: theirs,
          runId: run.id,
          platform: 'git',
          remoteName: 'origin',
        },
      ],
    ]);
    // Recorded together.
    expect(transactions).toContainEqual(['github.diverged', 'github.diverged_run']);
    // Told once, by github.diverged: a click opens the Run.
    const notice = noticeOf(diverged[0]);
    expect(notice).toMatchObject({ kind: 'pull', about: 'run', runId: run.id });
    expect(notice?.body).toContain(`已交给 Run ${run.id} 处理`);
    expect(notice?.body).toContain('在此之前不推送');
    expect(notice?.body).not.toContain('issue');
    expect(noticeOf(created[0])).toBeNull();
    // A merge that did not go through is no failure of the round.
    expect(t.master.backlog.status().lastError).toBeNull();
    expect(eventsOf(t, 'github.error')).toEqual([]);

    // The Master left the conflict in the file for the coding agent.
    await waitFor(() => coding === 1, 'the coding agent to start');
    expect(seen[0]).toMatch(/^<<<<<<< /m);

    // While the Run goes on, the same pair is not tried again, and nothing is pushed.
    await t.master.backlog.poll();
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.diverged')).toHaveLength(1);
    expect(eventsOf(t, 'github.pushed')).toHaveLength(2);

    // The local branch moves on: the new pair goes to the same Run, not told again.
    const ours2 = commitLocally(t.repoDir, 'ours2.txt');
    await t.master.backlog.poll();
    const later = eventsOf(t, 'github.diverged');
    expect(later).toHaveLength(2);
    expect(later[1]?.data).toMatchObject({
      local: ours2,
      remote: theirs,
      conflict: true,
      runId: run.id,
      repeated: true,
      platform: 'git',
    });
    expect(noticeOf(later[1])).toBeNull();
    expect(eventsOf(t, 'github.diverged_run')).toHaveLength(1);
    expect(t.master.store.listRuns()).toHaveLength(2);
    expect(remoteMain(remote)).toBe(theirs);

    // The agent merges, and the Run is reviewed and merged by itself (auto_merge).
    release();
    await t.waitStatus(run.id, 'completed');
    // What the coding agent was told and the merge check name the git remote, not GitHub.
    const short = theirs.slice(0, 7);
    expect(prompts[0]).toContain(
      `这个 Run 要把远端仓库 origin 上 main 的提交 ${short} 合并进本地的 main`,
    );
    expect(prompts[0]).toContain('本地 main 上的和远端仓库 origin 上的都不能丢');
    expect(prompts[0]).not.toContain('GitHub 上');
    const mergeChecks = t.master.store
      .listChecks(run.id)
      .filter((c) => c.kind === 'merge' && c.attemptId !== null);
    expect(mergeChecks.map((c) => [c.name, c.passed])).toEqual([
      [`合并远端仓库 origin 上 main 的提交 ${short}`, true],
    ]);
    const head = git(t.repoDir, 'rev-parse', 'main');
    expect(git(t.repoDir, 'show', 'main:README.md')).toBe('# ours\n# theirs');
    expect(hasCommit(t.repoDir, theirs)).toBe(true);
    expect(remoteMain(remote)).toBe(theirs);

    // The next round finds the target branch ahead and pushes it.
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(head);
    for (const commit of [ours, ours2, theirs]) expect(hasCommit(remote, commit)).toBe(true);
    expect(git(remote, 'show', 'main:README.md')).toBe('# ours\n# theirs');
    expect(eventData(t, 'github.pushed').at(-1)).toMatchObject({ head, platform: 'git' });
    expect(eventsOf(t, 'github.diverged')).toHaveLength(2);
    expect(eventsOf(t, 'github.merged_remote')).toEqual([]);
    expect(t.master.backlog.status().lastError).toBeNull();
    // The proposal's attempts were not touched by the merge Run.
    expect(t.master.store.getProposal(proposal.id)).toMatchObject({
      status: 'accepted',
      attempt: 1,
      redo: null,
      runId: proposal.runId,
    });
    expect(gh.calls).toEqual([]);
  });

  it('does not merge the same pair of commits again once it failed, until either side moves on', async () => {
    const { t, remote } = await start();
    // The merge Run stays in the queue, its own checks not run.
    t.master.engine.setWorking(false);
    const out = tmpDir('ares1-checks-');
    // Fails on any merge, counting each run.
    t.master.store.updateRepo(t.repo.id, { verifyCommands: [`echo x >> ${out}/runs && exit 1`] });
    await t.master.backlog.poll();
    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    const ours = commitLocally(t.repoDir, 'ours.txt');
    const checks = () => readFileSync(join(out, 'runs'), 'utf8').trim().split('\n').length;
    const log = join(t.master.paths.logsDir, 'github-merge-demo.log');
    /** The pair of commits the last merge was of, from the first line of its log. */
    const lastMerged = () => readFileSync(log, 'utf8').split('\n')[0];

    for (let i = 0; i < 3; i++) await t.master.backlog.poll();
    expect(checks()).toBe(1);
    expect(lastMerged()).toMatch(new RegExp(`^# ${ours} \\+ ${theirs} -> [0-9a-f]{40}$`));
    const [run] = t.master.store.listRuns();
    if (!run) throw new Error('no run');
    expect(run).toMatchObject({ mergeRemote: theirs, issue: null, status: 'queued' });
    const diverged = eventsOf(t, 'github.diverged');
    expect(diverged.map((e) => e.data)).toEqual([
      expect.objectContaining({
        local: ours,
        remote: theirs,
        failed: expect.objectContaining({
          command: `echo x >> ${out}/runs && exit 1`,
          kind: 'verify',
          exitCode: 1,
          timedOut: false,
        }),
        log,
        runId: run.id,
        platform: 'git',
        remoteName: 'origin',
      }),
    ]);
    expect(eventsOf(t, 'github.diverged_run')).toHaveLength(1);
    // Nothing pushed but the first round's, and no failure of the rounds.
    expect(remoteMain(remote)).toBe(theirs);
    expect(eventsOf(t, 'github.pushed')).toHaveLength(1);
    expect(eventsOf(t, 'github.error')).toEqual([]);
    expect(t.master.backlog.status().lastError).toBeNull();

    // A new local commit: the new pair is tried once, and goes to the same Run.
    const ours2 = commitLocally(t.repoDir, 'ours2.txt');
    await t.master.backlog.poll();
    await t.master.backlog.poll();
    expect(checks()).toBe(2);
    expect(lastMerged()).toContain(`# ${ours2} + ${theirs} -> `);
    // A new commit on the remote: tried once too.
    const theirs2 = pushFromElsewhere(remote, 'theirs2.txt');
    await t.master.backlog.poll();
    await t.master.backlog.poll();
    expect(checks()).toBe(3);
    expect(lastMerged()).toContain(`# ${ours2} + ${theirs2} -> `);
    expect(eventData(t, 'github.diverged').slice(1)).toEqual([
      expect.objectContaining({ local: ours2, remote: theirs, runId: run.id, repeated: true }),
      expect.objectContaining({ local: ours2, remote: theirs2, runId: run.id, repeated: true }),
    ]);
    expect(eventsOf(t, 'github.diverged').map(noticeOf).slice(1)).toEqual([null, null]);
    expect(t.master.store.listRuns()).toHaveLength(1);
    expect(eventsOf(t, 'github.pushed')).toHaveLength(1);
    expect(t.master.backlog.status().lastError).toBeNull();

    // The Run is terminated: a human is asked to merge, once, and the pair is not tried again.
    await t.master.engine.cancel(run.id);
    await t.master.backlog.poll();
    await t.master.backlog.poll();
    expect(checks()).toBe(3);
    const asked = eventsOf(t, 'github.diverged').slice(3);
    expect(asked.map((e) => e.data)).toEqual([
      expect.objectContaining({ local: ours2, remote: theirs2, failed: expect.anything() }),
    ]);
    expect(asked[0]?.data).not.toHaveProperty('runId');
    expect(asked[0]?.data).not.toHaveProperty('repeated');
    expect(noticeOf(asked[0])?.body).toContain('手动合并');
    expect(t.master.store.listRuns()).toHaveLength(1);

    // A human merges the two: ahead now, so it is pushed.
    git(t.repoDir, 'merge', '-q', '--no-edit', theirs2);
    const merge = git(t.repoDir, 'rev-parse', 'main');
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merge);
    expect(eventData(t, 'github.pushed').at(-1)).toMatchObject({ head: merge, platform: 'git' });
    expect(eventsOf(t, 'github.diverged')).toHaveLength(4);
    expect(checks()).toBe(3);
    expect(t.master.backlog.status().lastError).toBeNull();
  });

  it("names the git remote when a merge Run's commit is missing, and when the target branch has it already", async () => {
    const { t } = await start();
    const mergeRun = (commit: string) =>
      t.master.engine.createRun({
        repo: 'demo',
        template: 'dev',
        goal: '合并远端仓库 origin 上的提交',
        mergeRemote: commit,
      });

    const missing = '0123456789abcdef0123456789abcdef01234567';
    const failed = await t.waitStatus(mergeRun(missing).id, 'failed');
    expect(failed.error).toContain(
      `要合并的远端仓库 origin 上 main 的提交 ${missing} 在仓库里找不到`,
    );
    expect(failed.error).toContain('请手动合并远端仓库 origin 上的 main');
    expect(failed.error).not.toContain('GitHub');

    // The target branch has the commit: the Run completes, its event naming the remote.
    const head = git(t.repoDir, 'rev-parse', 'main');
    const obsolete = mergeRun(head);
    await t.waitStatus(obsolete.id, 'completed');
    const recorded = t.master.store
      .listEvents(obsolete.id)
      .filter((e) => e.type === 'run.merge_remote_obsolete');
    expect(recorded.map((e) => e.data)).toEqual([
      {
        remote: head,
        target: 'main',
        targetHead: head,
        stageId: null,
        platform: 'git',
        remoteName: 'origin',
      },
    ]);
    expect(gh.calls).toEqual([]);
  });

  it("names the git remote in English when a merge Run's commit is missing", async () => {
    const { t } = await start(`language: en\n${config()}`);
    const missing = '0123456789abcdef0123456789abcdef01234567';
    const run = t.master.engine.createRun({
      repo: 'demo',
      template: 'dev',
      goal: 'Merge a commit from the remote origin',
      mergeRemote: missing,
    });
    const failed = await t.waitStatus(run.id, 'failed');
    expect(failed.error).toContain(`Commit ${missing} from main on the remote origin`);
    expect(failed.error).toContain('Merge main from the remote origin by hand');
    expect(failed.error).not.toContain('GitHub');
    expect(failed.error).not.toMatch(/[一-鿿]/);
  });
});
