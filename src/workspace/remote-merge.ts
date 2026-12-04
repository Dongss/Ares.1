// What happens when a repo's target branch and the same branch on its remote diverge, each with
// commits the other lacks, whatever the remote is: the project on GitHub or GitLab, or a plain git
// remote of the local backlog. The Master merges the remote's commits in by itself in a temporary
// worktree and fast-forwards the target branch to the merge once the repo's checks pass on it;
// when the merge conflicts or a check fails, it is handed to a Run whose coding agent merges, or
// left to a human when no Run can. Pulling, pushing and finding the divergence are `TargetSync`'s
// (target-sync.ts); what is platform's (the events' fields, the remote's name in texts, the repo's
// settings) is the caller's (`RemoteMergeDeps`).

import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { prepareAgentEnv } from '../adapters/process.js';
import { issueRunOverrides } from '../config/flow.js';
import type { HomePaths, LoadedConfig } from '../config/load.js';
import { readRepoSecrets } from '../config/repo-env.js';
import type { WorkflowTemplate } from '../config/schema.js';
import type { Engine } from '../engine/engine.js';
import { redactForGitHub } from '../github/redact.js';
import { join as joinList, t, zhAfter } from '../i18n.js';
import type { Store } from '../store/store.js';
import { type ContainerProblemKind, FINISHED_RUN_STATUSES, type Repo } from '../store/types.js';
import { nowIso, tail } from '../util.js';
import {
  type CommandResult,
  commandContainer,
  environmentProblem,
  firstMissingCommand,
  runCommands,
} from '../verify/commands.js';
import {
  addDetachedWorktree,
  dropWorktree,
  isAncestor,
  mergeOrAbort,
  revParse,
  git as runGit,
  writeRepoFiles,
} from './git.js';
import { repoMerging, type TargetSync } from './target-sync.js';

/**
 * Start of the names of the temporary worktrees, in the system's temp directory, where the
 * remote's new commits are merged into a diverged target branch and checked.
 */
const MERGE_DIR_PREFIX = 'ares1-merge-';

/**
 * Message of the commit that merges the new commits of the remote (`host`, by the name people
 * know it by: GitHub or GitLab) into the local target branch. It may be pushed: `secrets` (the
 * values of the repo's variables and what its secret files hold) are masked, as in everything the
 * Master publishes.
 */
export function mergeRemoteMessage(
  branch: string,
  host = 'GitHub',
  secrets: readonly string[] = [],
): string {
  return redactForGitHub(
    t({
      zh: `合并${zhAfter(host)} 上 ${branch} 的新提交`,
      en: `Merge new commits from ${branch} on ${host}`,
    }),
    undefined,
    secrets,
  );
}

/** A check that failed on the Master's merge of the remote's commits, as github.diverged gives it. */
export interface FailedCheck {
  command: string;
  kind: 'setup' | 'verify';
  exitCode: number | null;
  timedOut: boolean;
  /**
   * The program it could not find, when that is why it failed; for a check meant for a container
   * of the repo's image (`container` set), what kept it from running there: the docker
   * executable, the image or the program not found in the image.
   */
  missing?: string;
  /**
   * Set with `missing` when the check was to run in a container of the repo's image
   * (`Repo.container`): what kept it from running there, as a blocked Run's `BlockInfo.container`
   * tells it. Left out: `missing` is not found in this machine's environment.
   */
  container?: ContainerProblemKind;
  /** `container`: the image the check was to run in. */
  image?: string;
  /** End of its output. */
  output: string;
}

/**
 * Why the Master's merge of the remote's commits into the target branch needs an agent
 * (`mergeRemote`): it conflicted in `files`, or a check failed on it (`failed`, its output in
 * `log`). The data of the github.diverged event, as it is.
 */
export type RemoteMergeFailure =
  | { conflict: true; files: string[] }
  | { failed: FailedCheck; log: string };

/** How much of a failed check's output the goal of a Run that merges the remote's commit quotes. */
const GOAL_OUTPUT_CHARS = 2000;

/** What the Master's merge ran into, as a list for the goal of the Run that takes it over. */
function mergeFailureLines(why: RemoteMergeFailure): string {
  if (!('failed' in why)) {
    return `- ${t({ zh: '冲突的文件：', en: 'Conflicted files: ' })}${joinList(why.files)}`;
  }
  const { failed } = why;
  const command =
    failed.kind === 'setup'
      ? t({ zh: '没通过的准备命令', en: 'Failed setup command' })
      : t({ zh: '没通过的检查命令', en: 'Failed verify command' });
  const how = failed.timedOut
    ? t({ zh: '（超时）', en: ' (timed out)' })
    : failed.exitCode !== null
      ? t({ zh: `（退出码 ${failed.exitCode}）`, en: ` (exit code ${failed.exitCode})` })
      : '';
  const lines = [
    `- ${command}${t({ zh: '：', en: ': ' })}\`${failed.command}\`${how}`,
    `- ${t({ zh: '日志：', en: 'Log: ' })}${why.log}`,
  ];
  const output = failed.output.trim();
  if (output) {
    const end = tail(output, GOAL_OUTPUT_CHARS);
    lines.push(
      `- ${t({ zh: '输出的最后部分：', en: 'End of its output:' })}\n\n\`\`\`\n${end}\n\`\`\``,
    );
  }
  return lines.join('\n');
}

/**
 * The goal of the Run the Master creates for an agent to merge commit `remote` of the target
 * branch `branch` on the remote (`host`: GitHub unless given) into the local one, at `local`,
 * when its own merge of the two did not go through (`why`). Written in the Master's language and
 * complete, so that the requirement assessment goes ahead without asking: what to merge, what to
 * keep, that the checks must pass afterwards, and what the Master's merge ran into.
 */
export function mergeRemoteGoal(input: {
  branch: string;
  local: string;
  remote: string;
  why: RemoteMergeFailure;
  host?: string;
}): string {
  const { branch, local, remote, why } = input;
  const host = input.host ?? 'GitHub';
  const r = remote.slice(0, 7);
  const l = local.slice(0, 7);
  const title = t({
    zh: `合并${zhAfter(host)} 上 ${branch} 的提交 ${r}`,
    en: `Merge commit ${r} from ${branch} on ${host}`,
  });
  const trouble =
    'failed' in why
      ? t({ zh: '合并后检查没通过', en: 'failed the checks' })
      : t({ zh: '有冲突', en: 'conflicted' });
  const intro = t({
    zh: `这是 Master 自动建的合并任务，不来自 issue。本地目标分支 ${branch} 和${zhAfter(host)} 上的 ${branch} 已经分叉，各有对方没有的提交；Master 自己合并两边时${trouble}，所以交给这个 Run 处理。合并进来之前，Master 不会把 ${branch} 推送到${zhAfter(host)}。`,
    en: `The Master created this merge task by itself; it comes from no issue. The local target branch ${branch} and ${branch} on ${host} have diverged, each with commits the other lacks, and the Master's own merge of the two ${trouble}, so this Run takes it over. Until it is merged in, the Master pushes nothing of ${branch} to ${host}.`,
  });
  const task = t({
    zh: `要做的：把${zhAfter(host)} 上 ${branch} 的提交 ${r}（完整的是 ${remote}）合并进本地目标分支 ${branch}（Master 合并时在 ${l}，完整的是 ${local}）。编码阶段开始时，Master 会在工作目录里执行 git merge --no-ff --no-commit ${remote}，把冲突留在文件里交给编码 Agent；合并提交由 Master 完成。`,
    en: `What to do: merge commit ${r} (in full, ${remote}) from ${branch} on ${host} into the local target branch ${branch} (at ${l} when the Master merged, in full ${local}). When the coding stage starts, the Master runs git merge --no-ff --no-commit ${remote} in the working directory and leaves the conflicts in the files for the coding agent; the Master makes the merge commit.`,
  });
  const rules = t({
    zh: `要求：
- 冲突时两边的改动都要保留：本地 ${branch} 上的和${zhAfter(host)} 上的都不能丢，把两边的意图合在一起，删掉所有冲突标记。
- 合并后仓库的检查命令要能通过。
- 只做这次合并需要的改动，不做别的需求。`,
    en: `Requirements:
- Where the two conflict, keep the changes of both sides: nothing of the local ${branch} or of ${host}'s may be lost; bring together what each side meant, and remove every conflict marker.
- After the merge, the repo's check commands must pass.
- Make only the changes this merge needs, nothing else.`,
  });
  const found = mergeFailureLines(why);
  const seen = t({
    zh: `Master 自己合并时的情况：\n${found}`,
    en: `What the Master's merge ran into:\n${found}`,
  });
  return [title, intro, task, rules, seen].join('\n\n');
}

/**
 * The target branch and the remote's, each with commits the other lacks, as last seen, and what
 * came of merging the two.
 */
interface Divergence {
  local: string;
  remote: string;
  /** When this pair was first seen diverged. */
  since: string;
  /**
   * What github.diverged has told since the two began to diverge: 'failed' once a hand merge was
   * asked for, 'run' once the merge was handed to the Run `reportedRun`, 'environment' once a
   * missing program was. Later records of what was told already do not notify again.
   */
  reported?: 'failed' | 'environment' | 'run';
  /** The Run told about when `reported` is 'run'. */
  reportedRun?: string;
  /**
   * What was missing when `reported` is 'environment' (`environmentKey`): something else missing
   * later is told anew.
   */
  reportedProblem?: string;
  /**
   * What came of merging this pair:
   * - failed: the merge conflicted or a check failed on it, recorded; not tried again;
   * - environment: a program the checks start is missing, or for checks meant for a container of
   *   the repo's image, docker or the image cannot run them, recorded; tried again each round, so
   *   that it goes on by itself once that is fixed.
   * Undefined: not tried yet, or put off.
   */
  outcome?: 'failed' | 'environment';
  /**
   * `outcome` environment: what was missing (`environmentKey`), recorded for this pair. Something
   * else missing in a later round (docker installed, and now its image cannot be run, say) is
   * recorded too.
   */
  problem?: string;
  /**
   * Why the merge of this pair failed, while the Run `handedTo` goes on with it: once the Run
   * ends without merging, a human is asked to merge, for this reason.
   */
  handed?: RemoteMergeFailure;
  /**
   * The Run the merge of this pair was handed to: the one created for `remote`, or the repo's
   * merge Run that was going on already, created for an earlier commit of the remote.
   */
  handedTo?: string;
  /**
   * The merge commit, checked, when fast-forwarding the target branch to it had to wait: the
   * next round tries the fast-forward again without merging and checking once more.
   */
  merge?: string;
}

/**
 * What an environment record of github.diverged (`RemoteMerge` of kind environment) says is
 * missing, to tell one such record from another: the program, or what kept the checks from
 * running in a container of the repo's image and the image.
 */
function environmentKey(data: Record<string, unknown>): string {
  const failed = (data.failed ?? {}) as Partial<FailedCheck>;
  return JSON.stringify([failed.missing ?? null, failed.container ?? null, failed.image ?? null]);
}

/** What merging the remote's commits into the target branch came to (`mergeRemote`). */
type RemoteMerge =
  | { kind: 'merged'; merge: string }
  /** Conflicts or failed checks; `data` goes into the github.diverged event. */
  | { kind: 'failed'; data: RemoteMergeFailure }
  /** A program the checks start is missing; `data` as for failed. */
  | { kind: 'environment'; data: Record<string, unknown> }
  /** Not tried, or cut short, for no fault of the commits (node gone, the Master stopping). */
  | { kind: 'later' };

/**
 * A check that failed on the merge, as the github.diverged event gives it; for one meant for a
 * container, what kept it from running there and the image, when that is why (`missing`).
 */
function failedCheck(
  result: CommandResult,
  kind: 'setup' | 'verify',
  missing?: string,
): FailedCheck {
  const container = missing && result.image !== undefined ? result.environment?.kind : undefined;
  return {
    command: result.command,
    kind,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    ...(missing ? { missing } : {}),
    ...(container ? { container, image: result.image } : {}),
    output: result.outputTail,
  };
}

/** What a Run that merges the remote's commits is created with, as the repo's settings say now. */
export interface MergeRunSettings {
  /** The template id the Run is created with: the repo's `template`. */
  templateId: string;
  /** The template it resolves to, with an agent stage to merge in. */
  template: WorkflowTemplate;
  /** The repo's `auto_merge`: the Run merges without approval, like the repo's other Runs. */
  autoMerge: boolean;
}

/** A divergence not merged yet, as `RemoteMerges.pending` gives it. */
export interface PendingDivergence {
  /** The target branch's commit. */
  local: string;
  /** The remote's commit. */
  remote: string;
  /** When this pair was first seen diverged. */
  since: string;
  /** Who merges the two now. */
  mergedBy: 'master' | 'run' | 'human';
  /** The Run merging them when `mergedBy` is 'run'. */
  runId: string | null;
}

/** What `RemoteMerges` works with, and what its caller decides for its remote. */
export interface RemoteMergeDeps {
  store: Store;
  engine: Engine;
  paths: HomePaths;
  /** The loaded config: the checks' timeout (`command_timeout_minutes`) and the docker `bins`. */
  config: () => LoadedConfig;
  /** The pulling and pushing of the target branches, whose fast-forward a merge goes through. */
  target: TargetSync;
  /**
   * Whether the node the Master runs on is gone: the checks of a merge of the remote's commits
   * then wait, as they would fail for the environment, not for the code.
   */
  nodeMissing?: () => boolean;
  /** Whether the caller is stopping: a checked merge is not fast-forwarded then. */
  stopping: () => boolean;
  /**
   * Record an event of the divergence of `repo` (github.diverged, github.diverged_run,
   * github.merged_remote): the caller adds to `data` what its remote puts there (the platform,
   * the remote's name).
   */
  event(type: string, data: Record<string, unknown>, repo: Repo): void;
  /**
   * The remote's name as people know it, in the merge commit's message and the merge Run's goal
   * (GitHub, GitLab).
   */
  hostName(repo: Repo): string;
  /**
   * The repo's settings for a Run that merges the remote's commits, read again when it is
   * created: null when a human merges instead (the repo no longer pushes, its template is missing
   * or has no agent stage to merge in).
   */
  runSettings(repo: Repo, name: string): MergeRunSettings | null;
}

/**
 * The repos whose target branch and the remote's diverged, and what the Master does about it:
 * merging the remote's commits in by itself, handing the merge to a Run, or asking a human.
 */
export class RemoteMerges {
  /**
   * Repos (by id) whose target branch and the one on the remote each have commits the other
   * lacks, as last seen. Nothing is pushed while it lasts (`has`); cleared once the divergence is
   * gone (`converged`), merged by the Master (`diverged`) or by a human.
   */
  private readonly divergences = new Map<string, Divergence>();
  /** Aborted when the Master stops: ends the checks of a merge of the remote's commits. */
  private readonly stopped = new AbortController();

  constructor(private readonly deps: RemoteMergeDeps) {}

  /** Whether the repo's target branch and the remote's diverge, not merged yet: nothing is pushed. */
  has(repoId: string): boolean {
    return this.divergences.has(repoId);
  }

  /**
   * The repo's divergence not merged yet (`has`), for the dashboard: the pair of commits, since
   * when, and who merges them now: the Master (not tried yet, or tried again each round until a
   * missing program is installed, or its merge waits to be fast-forwarded to), the Run `runId` it
   * was handed to while that goes on, or a human. Undefined when the two do not diverge.
   */
  pending(repoId: string): PendingDivergence | undefined {
    const divergence = this.divergences.get(repoId);
    if (!divergence) return undefined;
    const { local, remote, since, handedTo, outcome } = divergence;
    if (this.mergeRunGoesOn(handedTo)) {
      return { local, remote, since, mergedBy: 'run', runId: handedTo ?? null };
    }
    const mergedBy = outcome === 'failed' ? 'human' : 'master';
    return { local, remote, since, mergedBy, runId: null };
  }

  /** The two no longer diverge: the same, one ahead of the other, or no branch on the remote. */
  converged(repoId: string): void {
    this.divergences.delete(repoId);
  }

  /** Forget what was seen of the repo's divergence, as of one never seen. */
  forget(repoId: string): void {
    this.divergences.delete(repoId);
  }

  /** Ends the checks of a merge going on: the Master stops. */
  stop(): void {
    this.stopped.abort();
  }

  /**
   * The target branch (`local`) and the remote's (`remote`) have diverged. Nothing is pushed until
   * they are merged (`has`). The Master merges the remote's commits in by itself (`mergeRemote`)
   * and fast-forwards the target branch to the merge (`github.merged_remote`, not notified); the
   * push later in the round takes it to the remote. Not while a Run of the repo merges, looked at
   * again after the checks; a fast-forward that has to wait is tried again next round with the
   * same merge commit. When the merge conflicts or a check fails on it, the branch stays as it
   * is and the merge is not tried again for the same pair of commits. It is handed to a Run that
   * merges the remote's commits (`handToRun`): the repo's one that goes on already, whichever
   * commit it was created for, so that a repo has one merging at a time; else one created for
   * `remote` (`github.diverged_run`). The Run's coding agent finishes the merge, and once the Run
   * is merged the target branch has moved: the next round finds it ahead and pushes, or tries the
   * new pair (the remote's newer commit, when the Run merged an earlier one) like any. Without a
   * Run going on (none could be created, or the one it was handed to, found by its id, was
   * terminated or failed, at the time or later) a human merges. Either way it is recorded
   * (`github.diverged`, with the conflicted files or the failed command, and `runId` while a Run
   * has it). A check that cannot start for a missing program is recorded too, with no Run, but
   * tried again each round, to go on once it is installed; so is one meant for a container of the
   * repo's image that docker or the image cannot run. Each kind of record notifies once while the
   * divergence lasts (`repeated` on the others): handing it to a Run (once per Run), asking for a
   * hand merge, a missing program (once for each thing missing). A merge Run going on when the
   * Master's own merge goes through is left to the engine: once it finds the target branch has
   * the Run's commit, it completes the Run without starting another agent
   * (`run.merge_remote_obsolete`).
   */
  async diverged(repo: Repo, name: string, local: string, remote: string): Promise<void> {
    const seen = this.divergences.get(repo.id);
    const same = seen?.local === local && seen.remote === remote ? seen : undefined;
    if (same?.outcome === 'failed') {
      // The Run it was handed to ended without merging it: a human merges now.
      if (same.handed && !this.mergeRunGoesOn(same.handedTo)) {
        const why = same.handed;
        same.handed = undefined;
        same.handedTo = undefined;
        this.recordDiverged(repo, name, same, 'failed', why);
      }
      return;
    }
    const divergence: Divergence = same ?? {
      local,
      remote,
      since: nowIso(),
      reported: seen?.reported,
      reportedRun: seen?.reportedRun,
      reportedProblem: seen?.reportedProblem,
    };
    this.divergences.set(repo.id, divergence);
    let merge = divergence.merge;
    // A merge commit kept for long may have been garbage-collected meanwhile.
    if (merge && !(await revParse(repo.path, merge).catch(() => null))) merge = undefined;
    if (!merge) {
      const result = await this.mergeRemote(repo, local, remote);
      if (result.kind === 'later') return;
      if (result.kind !== 'merged') {
        this.deps.target.clearBlocked(repo);
        const before = divergence.outcome;
        divergence.outcome = result.kind;
        if (result.kind === 'environment') {
          // The same pair still missing the same program: recorded already.
          const problem = environmentKey(result.data);
          if (before !== 'environment' || divergence.problem !== problem) {
            divergence.problem = problem;
            this.recordDiverged(repo, name, divergence, 'environment', result.data);
          }
          return;
        }
        const run = await this.handToRun(repo, name, local, remote, result.data);
        if (run) {
          divergence.handed = result.data;
          divergence.handedTo = run.id;
        }
        this.recordDiverged(repo, name, divergence, 'failed', result.data, run ?? undefined);
        return;
      }
      merge = result.merge;
      divergence.merge = merge;
    }
    // Looked at again: a Run may have started merging while the checks ran.
    if (this.deps.stopping() || repoMerging(this.deps.store, repo)) return;
    if (!(await this.deps.target.fastForward(repo, merge))) return;
    this.divergences.delete(repo.id);
    this.deps.event(
      'github.merged_remote',
      { repo: name, branch: repo.targetBranch, local, remote, merge },
      repo,
    );
  }

  /**
   * The Run that merges the remote's commit `remote` into the repo's target branch, at `local`,
   * after the Master's own merge failed (`why`). At most one such Run of a repo merges at a time,
   * so that two agents never merge the remote's commits side by side, the later one running into
   * conflicts with the earlier: while the repo has one that has not finished
   * (`unfinishedMergeRemoteRuns`), whichever commit it was created for, the pair is handed to it,
   * and no Run is created. It merges its own commit; once it is merged the target branch has
   * moved, so the next round tries the new pair, by the Master's merge first, and hands it to a
   * new Run when that fails again. A Run whose commit the target branch has already does not
   * count: it has nothing left to merge, and completes without an agent when it next goes on
   * (`run.merge_remote_obsolete`), maybe only after a human, if it waits for one. Else a new one,
   * with `mergeRemoteGoal` and the repo's template, without approval before merging when
   * `auto_merge` is on, like the Runs of its issues (`runSettings`). One Run per commit, found
   * again after a restart (`runMergingRemote`). Null when a human merges instead: the repo's Run
   * for `remote` was terminated or failed, the repo no longer pushes, its template is missing or
   * has no agent stage to merge in, or the Run could not be created.
   */
  private async handToRun(
    repo: Repo,
    name: string,
    local: string,
    remote: string,
    why: RemoteMergeFailure,
  ): Promise<{ id: string; created: boolean } | null> {
    const store = this.deps.store;
    for (const going of store.unfinishedMergeRemoteRuns(repo.id)) {
      const merged = going.mergeRemote && (await isAncestor(repo.path, going.mergeRemote, local));
      if (!merged) return { id: going.id, created: false };
    }
    // Only finished ones are left for `remote`: it ended without merging, a human merges now.
    if (store.runMergingRemote(repo.id, remote)) return null;
    // Looked at again: the config may have changed while the merge was checked.
    const settings = this.deps.runSettings(repo, name);
    if (!settings) return null;
    try {
      const run = this.deps.engine.createRun({
        repo: repo.name,
        template: settings.templateId,
        goal: mergeRemoteGoal({
          branch: repo.targetBranch,
          local,
          remote,
          why,
          host: this.deps.hostName(repo),
        }),
        overrides: issueRunOverrides(settings.template, settings.autoMerge),
        mergeRemote: remote,
      });
      return { id: run.id, created: true };
    } catch {
      // The template turned out unusable: a human merges, as the github.diverged event asks.
      return null;
    }
  }

  /**
   * Whether the Run a pair was handed to (`handedTo`) goes on: by its id, since it may have been
   * created for another commit of the remote than the pair's.
   */
  private mergeRunGoesOn(runId: string | undefined): boolean {
    if (!runId) return false;
    return !FINISHED_RUN_STATUSES.includes(this.deps.store.getRun(runId).status);
  }

  /**
   * Record that the pair of `divergence` does not merge by itself (`github.diverged`, with
   * `data`): handed to the Run `run`, also recorded as created for it (`github.diverged_run`)
   * when it is new; else for a human to merge (`failed`), or until a missing program is installed
   * (`environment`). `repeated`, not notified, when the same was told while the divergence lasts:
   * the same Run, a hand merge, or a missing program after a Run or a hand merge, or after the
   * same was told missing (`environmentKey`).
   */
  private recordDiverged(
    repo: Repo,
    name: string,
    divergence: Divergence,
    kind: 'failed' | 'environment',
    data: RemoteMergeFailure | Record<string, unknown>,
    run?: { id: string; created: boolean },
  ): void {
    const reported = divergence.reported;
    let repeated: boolean;
    if (run) {
      repeated = reported === 'run' && divergence.reportedRun === run.id;
      divergence.reported = 'run';
      divergence.reportedRun = run.id;
    } else if (kind === 'failed') {
      repeated = reported === 'failed';
      divergence.reported = 'failed';
      divergence.reportedRun = undefined;
    } else {
      // Nothing to add while a hand merge was asked for, or a Run has the merge, or for what was
      // told missing already; something else missing is news.
      const problem = environmentKey(data);
      repeated =
        reported !== undefined &&
        (reported !== 'environment' || divergence.reportedProblem === problem);
      divergence.reported ??= 'environment';
      if (divergence.reported === 'environment') divergence.reportedProblem = problem;
    }
    const { local, remote } = divergence;
    const branch = repo.targetBranch;
    this.deps.store.tx(() => {
      this.deps.event(
        'github.diverged',
        {
          repo: name,
          branch,
          local,
          remote,
          ...data,
          ...(run ? { runId: run.id } : {}),
          ...(repeated ? { repeated: true } : {}),
        },
        repo,
      );
      if (run?.created) {
        this.deps.event(
          'github.diverged_run',
          { repo: name, branch, local, remote, runId: run.id },
          repo,
        );
      }
    });
  }

  /**
   * Merge the remote's commit `remote` into the target branch's `local` (`git merge --no-ff`,
   * with `mergeRemoteMessage`) in a temporary worktree in the system's temp directory, and run the
   * repo's setup and verify commands there on the result, as the Run's checks would: with the
   * environment agents get (no GitHub or GitLab credentials) with the repo's variables
   * (`readRepoSecrets`), in containers of the repo's image when it registered one, through the
   * docker executable config.yaml names (`commandContainer`): what kept a check from running
   * there (no docker, an image docker cannot run, a program the image lacks) is an environment
   * problem like a program missing here, its kind and the image in github.diverged's `failed`.
   * Its secret files are written into the worktree once merged (`writeRepoFiles`: a file not
   * written is said in the log and the Master's, by its path). The checks' output goes to
   * `github-merge-<repo>.log` under the logs directory; they are ended when the Master stops.
   * The values of those variables and what the repo's secret files
   * hold are masked in that log and in the output tails that github.diverged keeps. The worktree
   * is deleted whatever comes of it; the merge commit stays in the repo, to fast-forward the
   * branch to. A merge git cannot even start is thrown, to be reported like other failures and
   * tried again next round.
   */
  private async mergeRemote(repo: Repo, local: string, remote: string): Promise<RemoteMerge> {
    const commands = [...repo.setupCommands, ...repo.verifyCommands];
    // The checks would fail for the environment: tried again once node is back. Not those of a
    // container, which need no node of this machine's.
    if (commands.length > 0 && !repo.container && this.deps.nodeMissing?.()) {
      return { kind: 'later' };
    }
    const kindOf = (command: string) =>
      repo.setupCommands.includes(command) ? ('setup' as const) : ('verify' as const);
    // As a Run's checks get them: the repo's variables, which cannot undo the isolation, and what
    // to mask of them and of its secret files. With an image, the checks run in a container of
    // it, which gets the variables, and the docker CLI goes without them, so that none of them
    // (a DOCKER_HOST meant for the project's own tests, say) changes where or how docker runs it.
    const { paths } = this.deps;
    const cfg = this.deps.config();
    const { vars, files, secrets } = readRepoSecrets(paths, repo.id);
    const container = commandContainer(repo.container, cfg.master.bins, vars);
    const env = prepareAgentEnv(paths.agentGhConfigDir, container ? {} : vars);
    // With an image, only the docker executable: this machine's PATH says nothing of the image's.
    const missing = firstMissingCommand(commands, env, container);
    if (missing) {
      const failed = { command: missing.command, kind: kindOf(missing.command) };
      const where =
        missing.environment && container
          ? { container: missing.environment.kind, image: container.image }
          : {};
      return {
        kind: 'environment',
        data: { failed: { ...failed, missing: missing.missing, ...where } },
      };
    }
    const dir = mkdtempSync(join(tmpdir(), MERGE_DIR_PREFIX));
    try {
      await addDetachedWorktree(repo.path, dir, local);
      const message = mergeRemoteMessage(repo.targetBranch, this.deps.hostName(repo), secrets);
      const merged = await mergeOrAbort(dir, remote, message);
      if (!merged.ok) {
        if (merged.files.length === 0) throw new Error(merged.error);
        return { kind: 'failed', data: { conflict: true, files: merged.files } };
      }
      const merge = await revParse(dir, 'HEAD');
      if (commands.length === 0) return { kind: 'merged', merge };
      const logPath = join(paths.logsDir, `github-merge-${repo.name}.log`);
      mkdirSync(paths.logsDir, { recursive: true });
      writeFileSync(logPath, `# ${local} + ${remote} -> ${merge}\n`);
      // After the merge, which an untracked file in the way could stop, and before the checks,
      // which may read them as a Run's do. Dropped with the worktree.
      if (Object.keys(files).length > 0) {
        await writeRepoFiles(dir, files, (message) => {
          console.warn(message);
          appendFileSync(logPath, `# ${message}\n`);
        });
      }
      const opts = {
        timeoutMs: this.deps.config().master.defaults.command_timeout_minutes * 60_000,
        logPath,
        env,
        // Masked in the log and in the output tails, which github.diverged and a merge Run's
        // goal quote.
        secrets,
        signal: this.stopped.signal,
        ...(container ? { container } : {}),
      };
      const setup = await runCommands(repo.setupCommands, dir, opts);
      const failedSetup = setup.find((r) => !r.passed);
      const verify = failedSetup ? [] : await runCommands(repo.verifyCommands, dir, opts);
      if (this.stopped.signal.aborted) return { kind: 'later' };
      const failed = failedSetup ?? verify.find((r) => !r.passed);
      if (!failed) return { kind: 'merged', merge };
      const program = environmentProblem(failed, env) ?? undefined;
      const check = failedCheck(failed, failedSetup ? 'setup' : 'verify', program);
      const data = { failed: check, log: logPath };
      return program ? { kind: 'environment', data } : { kind: 'failed', data };
    } finally {
      await dropWorktree(repo.path, dir);
    }
  }
}

/**
 * Temporary worktrees of merges of the remote's commits (`RemoteMerges`) that a previous Master
 * did not get to delete, having stopped in the middle of the checks: the registered repos'
 * worktrees named like them in the system's temp directory.
 */
export async function removeLeftoverMergeDirs(store: Store): Promise<void> {
  const tmp = tmpdir();
  // git may give the path with the temp directory's symlinks resolved (macOS: /private/var).
  const parents = new Set([tmp, realpathSync(tmp)]);
  for (const repo of store.listRepos()) {
    let list: string;
    try {
      list = await runGit(repo.path, ['worktree', 'list', '--porcelain']);
    } catch {
      continue; // not a repo any more: nothing of ours in it
    }
    for (const line of list.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const path = line.slice('worktree '.length);
      if (basename(path).startsWith(MERGE_DIR_PREFIX) && parents.has(dirname(path))) {
        await dropWorktree(repo.path, path);
      }
    }
  }
}
