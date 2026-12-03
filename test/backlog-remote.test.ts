import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticeFor } from '../src/notify/notice.js';
import type { EventRow } from '../src/store/types.js';
import {
  done,
  FakeGitHub,
  git,
  type Harness,
  harness,
  initRepo,
  TEST_AGENTS_YAML,
  tmpDir,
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

/** A second clone of the remote that commits `file` and pushes it; returns its commit. */
function pushFromElsewhere(remote: string, file: string): string {
  const other = tmpDir('ares1-other-');
  execFileSync('git', ['clone', '-q', remote, other]);
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'user.name', 'Other');
  writeFile(join(other, file), `${file}\n`);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', file);
  git(other, 'push', '-q', 'origin', 'main');
  return git(other, 'rev-parse', 'HEAD');
}

/** Commit `file` on the checked-out main of `dir`; returns the commit. */
function commitLocally(dir: string, file: string): string {
  writeFile(join(dir, file), `${file}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}

const GIT_EVENTS = [
  'github.pushed',
  'github.pulled',
  'github.pull_blocked',
  'github.diverged',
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

  it('records a divergence, pushing nothing until a human merges the two', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const theirs = pushFromElsewhere(remote, 'theirs.txt');
    const ours = commitLocally(t.repoDir, 'ours.txt');

    await t.master.backlog.poll();
    await t.master.backlog.poll();
    const diverged = eventsOf(t, 'github.diverged');
    expect(diverged.map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        branch: 'main',
        local: ours,
        remote: theirs,
        platform: 'git',
        remoteName: 'origin',
      },
      {
        repo: 'demo',
        branch: 'main',
        local: ours,
        remote: theirs,
        platform: 'git',
        remoteName: 'origin',
        repeated: true,
      },
    ]);
    // Told once, without an issue to keep open.
    const notice = noticeOf(diverged[0]);
    expect(notice?.kind).toBe('pull');
    expect(notice?.body).toContain('在此之前不推送');
    expect(notice?.body).not.toContain('issue');
    expect(noticeOf(diverged[1])).toBeNull();
    // Neither side moved.
    expect(remoteMain(remote)).toBe(theirs);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(ours);
    expect(eventsOf(t, 'github.pushed')).toHaveLength(1);
    expect(eventsOf(t, 'github.error')).toEqual([]);

    // Another local commit: another pair.
    const more = commitLocally(t.repoDir, 'more.txt');
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.diverged')[2]?.data).toEqual({
      repo: 'demo',
      branch: 'main',
      local: more,
      remote: theirs,
      platform: 'git',
      remoteName: 'origin',
    });
    expect(remoteMain(remote)).toBe(theirs);

    // A human merges the remote's commit in: ahead now, so it is pushed.
    git(t.repoDir, 'merge', '-q', '--no-edit', theirs);
    const merge = git(t.repoDir, 'rev-parse', 'main');
    await t.master.backlog.poll();
    expect(remoteMain(remote)).toBe(merge);
    expect(eventData(t, 'github.pushed')[1]).toMatchObject({ head: merge, platform: 'git' });
    expect(eventsOf(t, 'github.diverged')).toHaveLength(3);
    expect(t.master.backlog.status().lastError).toBeNull();
  });

  it('records a remote it cannot reach, telling the first failure in a row, and pushes once it can', async () => {
    const { t, remote } = await start();
    await t.master.backlog.poll();
    const missing = join(tmpDir('ares1-gone-'), 'nothing-here');
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    const merged = await mergeARun(t);

    await t.master.backlog.poll();
    // The fetch failed, then the push of what the Run merged: one streak.
    let errors = eventData(t, 'github.error');
    expect(errors).toEqual([
      {
        repo: 'demo',
        message: expect.stringContaining('从远端 origin 拉取 main 失败'),
        platform: 'git',
        remoteName: 'origin',
      },
      {
        repo: 'demo',
        message: expect.stringContaining('推送 main 到远端 origin 失败'),
        platform: 'git',
        remoteName: 'origin',
        repeated: true,
      },
    ]);
    const status = t.master.backlog.status();
    expect(status.lastError?.message).toContain('推送 main 到远端 origin 失败');
    // The work goes on: the poll recorded itself.
    expect(status.lastPollAt).not.toBeNull();

    await t.master.backlog.poll();
    errors = eventData(t, 'github.error');
    expect(errors.slice(2).map((d) => d.repeated)).toEqual([true, true]);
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
    expect(eventsOf(t, 'github.error')).toHaveLength(4);

    // Failing again later: a new streak, told again.
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error').slice(4)).toEqual([
      expect.not.objectContaining({ repeated: true }),
    ]);
  });

  it('forgets what it kept of a repo set to push: false, which neither pulls nor pushes', async () => {
    const { t } = await start();
    await t.master.backlog.poll();
    const missing = join(tmpDir('ares1-gone-'), 'nothing-here');
    git(t.repoDir, 'remote', 'set-url', 'origin', missing);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error')).toEqual([expect.not.objectContaining({ repeated: true })]);

    writeFile(join(t.home, 'config.yaml'), config({ push: false }));
    expect(t.master.configWatcher.reload()).toBe(true);
    await t.master.backlog.poll();
    expect(eventsOf(t, 'github.error')).toHaveLength(1);

    // Pushing again starts over: the fetch's failure starts a streak of its own, told again, and
    // the commit pushed before is forgotten, so the push is tried too.
    writeFile(join(t.home, 'config.yaml'), config());
    expect(t.master.configWatcher.reload()).toBe(true);
    await t.master.backlog.poll();
    expect(eventData(t, 'github.error').slice(1)).toEqual([
      expect.objectContaining({ message: expect.stringContaining('从远端 origin 拉取 main 失败') }),
      expect.objectContaining({
        message: expect.stringContaining('推送 main 到远端 origin 失败'),
        repeated: true,
      }),
    ]);
    expect(eventData(t, 'github.error')[1]).not.toHaveProperty('repeated');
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
      'github.error': 0,
    });
  });
});
