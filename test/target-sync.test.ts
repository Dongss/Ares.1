import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { TemplateSchema } from '../src/config/schema.js';
import { Store } from '../src/store/store.js';
import type { Repo } from '../src/store/types.js';
import {
  gitTransport,
  repoMerging,
  runMerging,
  TargetSync,
  type TargetSyncHooks,
  type TargetTransport,
} from '../src/workspace/target-sync.js';
import { git, initRepo, tmpDir, writeFile } from './helpers.js';

const template = TemplateSchema.parse({
  id: 't',
  stages: [
    { id: 'code', agent: 'x' },
    { id: 'merge', kind: 'merge' },
  ],
});

/**
 * The repo's clone (`clone`, main checked out, with one commit), a bare repo as its remote
 * (`remote`, with no branch yet), and a transport that fetches from and pushes to the bare repo by
 * its path, counting the fetches and recording what it was told to track.
 */
interface Setup {
  store: Store;
  repo: Repo;
  clone: string;
  remote: string;
  transport: TargetTransport & { fetches: number; tracked: string[] };
  events: { type: string; data: Record<string, unknown> }[];
  hooks: TargetSyncHooks & {
    diverged: Mock<TargetSyncHooks['diverged']>;
    converged: Mock<TargetSyncHooks['converged']>;
  };
  sync: TargetSync;
  /** Called during each fetch, after the remote answered. */
  onFetch: { current: () => void };
}

let s: Setup;

function setup(): Setup {
  const clone = initRepo();
  const remote = tmpDir('ares1-remote-');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const store = new Store(join(tmpDir('ares1-db-'), 'ares1.db'));
  const repo = store.createRepo({
    name: 'r',
    path: clone,
    targetBranch: 'main',
    verifyCommands: [],
    setupCommands: [],
    mergeMode: 'direct',
  });
  const onFetch = { current: () => {} };
  const transport: Setup['transport'] = {
    fetches: 0,
    tracked: [],
    async fetch(path, branch) {
      transport.fetches++;
      const listed = git(path, 'ls-remote', remote, `refs/heads/${branch}`);
      if (!listed) return null;
      git(path, 'fetch', '-q', remote, `refs/heads/${branch}`);
      const head = git(path, 'rev-parse', 'FETCH_HEAD');
      onFetch.current();
      return head;
    },
    async push(path, branch) {
      git(path, 'push', '-q', remote, branch);
    },
    async track(head) {
      transport.tracked.push(head);
    },
  };
  const events: Setup['events'] = [];
  const hooks: Setup['hooks'] = {
    event: (type, data) => events.push({ type, data }),
    merging: (r) => repoMerging(store, r),
    diverged: vi.fn<TargetSyncHooks['diverged']>(async () => {}),
    converged: vi.fn<TargetSyncHooks['converged']>(),
  };
  return {
    store,
    repo,
    clone,
    remote,
    transport,
    events,
    hooks,
    sync: new TargetSync(hooks),
    onFetch,
  };
}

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

/** Commit `file` on the clone's checked-out main; returns the commit. */
function commitLocally(clone: string, file: string): string {
  writeFile(join(clone, file), `${file}\n`);
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', file);
  return git(clone, 'rev-parse', 'HEAD');
}

/** A running Run of the repo whose merge stage is executing now. */
function startMerging(store: Store, repo: Repo) {
  const run = store.createRun({
    repoId: repo.id,
    templateId: 't',
    template,
    goal: 'g',
    overrides: {},
  });
  const sr = store.createStageRun(run.id, 'merge', null);
  store.updateStageRun(sr.id, { status: 'executing' });
  return store.updateRun(run.id, { status: 'running', currentStageRunId: sr.id });
}

const types = () => s.events.map((e) => e.type);

beforeEach(() => {
  s = setup();
});

afterEach(() => {
  s.store.close();
});

describe('TargetSync', () => {
  it('creates the branch on a remote that has none, and pushes the same head once', async () => {
    expect(await s.sync.sync(s.repo, s.transport)).toBeNull();
    expect(s.hooks.converged).toHaveBeenCalledWith(s.repo);
    const head = git(s.clone, 'rev-parse', 'main');
    expect(await s.sync.push(s.repo, s.transport)).toBe(true);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(head);
    expect(s.events).toEqual([
      { type: 'github.pushed', data: { repo: 'r', branch: 'main', head } },
    ]);
    expect(s.transport.tracked).toEqual([head]);

    // Nothing moved: not pushed again.
    expect(await s.sync.push(s.repo, s.transport)).toBe(false);
    expect(types()).toEqual(['github.pushed']);

    // Moved: pushed again.
    const next = commitLocally(s.clone, 'b.txt');
    expect(await s.sync.push(s.repo, s.transport)).toBe(true);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(next);
    expect(types()).toEqual(['github.pushed', 'github.pushed']);
  });

  it('pushes again once the branch is gone from the remote', async () => {
    await s.sync.push(s.repo, s.transport);
    git(s.remote, 'update-ref', '-d', 'refs/heads/main');
    expect(await s.sync.sync(s.repo, s.transport)).toBeNull();
    expect(await s.sync.push(s.repo, s.transport)).toBe(true);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(git(s.clone, 'rev-parse', 'main'));
  });

  it('fast-forwards a branch behind the remote and records github.pulled', async () => {
    await s.sync.push(s.repo, s.transport);
    const from = git(s.clone, 'rev-parse', 'main');
    const to = pushFromElsewhere(s.remote, 'theirs.txt');
    expect(await s.sync.sync(s.repo, s.transport)).toBe(to);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(to);
    // The checkout moved along with the branch.
    expect(git(s.clone, 'status', '--porcelain')).toBe('');
    expect(s.events.at(-1)).toEqual({
      type: 'github.pulled',
      data: { repo: 'r', branch: 'main', from, to },
    });
    expect(s.transport.tracked.at(-1)).toBe(to);
    expect(s.hooks.converged).toHaveBeenCalled();
    expect(s.hooks.diverged).not.toHaveBeenCalled();
    // The remote has it: nothing to push back.
    expect(await s.sync.push(s.repo, s.transport)).toBe(false);
  });

  it('records github.pull_blocked once while the checkout has uncommitted changes', async () => {
    await s.sync.push(s.repo, s.transport);
    const local = git(s.clone, 'rev-parse', 'main');
    const to = pushFromElsewhere(s.remote, 'theirs.txt');
    writeFile(join(s.clone, 'README.md'), '# changed\n');

    expect(await s.sync.sync(s.repo, s.transport)).toBe(to);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(local);
    expect(types()).toEqual(['github.pushed', 'github.pull_blocked']);
    const blocked = s.events.at(-1)?.data;
    expect(blocked).toMatchObject({ repo: 'r', branch: 'main', reason: 'dirty' });
    expect(blocked?.status).toContain('README.md');
    expect(typeof blocked?.worktree).toBe('string');

    // The same streak: not recorded again, and the old commit is not pushed over the remote's.
    await s.sync.sync(s.repo, s.transport);
    expect(await s.sync.push(s.repo, s.transport)).toBe(false);
    expect(types()).toEqual(['github.pushed', 'github.pull_blocked']);

    // Cleared: fast-forwarded.
    git(s.clone, 'checkout', '--', 'README.md');
    await s.sync.sync(s.repo, s.transport);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(to);
    expect(types()).toEqual(['github.pushed', 'github.pull_blocked', 'github.pulled']);

    // A new streak is recorded again.
    const later = pushFromElsewhere(s.remote, 'later.txt');
    writeFile(join(s.clone, 'README.md'), '# changed again\n');
    expect(await s.sync.sync(s.repo, s.transport)).toBe(later);
    expect(types()).toEqual([
      'github.pushed',
      'github.pull_blocked',
      'github.pulled',
      'github.pull_blocked',
    ]);
  });

  it('leaves a branch ahead of the remote alone, for the push', async () => {
    await s.sync.push(s.repo, s.transport);
    const remote = git(s.remote, 'rev-parse', 'main');
    const local = commitLocally(s.clone, 'mine.txt');
    expect(await s.sync.sync(s.repo, s.transport)).toBe(remote);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(local);
    expect(s.hooks.converged).toHaveBeenCalledWith(s.repo);
    expect(types()).toEqual(['github.pushed']);
    expect(await s.sync.push(s.repo, s.transport)).toBe(true);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(local);
  });

  it('hands a divergence to the caller and moves nothing', async () => {
    await s.sync.push(s.repo, s.transport);
    const remote = pushFromElsewhere(s.remote, 'theirs.txt');
    const local = commitLocally(s.clone, 'mine.txt');
    s.hooks.converged.mockClear();
    expect(await s.sync.sync(s.repo, s.transport)).toBe(remote);
    expect(s.hooks.diverged).toHaveBeenCalledWith(s.repo, local, remote);
    expect(s.hooks.converged).not.toHaveBeenCalled();
    expect(git(s.clone, 'rev-parse', 'main')).toBe(local);
    expect(types()).toEqual(['github.pushed']);
  });

  it('fetches nothing while a Run of the repo merges', async () => {
    await s.sync.push(s.repo, s.transport);
    const local = git(s.clone, 'rev-parse', 'main');
    pushFromElsewhere(s.remote, 'theirs.txt');
    const run = startMerging(s.store, s.repo);
    expect(runMerging(s.store, run)).toBe(true);
    expect(repoMerging(s.store, s.repo)).toBe(true);

    expect(await s.sync.sync(s.repo, s.transport)).toBeUndefined();
    expect(s.transport.fetches).toBe(0);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(local);
    expect(types()).toEqual(['github.pushed']);
  });

  it('does not fast-forward when a Run starts merging while the remote answers', async () => {
    await s.sync.push(s.repo, s.transport);
    const local = git(s.clone, 'rev-parse', 'main');
    const to = pushFromElsewhere(s.remote, 'theirs.txt');
    s.onFetch.current = () => {
      startMerging(s.store, s.repo);
    };
    expect(await s.sync.sync(s.repo, s.transport)).toBe(to);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(local);
    expect(types()).toEqual(['github.pushed']);
    // The remote has the local commit already: not pushed again meanwhile.
    expect(await s.sync.push(s.repo, s.transport)).toBe(false);
  });

  it('counts only a Run whose merge stage is executing as merging the repo', () => {
    const run = s.store.createRun({
      repoId: s.repo.id,
      templateId: 't',
      template,
      goal: 'g',
      overrides: {},
    });
    expect(runMerging(s.store, run)).toBe(false);
    const code = s.store.createStageRun(run.id, 'code', null);
    s.store.updateStageRun(code.id, { status: 'executing' });
    const coding = s.store.updateRun(run.id, { status: 'running', currentStageRunId: code.id });
    expect(runMerging(s.store, coding)).toBe(false);
    expect(repoMerging(s.store, s.repo)).toBe(false);
    // On its merge stage, not executing it yet: the Run merges, the repo's branch does not move.
    const merge = s.store.createStageRun(run.id, 'merge', null);
    const pending = s.store.updateRun(run.id, { currentStageRunId: merge.id });
    expect(runMerging(s.store, pending)).toBe(true);
    expect(repoMerging(s.store, s.repo)).toBe(false);
    s.store.updateStageRun(merge.id, { status: 'executing' });
    expect(repoMerging(s.store, s.repo)).toBe(true);
  });
});

describe('gitTransport', () => {
  it('pushes to, fetches from and tracks a plain git remote of the clone by its name', async () => {
    git(s.clone, 'remote', 'add', 'upstream', s.remote);
    const transport = gitTransport(s.repo, 'upstream');
    const tracking = () => git(s.clone, 'rev-parse', 'refs/remotes/upstream/main');

    // No branch on the remote yet: the push creates it, and the clone tracks it.
    expect(await s.sync.sync(s.repo, transport)).toBeNull();
    const head = git(s.clone, 'rev-parse', 'main');
    expect(await s.sync.push(s.repo, transport)).toBe(true);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(head);
    expect(tracking()).toBe(head);

    // Pushed from elsewhere: fast-forwarded, tracked too.
    const to = pushFromElsewhere(s.remote, 'theirs.txt');
    expect(await s.sync.sync(s.repo, transport)).toBe(to);
    expect(git(s.clone, 'rev-parse', 'main')).toBe(to);
    expect(tracking()).toBe(to);
    expect(types()).toEqual(['github.pushed', 'github.pulled']);

    // A remote the clone does not have: thrown, for the caller to record.
    await expect(s.sync.sync(s.repo, gitTransport(s.repo, 'nosuch'))).rejects.toThrow(
      '从远端 nosuch 拉取 main 失败：仓库没有名为 nosuch 的远端',
    );
  });
});
