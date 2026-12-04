// Keeping a repo's local target branch in step with the same branch on a remote, whatever the
// remote is: the project on GitHub or GitLab (through the code host's client) or a plain git
// remote. The remote's commits are pulled by fast-forwarding, the target branch is pushed once
// it moved, and what was pushed and why a fast-forward was refused are remembered here. How the
// remote is reached is the caller's (`TargetTransport`; a plain git remote's is `gitTransport`),
// and so is what happens when the two diverge (`TargetSyncHooks.diverged`): that is handed to
// remote-merge.ts, where the Master merges by itself or hands the merge to a Run.

import type { Store } from '../store/store.js';
import type { Repo, Run } from '../store/types.js';
import {
  fastForwardBranch,
  fetchRemoteBranch,
  isAncestor,
  pushRemoteBranch,
  type RemoteGitOptions,
  revParse,
  setRemoteTracking,
} from './git.js';

/** How the target branch reaches its remote, for one repo. */
export interface TargetTransport {
  /**
   * Fetch `branch` of the remote into the clone at `path` and return the commit it points at;
   * null when the remote has no such branch (yet). No ref of the clone moves; the commit's
   * objects are in it. Errors are thrown.
   */
  fetch(path: string, branch: string): Promise<string | null>;
  /** Push `branch` of the clone at `path` to the remote. Errors are thrown. */
  push(path: string, branch: string): Promise<void>;
  /**
   * After a fetch or a push: the clone's remote-tracking branch of the target branch is set to
   * `head`, which the remote has, so that `git status` there stays honest.
   */
  track(head: string): Promise<void>;
}

/**
 * The transport of a plain git remote of the repo's clone, by its name (`remote`): the Master's
 * own git with this machine's credentials, never asking for a password (`fetchRemoteBranch`,
 * `pushRemoteBranch`), and the clone's remote-tracking branch of the target branch on that remote
 * kept in step (`setRemoteTracking`).
 */
export function gitTransport(
  repo: Pick<Repo, 'path' | 'targetBranch'>,
  remote: string,
  opts: RemoteGitOptions = {},
): TargetTransport {
  return {
    fetch: (path, branch) => fetchRemoteBranch(path, remote, branch, opts),
    push: (path, branch) => pushRemoteBranch(path, remote, branch, opts),
    track: (head) => setRemoteTracking(repo.path, remote, repo.targetBranch, head),
  };
}

/** What the caller of a `TargetSync` decides and records. */
export interface TargetSyncHooks {
  /**
   * Record an event of the target branch of `repo` (github.pulled, github.pushed,
   * github.pull_blocked): the caller adds to `data` what its remote puts there (the platform, the
   * remote's name).
   */
  event(type: string, data: Record<string, unknown>, repo: Repo): void;
  /** Whether some Run of the repo merges into its target branch now (`repoMerging`). */
  merging(repo: Repo): boolean;
  /**
   * The target branch (`local`) and the remote's (`remote`) have diverged, each with commits the
   * other lacks. What is done about it is remote-merge.ts' (`RemoteMerges.diverged`).
   */
  diverged(repo: Repo, local: string, remote: string): Promise<void>;
  /** The two no longer diverge: the same, one ahead of the other, or no branch on the remote. */
  converged(repo: Repo): void;
}

/**
 * The pulling and pushing of the repos' target branches, with what it remembers of them: the
 * commit last pushed, per repo path, and why a fast-forward was refused, per repo id. In memory
 * only: after a restart the first round fetches and pushes again.
 */
export class TargetSync {
  /** Target branch commit last pushed, per repo path. */
  private readonly pushed = new Map<string, string>();
  /**
   * Why fast-forwarding the target branch to the remote's was refused, per repo id, as recorded:
   * each reason once per streak, which ends with a round the pull is no longer refused in.
   */
  private readonly pullBlocked = new Map<string, string>();

  constructor(private readonly hooks: TargetSyncHooks) {}

  /**
   * Bring commits others pushed to the target branch on the remote into the local one, so that
   * later Runs build on them and the pushes keep fast-forwarding. Only while no Run of the repo
   * merges, so as not to race the engine for the branch (a merge that starts meanwhile is guarded
   * by fastForwardBranch's compare-and-swap). Runs going on merge the new commits as usual when
   * they merge. By the remote's commit (remote) and the local one (local):
   * - the remote has no such branch yet (a new, empty repo, or the branch was deleted): as local
   *   ahead, the push later in the round creates it;
   * - the same, or local ahead (not pushed yet): nothing to do, the push follows;
   * - local behind: fast-forwarded (`github.pulled`). The remote has it, so it is not pushed back,
   *   nor is the old commit while the fast-forward is refused because the branch is checked out
   *   with uncommitted changes (`github.pull_blocked`, each reason once per streak);
   * - diverged: left to the caller (`TargetSyncHooks.diverged`).
   * A fetch that fails is thrown.
   * Returns the remote's commit of the target branch as fetched: null when the remote has no
   * such branch, undefined when nothing was fetched (a Run merges).
   */
  async sync(repo: Repo, transport: TargetTransport): Promise<string | null | undefined> {
    if (this.hooks.merging(repo)) return undefined;
    const branch = repo.targetBranch;
    const remote = await transport.fetch(repo.path, branch);
    if (remote === null) {
      this.hooks.converged(repo);
      this.pullBlocked.delete(repo.id);
      // What was pushed is gone (or never was): the push later in the round creates it again.
      this.pushed.delete(repo.path);
      return null;
    }
    await transport.track(remote);
    const local = await revParse(repo.path, branch);
    if (remote === local || (await isAncestor(repo.path, remote, local))) {
      this.hooks.converged(repo);
      this.pullBlocked.delete(repo.id);
      return remote;
    }
    if (!(await isAncestor(repo.path, local, remote))) {
      await this.hooks.diverged(repo, local, remote);
      return remote;
    }
    this.hooks.converged(repo);
    // The remote has the local commit: pushing it would only be refused, as not a fast-forward.
    this.pushed.set(repo.path, local);
    // Looked at again: a Run may have started merging while the remote answered.
    if (this.hooks.merging(repo)) return remote;
    if (await this.fastForward(repo, remote)) {
      this.pushed.set(repo.path, remote);
      this.hooks.event('github.pulled', { repo: repo.name, branch, from: local, to: remote }, repo);
    }
    return remote;
  }

  /**
   * Push the target branch to the remote when it moved since the last push (`github.pushed`).
   * Returns whether it was pushed. A push that fails is thrown, and tried again next time.
   */
  async push(repo: Repo, transport: TargetTransport): Promise<boolean> {
    const branch = repo.targetBranch;
    const head = await revParse(repo.path, branch);
    if (this.pushed.get(repo.path) === head) return false;
    await transport.push(repo.path, branch);
    this.pushed.set(repo.path, head);
    this.hooks.event('github.pushed', { repo: repo.name, branch, head }, repo);
    await transport.track(head);
    return true;
  }

  /**
   * Fast-forward the target branch to `head` (fastForwardBranch); returns whether it moved. When
   * the branch moved on meanwhile it is left to the next round; when it is checked out with
   * uncommitted changes that is recorded (`github.pull_blocked`), each reason once per streak.
   */
  async fastForward(repo: Repo, head: string): Promise<boolean> {
    const ff = await fastForwardBranch(repo.path, repo.targetBranch, head);
    if (ff.ok) {
      this.pullBlocked.delete(repo.id);
      return true;
    }
    if (ff.reason === 'diverged') return false;
    if (this.pullBlocked.get(repo.id) === ff.reason) return false;
    this.pullBlocked.set(repo.id, ff.reason);
    this.hooks.event(
      'github.pull_blocked',
      {
        repo: repo.name,
        branch: repo.targetBranch,
        reason: ff.reason,
        worktree: ff.worktree,
        status: ff.status,
      },
      repo,
    );
    return false;
  }

  /**
   * Forget why the repo's fast-forward was refused, so that the next refusal is recorded again:
   * the streak ended some other way (the divergence went to a merge of its own).
   */
  clearBlocked(repo: Repo): void {
    this.pullBlocked.delete(repo.id);
  }

  /**
   * Forget everything of the repo, as of one never synced: the commit last pushed and why a
   * fast-forward was refused. For a repo that no longer pushes, or pushes elsewhere now.
   */
  forget(repo: Pick<Repo, 'id' | 'path'>): void {
    this.pushed.delete(repo.path);
    this.pullBlocked.delete(repo.id);
  }
}

/** The Run merges, or waits for the approval to merge: its current stage is a merge stage. */
export function runMerging(store: Store, run: Run): boolean {
  if (!run.currentStageRunId) return false;
  const sr = store.getStageRun(run.currentStageRunId);
  return run.template.stages.find((s) => s.id === sr.stageId)?.kind === 'merge';
}

/** Some Run of the repo is merging into its target branch now. */
export function repoMerging(store: Store, repo: Repo): boolean {
  return store.listRuns({ status: 'running', repoId: repo.id }).some((run) => {
    if (!run.currentStageRunId) return false;
    const sr = store.getStageRun(run.currentStageRunId);
    return sr.status === 'executing' && runMerging(store, run);
  });
}
