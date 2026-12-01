import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { prepareAgentEnv } from '../adapters/process.js';
import type { GitHubRepoStatus, GitHubStatus } from '../api/types.js';
import { mayAutoAccept, overBudget } from '../backlog/guard.js';
import {
  type ChildOutcome,
  closeoutSuggestions,
  followChildren,
  iterationSummary,
  recordAccepted,
  recordAdjustment,
  recordCancelled,
  recordDone,
} from '../backlog/iterations.js';
import {
  type FiledIteration,
  type FiledProposals,
  type KnownRequirements,
  notRegistered,
  type ProposalSource,
  type Scouting,
  type ScoutWait,
} from '../backlog/scouting.js';
import { brandName } from '../brand.js';
import {
  attemptsAllowed,
  effectiveDependencies,
  ITERATION_OPEN_STATUSES,
  isAutoAcceptable,
  issueRunOverrides,
  iterationKind,
  iterationStatusOf,
  MAX_ITERATION_CHILDREN,
  redoDueAt,
  replyTimeoutHours,
  repoDeliversByPr,
  rollbackTarget,
} from '../config/flow.js';
import {
  findTemplate,
  githubConfigKey,
  gitlabConfigKey,
  type HomePaths,
  type LoadedConfig,
} from '../config/load.js';
import { readRepoSecrets, repoSecretValues } from '../config/repo-env.js';
import type { GitHubRepoConfig, GitLabRepoConfig, WorkflowTemplate } from '../config/schema.js';
import { type Engine, InvalidStateError } from '../engine/engine.js';
import { storedRunTimes } from '../engine/times.js';
import type { ChangeRequest, ChangeRequestStatus, CodeHost, HostIssue } from '../host/code-host.js';
import { CodeHostFactory, type CodeHostPlatform } from '../host/factory.js';
import { join as joinList, t } from '../i18n.js';
import { NotFoundError, type RunIssueKey, type Store } from '../store/store.js';
import {
  type ContainerProblemKind,
  type DiscussionEntry,
  type EventRow,
  type FailedAttempt,
  FINISHED_RUN_STATUSES,
  type IssueRef,
  type Iteration,
  type IterationChild,
  type IterationStatus,
  type PrCloseReason,
  type Repo,
  type Run,
  type RunIssue,
  type Scout,
  type ScoutProposal,
  type UntrustedAuthor,
} from '../store/types.js';
import { errorMessage, nowIso, tail } from '../util.js';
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
  fastForwardBranch,
  isAncestor,
  mergeOrAbort,
  revParse,
  git as runGit,
  writeRepoFiles,
} from '../workspace/git.js';
import {
  type AddedStep,
  type AuthoredCommand,
  autoAcceptedComment,
  type CommandOutcome,
  type CommandState,
  checkPlanItem,
  closedWithIterationComment,
  commandReply,
  commandState,
  commandsAfterMaster,
  commandsFor,
  commandsReadInterval,
  discussionComment,
  type FailureOutcome,
  failedAttempt,
  goalChangedComment,
  goalFromIssue,
  hasReviewSuggestions,
  hasStatusLabel,
  type IterationText,
  isIterationSummaryComment,
  isMasterCommentBy,
  issueUpdate,
  isTrusted,
  iterationAdjustedComment,
  iterationAutoAcceptedComment,
  iterationBody,
  iterationChildBody,
  iterationSummaryComment,
  LABELS,
  labelDefs,
  markComment,
  parseDependsOn,
  planLists,
  proposalBody,
  pullRequestClosedComment,
  pullRequestComment,
  pullRequestReworkComment,
  pullRequestText,
  pullRequestUpdatedComment,
  redoStartedComment,
  repliesAfterMaster,
  revisedPlan,
  untrustedAuthor,
  untrustedGoalMessage,
  withDependsOn,
  withReviewSuggestions,
  withStatusLabel,
} from './issues.js';
import {
  type IgnoredReview,
  judgePullRequest,
  pullRequestPushPending,
  reworksDone,
} from './pr-rework.js';
import { maskSecrets, redactForGitHub } from './redact.js';
import {
  filedProposal,
  type IterationUpdate,
  issueDigest,
  type PlannedIteration,
  plannedChildren,
  proposalsHoldingScout,
  untriaged,
} from './scout.js';

/** How many of the latest closed issues the scout sees, done or not. */
const SCOUT_RECENT_CLOSED = 30;
/** How many issues closed as not planned the scout sees besides, with their reasons. */
const SCOUT_NOT_PLANNED = 300;
/**
 * How many different GitHub errors one streak of failures records (and notifies). Error messages
 * may carry what changes on every call, such as a request id; without a cap such a streak would
 * keep growing the set and keep notifying. Past it, the streak records no new github.error.
 */
const MAX_REPORTED_ERRORS = 20;

/**
 * Start of the names of the temporary worktrees, in the system's temp directory, where GitHub's
 * new commits are merged into a diverged target branch and checked.
 */
const MERGE_DIR_PREFIX = 'ares1-merge-';

/**
 * Message of the commit that merges the new commits of the code host (`host`, by the name people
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
      zh: `合并 ${host} 上 ${branch} 的新提交`,
      en: `Merge new commits from ${branch} on ${host}`,
    }),
    undefined,
    secrets,
  );
}

/** A check that failed on the Master's merge of GitHub's commits, as github.diverged gives it. */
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
 * Why the Master's merge of GitHub's commits into the target branch needs an agent
 * (`mergeRemote`): it conflicted in `files`, or a check failed on it (`failed`, its output in
 * `log`). The data of the github.diverged event, as it is.
 */
export type RemoteMergeFailure =
  | { conflict: true; files: string[] }
  | { failed: FailedCheck; log: string };

/** How much of a failed check's output the goal of a Run that merges GitHub's commit quotes. */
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
 * branch `branch` on the code host (`host`: GitHub unless given) into the local one, at `local`,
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
    zh: `合并 ${host} 上 ${branch} 的提交 ${r}`,
    en: `Merge commit ${r} from ${branch} on ${host}`,
  });
  const trouble =
    'failed' in why
      ? t({ zh: '合并后检查没通过', en: 'failed the checks' })
      : t({ zh: '有冲突', en: 'conflicted' });
  const intro = t({
    zh: `这是 Master 自动建的合并任务，不来自 issue。本地目标分支 ${branch} 和 ${host} 上的 ${branch} 已经分叉，各有对方没有的提交；Master 自己合并两边时${trouble}，所以交给这个 Run 处理。合并进来之前，Master 不会把 ${branch} 推送到 ${host}。`,
    en: `The Master created this merge task by itself; it comes from no issue. The local target branch ${branch} and ${branch} on ${host} have diverged, each with commits the other lacks, and the Master's own merge of the two ${trouble}, so this Run takes it over. Until it is merged in, the Master pushes nothing of ${branch} to ${host}.`,
  });
  const task = t({
    zh: `要做的：把 ${host} 上 ${branch} 的提交 ${r}（完整的是 ${remote}）合并进本地目标分支 ${branch}（Master 合并时在 ${l}，完整的是 ${local}）。编码阶段开始时，Master 会在工作目录里执行 git merge --no-ff --no-commit ${remote}，把冲突留在文件里交给编码 Agent；合并提交由 Master 完成。`,
    en: `What to do: merge commit ${r} (in full, ${remote}) from ${branch} on ${host} into the local target branch ${branch} (at ${l} when the Master merged, in full ${local}). When the coding stage starts, the Master runs git merge --no-ff --no-commit ${remote} in the working directory and leaves the conflicts in the files for the coding agent; the Master makes the merge commit.`,
  });
  const rules = t({
    zh: `要求：
- 冲突时两边的改动都要保留：本地 ${branch} 上的和 ${host} 上的都不能丢，把两边的意图合在一起，删掉所有冲突标记。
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
 * The target branch and GitHub's, each with commits the other lacks, as last seen, and what came
 * of merging the two.
 */
interface Divergence {
  local: string;
  remote: string;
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
   * merge Run that was going on already, created for an earlier commit of GitHub.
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

/** What merging GitHub's commits into the target branch came to (`mergeRemote`). */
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

/** A Run waiting for its pull request (deliver: pr), and the pull request, merged on GitHub. */
interface MergedPullRequest {
  run: Run;
  pr: ChangeRequest;
}

/** The pull request a Run's work was merged through, as recorded (`github.pr_merged`). */
interface MergedPullRequestRecord {
  number: number;
  url: string;
  mergeCommit: string | null;
}

/** What the Run recorded of its pull request's merge; undefined while it recorded none. */
function mergedPullRequestOf(store: Store, runId: string): MergedPullRequestRecord | undefined {
  const data = store.listEvents(runId).findLast((e) => e.type === 'github.pr_merged')?.data;
  if (!data || typeof data.number !== 'number' || typeof data.url !== 'string') return undefined;
  const mergeCommit = typeof data.mergeCommit === 'string' ? data.mergeCommit : null;
  return { number: data.number, url: data.url, mergeCommit };
}

/**
 * The events after which the pull request of a Run that ended without completing needs nothing
 * more of the Master: merged or closed on GitHub while the Run waited for it, closed by the
 * Master (`closeLeftPullRequest`), or found merged or closed by then.
 */
const PR_SETTLED_EVENTS: readonly string[] = [
  'github.pr_merged',
  'github.pr_closed',
  'github.pr_closed_by_master',
  'github.pr_found_closed',
];

/**
 * Why the Run ended without completing, for the comment the Master closes its pull request with:
 * failed, dropped by the requirement assessment, or terminated, as the bridge does it when its
 * issue was changed (`run.goal_changed`) or closed, by a human (`run.issue_closed`) or with its
 * iteration (`run.iteration_closed`), else by a human.
 */
function prCloseReason(run: Run, events: readonly EventRow[]): PrCloseReason {
  if (run.status === 'failed') return 'failed';
  if (run.status === 'dropped') return 'dropped';
  if (events.some((e) => e.type === 'run.goal_changed')) return 'restarted';
  if (events.some((e) => e.type === 'run.issue_closed' || e.type === 'run.iteration_closed')) {
    return 'issue_closed';
  }
  return 'cancelled';
}

/** Statuses of a step that is over: its issue is closed, nothing more to write on it. */
const STEP_OVER: readonly IterationChild['status'][] = ['done', 'failed', 'dropped'];

/** Whether every step of the iteration has its issue (its plan may still have to be written). */
function writtenOut(iteration: Pick<Iteration, 'children'>): boolean {
  return iteration.children.every((c) => c.issue !== undefined);
}

/**
 * The issues of the steps `child` depends on, in the order it names them: the dependencies it
 * really waits for (`effectiveDependencies`) that have their issue.
 */
function dependencyIssues(child: IterationChild, children: readonly IterationChild[]): number[] {
  return effectiveDependencies(child, children).flatMap((position) => {
    const issue = children.find((c) => c.position === position)?.issue;
    return issue ? [issue.number] : [];
  });
}

/**
 * What the issue of an iteration says, as recorded: a step without its issue yet by title, a
 * replaced one with the issue of the step that replaced it. Its kind is that of the steps not
 * replaced.
 */
function iterationText(iteration: Iteration): IterationText {
  const children = iteration.children;
  return {
    goal: iteration.goal,
    readmeGoal: iteration.readmeGoal,
    criteria: iteration.criteria,
    outOfScope: iteration.outOfScope,
    kind: iterationKind(children.filter((c) => c.replacedBy === undefined)),
    plan: children.map((c) => ({
      number: c.issue?.number ?? null,
      title: c.title,
      dependsOn: dependencyIssues(c, children),
      done: c.status === 'done',
      ...(c.replacedBy === undefined
        ? {}
        : {
            replacedBy: children.find((r) => r.position === c.replacedBy)?.issue?.number ?? null,
          }),
    })),
  };
}

/** Whether two lists of issue numbers name the same issues, whatever their order. */
function sameIssues(a: readonly number[], b: readonly number[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((n) => set.has(n));
}

/**
 * Which block a Run is stuck on, as its issue tells of it: two blocks with the same key are the
 * same to a human reading the issue.
 */
function blockKey(block: Run['blocked']): string {
  return block
    ? JSON.stringify([block.kind, block.taskId ?? null, block.stageRunId ?? null, block.message])
    : '';
}

/**
 * Whether the issue says what the Run is at: its status, and the discussion's questions when it
 * has some. Commands on the issue are read only then, for what the issue says.
 */
function issueCaughtUp(run: Run): boolean {
  return run.issueSynced === run.status && run.issueDiscussionSynced >= run.discussion.length;
}

/** What a Run that has not ended waits for, as the commands on its issue are read for it. */
interface CommandWait {
  state: CommandState;
  /** Tells this wait from another one with the same state: the approval, or the block. */
  key: string;
  /** state approval: the approval waited for, and its stage. */
  approvalId?: string;
  stageId?: string;
}

/**
 * Why a command was not carried out when the Run moved on from what it waited for (`before`)
 * while the issue's comments were read: the command was written for that.
 */
function movedOnReason(before: Run, now: Run): string {
  if (before.status === 'waiting_approval' && now.status === 'waiting_approval') {
    return t({
      zh: '读这条命令时，那次审批已经有了结果，Run 又在等下一次审批；命令是给上一次的。要审批这一次，请重新回复。',
      en: 'While the command was read, that approval was decided and the Run came to wait for the next one; the command was for the earlier one. To decide this one, reply again.',
    });
  }
  if (before.status === 'blocked' && now.status === 'blocked') {
    return t({
      zh: '读这条命令时，Run 已经又卡在了别的地方；命令是给上一次的。要处理这一次，请重新回复。',
      en: 'While the command was read, the Run came to be stuck on something else; the command was for the earlier block. To handle this one, reply again.',
    });
  }
  return t({
    zh: `读这条命令时 Run 的状态变了（现在是 ${now.status}），命令是给之前的状态的。还需要的话，请重新回复。`,
    en: `While the command was read, the Run's status changed (it is now ${now.status}); the command was for the earlier one. Reply again if still needed.`,
  });
}

/** The code hosts whose issues a bridge takes requirements from; each bridge works with one. */
export type HostPlatform = CodeHostPlatform;

/** A repo's settings in its platform's section of config.yaml (`github.repos` / `gitlab.repos`). */
type HostRepoConfig = GitHubRepoConfig | GitLabRepoConfig;

/** A platform's section of config.yaml (`github` / `gitlab`), as far as the bridge reads it. */
interface HostSection {
  account?: string | undefined;
  poll_minutes: number;
  repos: Record<string, HostRepoConfig>;
}

/** `poll_minutes` while the platform has no section. */
const DEFAULT_POLL_MINUTES = 5;

/**
 * The registered repo a text the bridge publishes is about, whose variables' values are masked
 * in it (`IssueBridge.publishable`): by id, as a Run, a scout and an iteration name it.
 */
type TextAbout = { repoId: string };

/**
 * The platform a bridge works with, and all the bridge reads of it: the platform's section of
 * config.yaml, the key of a repo's problems in the loaded config and where its settings are for
 * messages, the platform's client, the account the Master acts as there, and the project a repo's
 * issues are on.
 */
class BridgePlatform {
  private readonly hosts = new CodeHostFactory();
  /** The account the client acts as, for the client it was asked with. */
  private viewer: { host: CodeHost; login: string } | undefined;
  /** The projects resolved from the repos' remotes, per repo path. */
  private readonly resolved = new Map<string, string>();

  constructor(
    readonly platform: HostPlatform,
    private readonly config: () => LoadedConfig,
    /** The client tests pass; otherwise the factory's for the config. */
    private readonly injected: CodeHost | undefined,
  ) {}

  /** The platform's name as people know it, the same in every language. */
  get name(): string {
    return this.platform === 'github' ? 'GitHub' : 'GitLab';
  }

  /** The platform's section of config.yaml; undefined when config.yaml has none. */
  section(): HostSection | undefined {
    const master = this.config().master;
    return this.platform === 'github' ? master.github : master.gitlab;
  }

  /** The repo's settings in the platform's section; undefined when it is not there. */
  repoConfig(name: string): HostRepoConfig | undefined {
    return this.section()?.repos[name];
  }

  /** How often the bridge looks at the platform (`poll_minutes`). */
  pollMinutes(): number {
    return this.section()?.poll_minutes ?? DEFAULT_POLL_MINUTES;
  }

  /** Key of the repo's problems in the loaded config's `errors`. */
  configKey(name: string): string {
    return this.platform === 'github' ? githubConfigKey(name) : gitlabConfigKey(name);
  }

  /** Where the repos' settings are in config.yaml, for messages: `github.repos`. */
  reposPath(): string {
    return `${this.platform}.repos`;
  }

  /** Where the repo's settings are in config.yaml, for messages: `github.repos.<name>`. */
  configPath(name: string): string {
    return `${this.reposPath()}.${name}`;
  }

  /** The platform's client: gh or glab, as the account the section names. */
  client(): CodeHost {
    return this.injected ?? this.hosts.get(this.config().master, this.platform);
  }

  /**
   * Login of the account the Master acts as, which it trusts like a member of the repo: the
   * section's `account`, else the account the client is logged in as, asked once per client.
   */
  async masterLogin(): Promise<string> {
    const account = this.section()?.account;
    if (account) return account;
    const host = this.client();
    if (this.viewer?.host !== host) this.viewer = { host, login: await host.viewer() };
    return this.viewer.login;
  }

  /**
   * The project the repo's issues are on, as the platform names it: `issues_repo`, which a GitLab
   * repo always has; for a GitHub repo without it, resolved by gh from the repo's remotes, once.
   */
  async issuesRepo(repo: Repo, cfg: HostRepoConfig): Promise<string> {
    if (cfg.issues_repo) return cfg.issues_repo;
    let full = this.resolved.get(repo.path);
    if (!full) {
      full = await this.client().resolveRepo(repo.path);
      this.resolved.set(repo.path, full);
    }
    return full;
  }

  /** `issuesRepo` as known without asking: null while it is still to be resolved. */
  knownIssuesRepo(repo: Repo | undefined, cfg: HostRepoConfig): string | null {
    return cfg.issues_repo ?? (repo ? (this.resolved.get(repo.path) ?? null) : null);
  }

  /** The host the platform's git remotes point at: github.com, or the GitLab's `host`. */
  remoteHost(): string {
    if (this.platform === 'github') return 'github.com';
    return this.config().master.gitlab?.host ?? 'gitlab.com';
  }

  /**
   * Whether the Run's issue is on this platform (`RunIssue.platform`), so that this bridge, and
   * not the other platform's, follows it. False for a Run of no issue.
   */
  ownsRun(run: Pick<Run, 'issue'>): boolean {
    return run.issue !== null && (run.issue.platform ?? 'github') === this.platform;
  }

  /** What a Run's issue records of the platform: nothing on GitHub, as before GitLab was. */
  issueFields(): Pick<RunIssue, 'platform'> {
    return this.platform === 'gitlab' ? { platform: 'gitlab' } : {};
  }

  /**
   * Issue `number` of `repo` on this platform, as the store looks up its Runs: an issue of the
   * same path and number on the other platform is another issue.
   */
  issueRef(repo: string, number: number): RunIssueKey {
    return { repo, number, ...this.issueFields() };
  }

  /**
   * The data of an event the bridge records about the platform or an issue on it (`github.*`,
   * `issue.auto_accepted`), with `platform: 'gitlab'` on GitLab, so that the dashboard and the
   * notifications tell the two apart; GitHub's go without, as before.
   */
  eventData(data: Record<string, unknown>): Record<string, unknown> {
    return this.platform === 'gitlab' ? { ...data, platform: 'gitlab' } : data;
  }
}

export interface BridgeDeps {
  store: Store;
  engine: Engine;
  paths: HomePaths;
  config: () => LoadedConfig;
  /**
   * Runs the scouts, whose proposals the bridge files as issues; the Master starts and stops it.
   */
  scouting: Scouting;
  /**
   * The platform whose repos, those of its section of config.yaml, the bridge works on; GitHub
   * if omitted.
   */
  platform?: HostPlatform;
  /**
   * Tests pass a fake client of the platform; otherwise its client from the config: gh or glab,
   * as the section's account.
   */
  host?: CodeHost;
  /**
   * Whether the node the Master runs on is gone: the checks of a merge of GitHub's commits then
   * wait, as they would fail for the environment, not for the code.
   */
  nodeMissing?: () => boolean;
  /**
   * Read the templates the repos keep in .ares1/workflows/ again where their target branch
   * moved (`RepoWorkflows.refresh`); never rejects. Each poll does it before it creates Runs.
   */
  refreshTemplates?: () => Promise<void>;
}

/**
 * The issues of a code host as the backlog of the repos in its section of config.yaml: GitHub's
 * (`github.repos`), or GitLab's (`gitlab.repos`), one platform per bridge (`BridgePlatform`), each
 * polling on its own. The issue protocol is the same on both (labels, hidden markers, iterations,
 * src/github/issues.ts), and so are pull requests: a GitHub repo's with deliver: pr, a GitLab
 * repo's merge requests with deliver: mr (`repoDeliversByPr`).
 * - intake: an open issue labeled ares1:ready becomes a Run;
 * - sync: the Run's progress shows on the issue (labels, comments, closed when merged);
 * - stop: a human closing the issue terminates its unfinished Run, and the issue is left alone;
 * - redo: a failed Run is redone as a new Run told why it failed, after a wait that doubles with
 *   each attempt (see redoDueAt), up to `max_run_attempts` Runs per issue and within the day's
 *   budget; then the issue is closed with every failure's reason;
 * - discussion: the requirement assessment's questions and conclusion are posted on the issue,
 *   and a human's replies there go back to the Run;
 * - commands: on the issue of a Run that has not ended, a trusted human's `/ares1 approve`,
 *   `/ares1 reject <comment>`, `/ares1 retry [note]`, `/ares1 confirm`, `/ares1 resume` or
 *   `/ares1 cancel` does what the dashboard does when the Run takes it, answered on the issue;
 * - pull requests (deliver: pr, or mr on GitLab): a Run whose checks passed pushes its branch and
 *   opens a pull request into the target branch; once it is merged on the code host the target
 *   branch is pulled and the Run completes, once it is closed unmerged the Run fails; a Run that
 *   ends without completing has the pull request it left open closed, so that its redo's is the
 *   only one;
 * - scout: an AI reads the repo and its Run history and proposes issues, on demand or by itself
 *   whenever no Run of the repo goes on by itself (backing off while scouts find nothing or
 *   fail, waiting for the quota when its agent ran out of it, and capping the proposals and
 *   stuck Runs left for a human); proposals up to the configured risk are accepted without a
 *   human;
 * - iterations: a larger goal a scout planned becomes an issue labeled ares1:iteration whose
 *   plan lists its steps' issues; it is accepted as a whole (ares1:ready on it passes on to every
 *   step, auto-accept judges it by its riskiest and largest step), never becomes a Run itself,
 *   and a step gets its Run only once the issues it depends on are closed as completed. A step
 *   that failed for good or was closed by a human blocks it (notified) until it is reopened or a
 *   scout replaces it; a human closing the iteration's issue terminates and closes its steps not
 *   done; a scout's change to its plan is posted on it and its new steps filed.
 * Intake, auto-accept and automatic scouts only happen while the work switch is on.
 * The code host is only a mirror: failures are reported and retried on the next poll, never block
 * Runs.
 */
export class IssueBridge {
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  /** Syncs when the earliest wait before redoing a failed Run ends. */
  private redoTimer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  /** The platform the bridge works with, and what it reads of it. */
  private readonly platform: BridgePlatform;
  private readonly labelsReady = new Set<string>();
  /** Why no automatic scout started at the last poll, per repo name. */
  private readonly scoutWaiting = new Map<string, ScoutWait | null>();
  private lastPollAt: string | null = null;
  /** Target branch commit last pushed, per repo path. */
  private readonly pushed = new Map<string, string>();
  /**
   * Repos (by id) whose target branch and the one on GitHub each have commits the other lacks,
   * as last seen. Nothing is pushed while it lasts; cleared once the divergence is gone, merged
   * by the Master (see syncTarget) or by a human.
   */
  private readonly diverged = new Map<string, Divergence>();
  /** Aborted when the Master stops: ends the checks of a merge of GitHub's commits. */
  private readonly stopped = new AbortController();
  /**
   * Why fast-forwarding the target branch to GitHub's was refused, per repo id, as recorded:
   * each reason once per streak, which ends with a round the pull is no longer refused in.
   */
  private readonly pullBlocked = new Map<string, string>();
  private lastError: { message: string; at: string } | null = null;
  /**
   * The messages recorded as github.error since the last poll whose GitHub calls all went through.
   * A round calls GitHub for every step and repo, so two failures at once (one repo answering 404,
   * another 502) take turns: comparing with the last error only would record and notify each turn.
   */
  private readonly reportedErrors = new Set<string>();
  /**
   * Iterations (by id) whose issues a scout is writing out right now: a poll leaves them to it
   * rather than finishing them too (finishIterations), which would create their issues twice.
   */
  private readonly writing = new Set<string>();
  /**
   * When the comments of a queued or running Run's issue were last read for commands, by Run id
   * (`commandsReadInterval`); forgotten once the Run is neither. In memory only: after a restart
   * the first check reads them.
   */
  private readonly commandsReadAt = new Map<string, number>();
  private stopping = false;
  private readonly onEvent = (e: EventRow) => {
    // An assessment's result changes the discussion, not always the Run status (go keeps running).
    if (
      e.type === 'run.status' ||
      e.type === 'assess.result' ||
      e.type === 'discussion.replied' ||
      e.type === 'discussion.timed_out'
    ) {
      this.scheduleSync();
    }
    if (e.type === 'master.working' && e.data.on === true) void this.poll();
  };

  /** The platform's issues as where the scouts' proposals go (`newScoutSource`). */
  private readonly scoutSource: ProposalSource<HostRepoConfig>;

  constructor(private readonly deps: BridgeDeps) {
    this.platform = new BridgePlatform(deps.platform ?? 'github', deps.config, deps.host);
    this.scoutSource = this.newScoutSource();
  }

  private get cfg() {
    return this.deps.config();
  }

  /** How often the Master looks at the platform (`poll_minutes`). */
  private get pollMinutes(): number {
    return this.platform.pollMinutes();
  }

  /** The platform's client. */
  private host(): CodeHost {
    return this.platform.client();
  }

  /** Login of the account the Master acts as on the platform (`BridgePlatform.masterLogin`). */
  private masterLogin(): Promise<string> {
    return this.platform.masterLogin();
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * The scouts' own records and leftovers are taken care of by `Scouting.start`, which the
   * Master runs before this.
   */
  async start(opts: { poll: boolean } = { poll: true }): Promise<void> {
    await this.removeLeftoverMergeDirs();
    this.deps.store.bus.on('event', this.onEvent);
    if (opts.poll) this.schedulePoll(2_000);
  }

  /** The scouts in progress are stopped by `Scouting.stop`, which the Master runs alongside. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopped.abort();
    this.deps.store.bus.off('event', this.onEvent);
    clearTimeout(this.pollTimer);
    clearTimeout(this.syncTimer);
    clearTimeout(this.redoTimer);
    await this.chain;
  }

  /**
   * Temporary worktrees of merges of GitHub's commits (`mergeRemote`) that a previous Master did
   * not get to delete, having stopped in the middle of the checks: the registered repos'
   * worktrees named like them in the system's temp directory.
   */
  private async removeLeftoverMergeDirs(): Promise<void> {
    const tmp = tmpdir();
    // git may give the path with the temp directory's symlinks resolved (macOS: /private/var).
    const parents = new Set([tmp, realpathSync(tmp)]);
    for (const repo of this.deps.store.listRepos()) {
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

  private schedulePoll(delayMs: number): void {
    clearTimeout(this.pollTimer);
    if (this.stopping) return;
    this.pollTimer = setTimeout(() => {
      void this.poll().finally(() => this.schedulePoll(this.pollMinutes * 60_000));
    }, delayMs);
  }

  private scheduleSync(): void {
    clearTimeout(this.syncTimer);
    if (this.stopping) return;
    this.syncTimer = setTimeout(() => void this.sync(), 1_000);
  }

  /**
   * Sync once the earliest wait before redoing a failed Run ends (see redoDueAt), so the redo
   * does not also wait for the next poll. Waits held by the day's budget or the work switch are
   * left to the polls. Set again after every sync and poll.
   */
  private scheduleRedo(): void {
    clearTimeout(this.redoTimer);
    this.redoTimer = undefined;
    const section = this.platform.section();
    if (!section || this.stopping || !this.deps.store.working) return;
    const now = Date.now();
    let next: number | undefined;
    for (const name of Object.keys(section.repos)) {
      const repo = this.deps.store.findRepo(name);
      if (!repo) continue;
      for (const run of this.ownRunsAwaitingRedo(repo)) {
        const due = redoDueAt(run, this.pollMinutes);
        if (due !== null && due > now && (next === undefined || due < next)) next = due;
      }
    }
    if (next === undefined) return;
    // A second late, so the wait is surely over when the sync looks.
    this.redoTimer = setTimeout(() => void this.sync(), next - now + 1_000);
    this.redoTimer.unref();
  }

  /** The repo's failed Runs whose issue is redone later, of issues on this bridge's platform. */
  private ownRunsAwaitingRedo(repo: Repo): Run[] {
    return this.deps.store.runsAwaitingRedo(repo.id).filter((r) => this.platform.ownsRun(r));
  }

  /** Run `fn` after everything queued before it; GitHub calls never overlap. */
  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  /**
   * Every comment of the Master carries the marker that tells it from a human's, and is
   * `publishable`: it quotes error output and agents' words, which carry local paths and may
   * carry what the repo's commands printed of its variables. `about`: whose variables.
   */
  private comment(project: string, number: number, body: string, about: TextAbout): Promise<void> {
    return this.host().comment(project, number, markComment(this.publishable(body, about)));
  }

  /**
   * `text` as the bridge publishes it on the platform (`redactForGitHub`): the values the
   * variables of the repo it is about have now masked, and the user's home directory left out.
   * Every comment, issue and pull request text goes through it.
   */
  private publishable(text: string, about: TextAbout): string {
    return redactForGitHub(text, undefined, repoSecretValues(this.deps.paths, about.repoId));
  }

  /**
   * Record a `github.*` event of the bridge, with the platform in its data on GitLab
   * (`BridgePlatform.eventData`).
   */
  private hostEvent(runId: string | null, type: string, data: Record<string, unknown>): void {
    this.deps.store.event(runId, type, this.platform.eventData(data));
  }

  /**
   * Record a failure of the code host: each message once per streak of failures (a github.error
   * notifies), the latest one always (the dashboard shows it). The streak ends with a poll that
   * had no error.
   */
  private report(err: unknown): void {
    const message = errorMessage(err);
    if (!this.reportedErrors.has(message) && this.reportedErrors.size < MAX_REPORTED_ERRORS) {
      this.reportedErrors.add(message);
      this.hostEvent(null, 'github.error', { message });
    }
    this.lastError = { message, at: nowIso() };
  }

  // ---- poll: intake, sync, scheduled scouts ----------------------------------

  /**
   * One round: catch the target branches up with GitHub (`syncTarget`), close the pull requests
   * Runs left open when they ended without completing, open the pull requests of Runs done but
   * for one (deliver: pr) and follow those opened, finish writing out the iterations scouts left
   * halfway, accept proposals the settings allow, start Runs for ready issues (the steps of an
   * iteration once their dependencies are done), terminate Runs whose issue a human closed and
   * start over those whose issue a human changed, catch issues up, follow the iterations under
   * way (blocked by a step that failed or was dropped, turned down when a human closed their
   * issue, summed up once done), pass on replies to the assessments' questions, carry out the
   * commands trusted humans wrote on issues (approve, reject, retry, confirm, resume, cancel),
   * start a scout where the repo is idle. With the work switch off only the pulling, the pull requests, the
   * terminating and the catching up happen: none of them starts new work.
   */
  poll(): Promise<void> {
    return this.serial(async () => {
      const section = this.platform.section();
      if (!section || this.stopping) return;
      const working = this.deps.store.working;
      let failed = false;
      const each = async (step: (name: string) => Promise<void>) => {
        for (const name of Object.keys(section.repos)) {
          try {
            await step(name);
          } catch (err) {
            failed = true;
            this.report(err);
          }
        }
      };
      // The templates of commits a human made on a target branch, and of repos registered since.
      await this.deps.refreshTemplates?.();
      // First, so that the Runs taken this round start from GitHub's latest commits and the
      // issues closed this round see whether the branch can be pushed.
      await each(async (name) => {
        await this.syncTarget(name);
      });
      // And of GitHub's commits just pulled, for the Runs taken this round.
      await this.deps.refreshTemplates?.();
      // Before openPullRequests: an issue whose Run ended has that Run's pull request closed
      // before the Run redoing it opens its own.
      await each(async (name) => {
        if (!(await this.closeLeftPullRequests(name))) failed = true;
      });
      await each(async (name) => {
        if (!(await this.openPullRequests(name))) failed = true;
      });
      // Before followIssues: the issue of a Run whose pull request was merged is closed by its
      // `Closes #N`, and the Run is to complete, not to be terminated for that.
      await each(async (name) => {
        if (!(await this.followPullRequests(name))) failed = true;
      });
      if (working) {
        await each((name) => this.finishIterations(name));
        await each((name) => this.acceptBacklog(name));
        await each((name) => this.intake(name));
      }
      if (!(await this.followIssues())) failed = true;
      if (!(await this.syncRuns())) failed = true;
      // After the issues are caught up with their Runs: a step whose Run just completed was
      // closed by syncRuns, and counts as done this round.
      await each((name) => this.followIterations(name));
      if (working) {
        await each((name) => this.collectReplies(name));
        await each((name) => this.followCommands(name));
        await each((name) => this.redoFailedRuns(name));
      }
      await each(async (name) => {
        await this.pushTarget(name);
      });
      if (working) await each((name) => this.maybeAutoScout(name));
      else {
        for (const name of Object.keys(section.repos)) {
          this.scoutWaiting.set(name, {
            reason: t({ zh: '工作开关已关闭', en: 'The work switch is off' }),
          });
        }
      }
      this.scheduleRedo();
      this.lastPollAt = nowIso();
      if (!failed) {
        this.lastError = null;
        this.reportedErrors.clear();
      }
    });
  }

  /**
   * Close the pull requests of Runs that just ended without completing, open those of Runs that
   * just got to wait for one (deliver: pr) and follow those opened, catch issues up with their
   * Runs now, and redo the failed Runs whose wait before the redo is over (see redoDueAt): a Run
   * that just failed is not redone right away.
   */
  sync(): Promise<void> {
    return this.serial(async () => {
      const section = this.platform.section();
      if (!section || this.stopping) return;
      // Before the issues are caught up, so the pull request's link is posted before the label
      // says the issue waits for a human; the left ones closed first, as in a poll.
      for (const name of Object.keys(section.repos)) {
        try {
          await this.closeLeftPullRequests(name);
        } catch (err) {
          this.report(err);
        }
        try {
          await this.openPullRequests(name);
        } catch (err) {
          this.report(err);
        }
        try {
          await this.followPullRequests(name);
        } catch (err) {
          this.report(err);
        }
      }
      await this.syncRuns();
      if (this.deps.store.working) {
        for (const name of Object.keys(section.repos)) {
          try {
            await this.redoFailedRuns(name);
          } catch (err) {
            this.report(err);
          }
        }
      }
      this.scheduleRedo();
    });
  }

  private repoSetup(name: string): { repo: Repo; cfg: HostRepoConfig } {
    const cfg = this.platform.repoConfig(name);
    if (!cfg) {
      const repos = this.platform.reposPath();
      throw new NotFoundError(
        t({
          zh: `config.yaml 的 ${repos} 里没有 ${name}`,
          en: `${name} is not in ${repos} of config.yaml`,
        }),
      );
    }
    const problems = this.cfg.errors[this.platform.configKey(name)];
    if (problems) {
      const path = this.platform.configPath(name);
      throw new InvalidStateError(
        t({
          zh: `${path} 配置有误：${problems.join('；')}`,
          en: `${path} is misconfigured: ${problems.join('; ')}`,
        }),
      );
    }
    const repo = this.deps.store.findRepo(name);
    if (!repo) throw new NotFoundError(notRegistered(name));
    return { repo, cfg };
  }

  /** The project the repo's issues are on (`BridgePlatform.issuesRepo`). */
  private issuesRepo(repo: Repo, cfg: HostRepoConfig): Promise<string> {
    return this.platform.issuesRepo(repo, cfg);
  }

  private async ensureLabels(full: string): Promise<void> {
    if (this.labelsReady.has(full)) return;
    await this.host().ensureLabels(full, labelDefs());
    this.labelsReady.add(full);
  }

  /**
   * Create Runs for the open issues labeled ares1:ready, in the order of their numbers. An
   * iteration's issue never becomes a Run: accepting it passes ares1:ready on to its steps
   * (takeIteration), which are taken in the same round. A step whose dependencies are not all
   * closed as completed yet keeps ares1:ready and waits (dependenciesMet); a later round takes it.
   * An iteration's closing step gets the iteration's review suggestions added to its issue first
   * (withIterationSuggestions), and its Run the goal with them.
   */
  private async intake(name: string): Promise<void> {
    const { repo, cfg } = this.repoSetup(name);
    const full = await this.issuesRepo(repo, cfg);
    await this.ensureLabels(full);
    const gh = this.host();
    const listReady = () => gh.listIssues(full, { state: 'open', label: LABELS.ready, limit: 50 });
    let ready = await listReady();
    let accepted = false;
    for (const issue of ready.filter((i) => i.labels.includes(LABELS.iteration))) {
      if (this.stopping) return;
      if (await this.takeIteration(repo, full, issue)) accepted = true;
    }
    // The steps just labeled ares1:ready.
    if (accepted) ready = await listReady();
    // Whether each issue a step depends on is closed as completed, as looked up this round.
    const completed = new Map<number, boolean>();
    // A dependency that cannot be read, or a closing step whose suggestions cannot be added, holds
    // that step back while the other issues are taken; the error fails the round afterwards, so
    // that it is reported once per streak.
    let unreadable: { err: unknown } | undefined;
    for (const listed of ready.sort((a, b) => a.number - b.number)) {
      if (this.stopping) return;
      if (listed.labels.includes(LABELS.iteration)) continue;
      let issue = listed;
      let run = this.deps.store.unfinishedRunForIssue(this.platform.issueRef(full, issue.number));
      if (!run) {
        let met = false;
        try {
          met = await this.dependenciesMet(full, issue, ready, completed);
          if (met) issue = await this.withIterationSuggestions(repo, full, issue);
        } catch (err) {
          met = false;
          unreadable ??= { err };
        }
        if (!met) continue;
        // Only people allowed to triage can add ares1:ready, but anybody may have written the
        // issue, and may edit it after the label was added.
        const untrusted = isTrusted(issue, await this.masterLogin())
          ? undefined
          : untrustedAuthor(issue, null);
        run = this.createIssueRun(
          repo,
          cfg,
          goalFromIssue(issue),
          // ares1:ready (again) starts the count of attempts over.
          {
            repo: full,
            number: issue.number,
            url: issue.url,
            auto: issue.labels.includes(LABELS.auto),
            attempt: 1,
            ...(untrusted ? { untrusted } : {}),
          },
          untrusted ? untrustedGoalMessage(issue) : undefined,
        );
        const templateName = this.templateName(name, cfg);
        const runUrl = `${this.dashboardUrl()}/#/runs/${run.id}`;
        await this.comment(
          full,
          issue.number,
          t({
            zh: `${brandName()}开始处理：Run \`${run.id}\`（模板「${templateName}」）。\n\n看板：${runUrl}`,
            en: `${brandName()} started on it: Run \`${run.id}\` (template "${templateName}").\n\nDashboard: ${runUrl}`,
          }),
          run,
        );
      }
      // The Run may have moved on already; the next sync reports where it is.
      await gh.setLabels(full, issue.number, withStatusLabel(issue.labels, LABELS.running));
      this.deps.store.setIssueSynced(run.id, 'queued');
    }
    if (unreadable) throw unreadable.err;
  }

  /**
   * An iteration's issue labeled ares1:ready. Pending, a human accepted it: as a whole, its steps
   * get ares1:ready with it (acceptIteration); once accepted, by a human or auto-accept, its own
   * label becomes ares1:running while it is under way. One a scout is still writing out is
   * accepted once it is written out, at a later round; one the Master did not plan, or that is
   * over, is left as it is. Returns whether its steps were accepted now.
   */
  private async takeIteration(repo: Repo, full: string, issue: HostIssue): Promise<boolean> {
    const iteration = this.iterationOfIssue(repo, full, issue.number);
    if (!iteration || iteration.status === 'done' || iteration.status === 'cancelled') {
      return false;
    }
    const pending = iteration.status === 'pending';
    if (pending) {
      if (!writtenOut(iteration) || this.writing.has(iteration.id)) return false;
      await this.acceptIteration(repo, iteration, false);
    }
    await this.host().setLabels(full, issue.number, withStatusLabel(issue.labels, LABELS.running));
    return pending;
  }

  /**
   * Whether every issue that `issue` depends on (the hidden marker of an iteration's step,
   * `parseDependsOn`) is closed as completed, so that a Run may be created for it. Issues among
   * `ready` are open; the others are looked up once per round, in `known`. Rejects when one
   * cannot be read.
   */
  private async dependenciesMet(
    full: string,
    issue: HostIssue,
    ready: readonly HostIssue[],
    known: Map<number, boolean>,
  ): Promise<boolean> {
    for (const number of parseDependsOn(issue.body)) {
      if (number === issue.number) continue;
      let done = known.get(number);
      if (done === undefined) {
        if (ready.some((i) => i.number === number)) done = false;
        else {
          const dep = await this.host().getIssue(full, number);
          done = dep.state === 'closed' && dep.stateReason === 'completed';
        }
        known.set(number, done);
      }
      if (!done) return false;
    }
    return true;
  }

  /**
   * The issue of an iteration's closing step about to get its first Run, with the iteration's
   * review suggestions (`closeoutSuggestions`) added to its requirement on GitHub, so that the
   * Run's goal has them and the issue says what the Run was given: the body the Run is created
   * from is the one GitHub has, so restartForChangedIssue does not take the edit for a human's.
   * Added once: the marker in its footer says so (`hasReviewSuggestions`), even when a later Run
   * of it is created. Any other issue is returned as it is. Rejects when the edit fails.
   */
  private async withIterationSuggestions(
    repo: Repo,
    full: string,
    issue: HostIssue,
  ): Promise<HostIssue> {
    if (hasReviewSuggestions(issue.body)) return issue;
    const store = this.deps.store;
    if (store.latestRunForIssue(this.platform.issueRef(full, issue.number))) return issue;
    const iteration = this.hostIterations(repo, full).find((it) =>
      it.children.some((c) => c.closeout && c.issue?.number === issue.number),
    );
    const child = iteration?.children.find((c) => c.issue?.number === issue.number);
    if (!iteration || !child) return issue;
    const section = closeoutSuggestions(store, iteration, child);
    // The suggestions quote what reviewers wrote, with local paths in it.
    const body = this.publishable(withReviewSuggestions(issue.body, section), iteration);
    await this.host().editIssue(full, issue.number, { body });
    return { ...issue, body };
  }

  /**
   * A Run of an issue: with the repo's template, and without approval before merging when
   * `auto_merge` is on (the other gates of the template stay). Every Run from an issue is created
   * here, whether a human added ares1:ready, a failed one is redone, or the issue was changed. The
   * issue records the platform it is on (`RunIssue.platform`), so that this bridge follows it.
   */
  private createIssueRun(
    repo: Repo,
    cfg: HostRepoConfig,
    goal: string,
    issue: Omit<RunIssue, 'platform'>,
    confirmGoal?: string,
  ): Run {
    return this.deps.engine.createRun({
      repo: repo.name,
      template: cfg.template,
      goal,
      overrides: issueRunOverrides(this.template(repo.name, cfg), cfg.auto_merge),
      issue: { ...issue, ...this.platform.issueFields() },
      confirmGoal,
    });
  }

  /**
   * The template the repo's Runs get (`findTemplate`): the home directory's, else the one the
   * repo keeps; undefined when neither has it.
   */
  private template(name: string, cfg: HostRepoConfig): WorkflowTemplate | undefined {
    return findTemplate(this.cfg, name, cfg.template)?.template;
  }

  /** Name of the repo's template, as the comments on its issues give it. */
  private templateName(name: string, cfg: HostRepoConfig): string {
    return this.template(name, cfg)?.name ?? cfg.template;
  }

  /**
   * Accept proposals still waiting for a human that the auto-accept settings now allow, e.g. after
   * the settings were loosened. Uses the risk and size the scout gave them; an iteration is
   * accepted as a whole, by its riskiest and largest step (`iterationKind`), and counts once.
   */
  private async acceptBacklog(name: string): Promise<void> {
    const { repo, cfg } = this.repoSetup(name);
    if (cfg.auto_accept.max_risk === 'none') return;
    const full = await this.issuesRepo(repo, cfg);
    const open = await this.host().listIssues(full, {
      state: 'open',
      label: LABELS.proposal,
      limit: 100,
    });
    const scouts = this.deps.store.listScouts({ repoId: repo.id, limit: 200 });
    const iterations = this.hostIterations(repo, full, 'pending');
    for (const issue of untriaged(open).sort((a, b) => a.number - b.number)) {
      if (!this.mayAutoAccept(repo, cfg)) return;
      const iteration = iterations.find((it) => it.issue?.number === issue.number);
      if (iteration) {
        if (
          this.writing.has(iteration.id) ||
          !writtenOut(iteration) ||
          !isAutoAcceptable(iterationKind(iteration.children), cfg.auto_accept)
        ) {
          continue;
        }
        await this.acceptIteration(repo, iteration, true);
        await this.comment(full, issue.number, iterationAutoAcceptedComment(), iteration);
        continue;
      }
      const filed = filedProposal(scouts, issue.number);
      const proposal = filed?.proposal;
      if (!filed || !proposal?.issue || !isAutoAcceptable(proposal, cfg.auto_accept)) {
        continue;
      }
      const { scout } = filed;
      await this.host().setLabels(full, issue.number, [
        ...withStatusLabel(issue.labels, LABELS.ready),
        LABELS.auto,
      ]);
      await this.comment(full, issue.number, autoAcceptedComment(), scout);
      proposal.issue.auto = true;
      this.deps.store.tx(() => {
        this.deps.store.updateScout(scout.id, { proposals: scout.proposals });
        this.deps.store.event(
          null,
          'issue.auto_accepted',
          this.platform.eventData({ repo: name, issue: issue.number }),
        );
      });
    }
  }

  /**
   * Push the target branch to GitHub when it moved since the last push. Returns whether GitHub
   * has it: false only while the two have diverged and are not merged yet (see syncTarget), when
   * nothing is pushed, since GitHub would refuse it every round.
   */
  private async pushTarget(name: string): Promise<boolean> {
    const { repo, cfg } = this.repoSetup(name);
    if (!cfg.push) return true;
    // The work reaches the code host through pull requests (openPullRequests), merge requests on
    // GitLab; the target branch there only takes them, and the local one moves only by pulling
    // the code host's (syncTarget).
    if (repoDeliversByPr(cfg)) return true;
    if (this.diverged.has(repo.id)) return false;
    const head = await revParse(repo.path, repo.targetBranch);
    if (this.pushed.get(repo.path) === head) return true;
    const full = await this.issuesRepo(repo, cfg);
    await this.host().push(repo.path, full, repo.targetBranch);
    this.pushed.set(repo.path, head);
    this.hostEvent(null, 'github.pushed', { repo: name, branch: repo.targetBranch, head });
    await this.trackOrigin(repo, full, head);
    return true;
  }

  /**
   * Close the pull requests the repo's Runs left open when they ended without completing:
   * failed (as when their pull request's reworks ran out), terminated by a human or because their
   * issue was closed or changed, or dropped. Nobody follows such a pull request any more: a redo
   * of the issue opens one of its own, so the issue would gather one more each time, and one a
   * human merged later would bring in work no Run stands behind. Each Run is looked at until its
   * pull request is settled (`PR_SETTLED_EVENTS`), and its pull request asked about first, so that
   * one merged or closed on GitHub meanwhile is left as it is (`closeLeftPullRequest`). Pull
   * requests merged or closed while their Run waited for them were settled then. Called before
   * `openPullRequests`, so that a redone issue has one pull request open at a time. A GitHub call
   * that fails is reported and tried again the next round; the other Runs go on. Returns false
   * when some call failed.
   */
  private async closeLeftPullRequests(name: string): Promise<boolean> {
    const store = this.deps.store;
    const repo = store.findRepo(name);
    if (!repo) return true;
    const left = store.endedRunsWithPullRequest(repo.id, PR_SETTLED_EVENTS);
    if (left.length === 0) return true;
    // Throws while the repo is misconfigured: the pull requests wait.
    const { cfg } = this.repoSetup(name);
    // Opened where the Run's branch was pushed, as followPullRequests asks about it.
    const full = await this.issuesRepo(repo, cfg);
    let ok = true;
    for (const run of left) {
      if (this.stopping) break;
      try {
        await this.closeLeftPullRequest(full, run);
      } catch (err) {
        ok = false;
        this.report(err);
      }
    }
    return ok;
  }

  /**
   * The pull request `run` left open on `full` when it ended without completing, as GitHub has it
   * now: still open, it is closed with a comment saying why, which carries the Master's marker
   * and no home directory (`github.pr_closed_by_master`, with a structured reason); merged or
   * closed on GitHub, it is left as it is, never closed by the Master, and the Run stays as it
   * ended (`github.pr_found_closed`). Either is recorded once, so that the Run is not asked about
   * again, also after a restart.
   */
  private async closeLeftPullRequest(full: string, run: Run): Promise<void> {
    const pr = run.pr;
    if (!pr) return;
    const gh = this.host();
    const store = this.deps.store;
    const ref = { number: pr.number, url: pr.url };
    const latest = await gh.getChangeRequest(full, pr.number);
    if (latest.state !== 'open') {
      this.hostEvent(run.id, 'github.pr_found_closed', { ...ref, state: latest.state });
      return;
    }
    const reason = prCloseReason(run, store.listEvents(run.id));
    const comment = pullRequestClosedComment({
      reason,
      runId: run.id,
      issue: run.issue !== null,
      dashboardUrl: this.dashboardUrl(),
      platform: this.platform.platform,
    });
    await gh.closeChangeRequest(full, pr.number, markComment(this.publishable(comment, run)));
    this.hostEvent(run.id, 'github.pr_closed_by_master', { ...ref, reason });
  }

  /**
   * Deliver the repo's Runs that wait for a pull request (`pr_open`, deliver: pr) and have none
   * yet, or have one but not the commits made since a rework sent them back
   * (`pullRequestPushPending`): push each one's branch to the GitHub repo the target branch is
   * pushed to, and open a pull request from it into the target branch, or update the one it has
   * (`openPullRequest`). Also for Runs that got to wait before the repo was switched back to
   * deliver: push: nothing else delivers them, and they cannot be retried. A GitHub call that
   * fails is reported and leaves the Run as it was, to be tried again the next round; the other
   * Runs go on. Returns false when some call failed.
   */
  private async openPullRequests(name: string): Promise<boolean> {
    const store = this.deps.store;
    const repo = store.findRepo(name);
    if (!repo) return true;
    const waiting = store
      .listRuns({ status: 'blocked', repoId: repo.id })
      .filter(
        (run) =>
          run.blocked?.kind === 'pr_open' &&
          run.branch &&
          (run.pr === null || pullRequestPushPending(store.listEvents(run.id))),
      );
    if (waiting.length === 0) return true;
    // Throws while the repo is misconfigured, e.g. deliver: pr without push: the Runs wait.
    const { cfg } = this.repoSetup(name);
    // Without push nothing of the repo goes to GitHub: the Runs wait until it is on again.
    if (!cfg.push) return true;
    const full = await this.issuesRepo(repo, cfg);
    let ok = true;
    for (const run of waiting) {
      if (this.stopping) break;
      try {
        await this.openPullRequest(repo, full, run);
      } catch (err) {
        ok = false;
        this.report(err);
      }
    }
    return ok;
  }

  /**
   * Push the branch of `run`, waiting in `pr_open` as read, to `full` and open its pull request
   * into the target branch, or take the one already open from that branch (opened before a
   * restart, or in a round whose later steps failed), so a Run never gets two. The push is
   * forced: the branch is the Run's own, and its history may have been rewritten (by a rollback)
   * since an earlier push. The Run records the pull request (`github.pr_opened`), unless it no
   * longer waits for one (cancelled meanwhile); then its issue gets the link. The comment comes
   * last, so that a failed one does not hold the Run up: the pull request's `Closes #N` shows it
   * on the issue anyway. A Run that has its pull request already goes to `updatePullRequest`.
   */
  private async openPullRequest(repo: Repo, full: string, run: Run): Promise<void> {
    const branch = run.branch;
    if (!branch) return;
    if (run.pr) {
      await this.updatePullRequest(repo, full, run, run.pr, branch);
      return;
    }
    const gh = this.host();
    const target = repo.targetBranch;
    await gh.push(repo.path, full, branch, { force: true });
    const open = await gh.findOpenChangeRequest(full, branch);
    let pr: { number: number; url: string };
    // One a human opened from it into another branch is not how the Run delivers.
    if (open && open.baseRefName === target) pr = open;
    else {
      // The goal masked before it is cut to the title, which could leave part of a value.
      const goal = this.publishable(run.goal, run);
      const text = pullRequestText(
        { ...run, goal },
        { repo: full, dashboardUrl: this.dashboardUrl(), platform: this.platform.platform },
      );
      pr = await gh.createChangeRequest(full, {
        head: branch,
        base: target,
        title: this.publishable(text.title, run),
        body: this.publishable(text.body, run),
      });
    }
    const recorded = this.deps.engine.recordPullRequest(run, { number: pr.number, url: pr.url });
    if (recorded !== 'opened') return;
    const issue = run.issue;
    if (!issue) return;
    await this.comment(
      issue.repo,
      issue.number,
      pullRequestComment({
        number: pr.number,
        url: pr.url,
        targetBranch: target,
        runId: run.id,
        dashboardUrl: this.dashboardUrl(),
        platform: this.platform.platform,
      }),
      run,
    );
  }

  /**
   * Push the commits `run`, waiting in `pr_open` as read, made since a rework sent it back to the
   * pull request `pr` it already has, rather than opening a second one. Only while `pr` is still
   * open on GitHub: once merged or closed, nothing is pushed or opened, and followPullRequests
   * completes or fails the Run by what became of it, so that a pull request a human closed is not
   * followed by a new one. The push is forced, as in `openPullRequest`. The Run records the update
   * (`github.pr_updated`), which ends the pending push, so a later round or a restarted Master
   * pushes and comments no more; then its issue hears of it, the comment last as there.
   */
  private async updatePullRequest(
    repo: Repo,
    full: string,
    run: Run,
    pr: { number: number; url: string },
    branch: string,
  ): Promise<void> {
    const gh = this.host();
    const latest = await gh.getChangeRequest(full, pr.number);
    if (latest.state !== 'open') return;
    await gh.push(repo.path, full, branch, { force: true });
    if (this.deps.engine.recordPullRequest(run, pr) !== 'updated') return;
    const issue = run.issue;
    if (!issue) return;
    await this.comment(
      issue.repo,
      issue.number,
      pullRequestUpdatedComment({
        number: pr.number,
        url: pr.url,
        runId: run.id,
        dashboardUrl: this.dashboardUrl(),
        platform: this.platform.platform,
      }),
      run,
    );
  }

  /**
   * Follow the pull requests of the repo's Runs that wait for theirs to be merged (`pr_open`,
   * with the pull request recorded), by what GitHub says of each now, whichever way it was merged
   * (a merge, a squash or a rebase):
   * - merged: the local target branch catches up with GitHub's first, then the Run goes on and
   *   completes (`completeMerged`);
   * - closed without being merged: the Run fails (`pullRequestClosed`), and is redone or waits
   *   for a human by the usual rules for failed Runs;
   * - open: sent back for more work when it needs it (`reworkPullRequest`): a trusted reviewer
   *   asked for changes, its checks failed, or it conflicts with the target branch; otherwise
   *   left as it is.
   * Without push the target branch cannot be pulled: the Runs wait until it is on again. A GitHub
   * call that fails is reported and leaves the Run as it was, to be tried again the next round;
   * the other Runs go on. Returns false when some call failed.
   */
  private async followPullRequests(name: string): Promise<boolean> {
    const store = this.deps.store;
    const repo = store.findRepo(name);
    if (!repo) return true;
    const waiting = store
      .listRuns({ status: 'blocked', repoId: repo.id })
      .filter((run) => run.blocked?.kind === 'pr_open' && run.pr !== null);
    if (waiting.length === 0) return true;
    // Throws while the repo is misconfigured: the Runs wait.
    const { cfg } = this.repoSetup(name);
    if (!cfg.push) return true;
    const full = await this.issuesRepo(repo, cfg);
    let ok = true;
    const merged: MergedPullRequest[] = [];
    for (const run of waiting) {
      if (this.stopping) return ok;
      const number = run.pr?.number;
      if (number === undefined) continue;
      try {
        const pr = await this.host().getChangeRequest(full, number);
        if (pr.state === 'merged') merged.push({ run, pr });
        else if (pr.state === 'closed') {
          this.deps.engine.pullRequestClosed(run, { number: pr.number, url: pr.url });
        } else await this.reworkPullRequest(run, pr);
      } catch (err) {
        ok = false;
        this.report(err);
      }
    }
    if (merged.length === 0) return ok;
    try {
      await this.completeMerged(name, repo, merged);
    } catch (err) {
      ok = false;
      this.report(err);
    }
    return ok;
  }

  /**
   * The open pull request `pr` of `run`, waiting in `pr_open` as read, as GitHub has it now:
   * judged on its head, the commit the Run delivered (`judgePullRequest`), and when a reviewer
   * the Master trusts asked for changes there, its checks all finished with some failed, or it
   * conflicts with the target branch, the Run goes back for more work
   * (`pullRequestNeedsRework`) and its issue hears why. The label goes from needs-you back to
   * running as the issue catches up with the Run (`syncRun`). Each kind counts once per head
   * commit, by the Run's `github.pr_rework` events, so neither a later round nor a restarted
   * Master reworks the same thing twice; a review approved over or dismissed since counts no
   * more. Nothing is judged while the commits of the Run's latest round are still to be pushed
   * (`pullRequestPushPending`): GitHub shows its earlier work. Reviews by people the Master does
   * not trust trigger nothing and reach no prompt: only who wrote them is recorded
   * (`recordIgnoredReviews`). The comment comes last, as in `openPullRequest`.
   */
  private async reworkPullRequest(run: Run, pr: ChangeRequestStatus): Promise<void> {
    const master = await this.masterLogin();
    // Read after the last await, so that what the engine did meanwhile counts.
    const events = this.deps.store.listEvents(run.id);
    if (pullRequestPushPending(events)) return;
    const { rework, ignored } = judgePullRequest(pr, {
      head: run.headCommit,
      master,
      done: reworksDone(events),
      platform: this.platform.platform,
    });
    this.recordIgnoredReviews(run, pr, ignored);
    if (!rework) return;
    const ref = { number: pr.number, url: pr.url };
    if (!this.deps.engine.pullRequestNeedsRework(run, ref, rework)) return;
    const issue = run.issue;
    if (!issue) return;
    await this.comment(
      issue.repo,
      issue.number,
      pullRequestReworkComment({
        ...ref,
        reason: rework.reason,
        runId: run.id,
        dashboardUrl: this.dashboardUrl(),
        platform: this.platform.platform,
      }),
      run,
    );
  }

  /**
   * Record on the Run each review in `ignored`, which asks for changes on the head of its pull
   * request `pr` but was written by someone the Master does not trust
   * (`github.pr_review_ignored`), once per head commit and reviewer: who wrote it and their
   * relation to the repo, so that a human can see why it changed nothing; never its text.
   */
  private recordIgnoredReviews(
    run: Run,
    pr: ChangeRequestStatus,
    ignored: readonly IgnoredReview[],
  ): void {
    if (ignored.length === 0) return;
    const store = this.deps.store;
    const head = pr.headRefOid;
    const key = (reviewer: unknown) =>
      JSON.stringify([head, typeof reviewer === 'string' ? reviewer.toLowerCase() : null]);
    store.tx(() => {
      const seen = new Set(
        store
          .listEvents(run.id)
          .filter((e) => e.type === 'github.pr_review_ignored' && e.data.head === head)
          .map((e) => key(e.data.reviewer)),
      );
      for (const review of ignored) {
        if (seen.has(key(review.author))) continue;
        seen.add(key(review.author));
        this.hostEvent(run.id, 'github.pr_review_ignored', {
          number: pr.number,
          url: pr.url,
          head,
          reviewer: review.author,
          association: review.association,
        });
      }
    });
  }

  /**
   * Pull requests of the repo's Runs that GitHub merged: the local target branch is caught up
   * with GitHub's (`syncTarget`) unless it has each merge already, and then each Run whose merge
   * it has goes on (`pullRequestMerged`), which completes it, with the work in the local target
   * branch too. A Run whose merge the local branch does not have yet waits for the next round,
   * its pull request still merged on GitHub: the fast-forward was refused (syncTarget records
   * why, `github.pull_blocked`), the two diverged (merged as syncTarget does), or a Run of the
   * repo merges meanwhile. A fetch that fails is thrown.
   */
  private async completeMerged(
    name: string,
    repo: Repo,
    merged: readonly MergedPullRequest[],
  ): Promise<void> {
    let pulled = false;
    let remote: string | null | undefined;
    for (const { run, pr } of merged) {
      if (this.stopping) return;
      if (!(pr.mergeCommit && (await this.targetHas(repo, pr.mergeCommit)))) {
        if (!pulled) {
          remote = await this.syncTarget(name);
          pulled = true;
        }
        // GitHub gives the merge commit of every merged pull request; without it, all that is
        // known is that its branch has the merge.
        const commit = pr.mergeCommit ?? remote;
        if (!commit || !(await this.targetHas(repo, commit))) continue;
      }
      this.deps.engine.pullRequestMerged(run, {
        number: pr.number,
        url: pr.url,
        mergeCommit: pr.mergeCommit,
      });
    }
  }

  /** Whether the repo's local target branch has `commit`, which may not be in the clone. */
  private async targetHas(repo: Repo, commit: string): Promise<boolean> {
    return isAncestor(repo.path, commit, repo.targetBranch);
  }

  /**
   * Whether the Run, whose issue was found closed, delivers its work through a pull request that
   * was merged: its `Closes #N` closed the issue, or a human did along with merging it, and the
   * Run is to complete rather than be terminated. A Run that recorded the merge already goes on
   * by itself. One still waiting has its pull request asked about, and once it is merged, the Run
   * is moved on as followPullRequests does, or keeps waiting while the local target branch cannot
   * catch up yet. GitHub errors are thrown, and the Run stays as it is.
   */
  private async mergedThroughPullRequest(run: Run): Promise<boolean> {
    const pr = run.pr;
    if (!pr) return false;
    if (mergedPullRequestOf(this.deps.store, run.id)) return true;
    if (run.status !== 'blocked' || run.blocked?.kind !== 'pr_open') return false;
    const repo = this.deps.store.getRepo(run.repoId);
    const cfg = this.platform.repoConfig(repo.name);
    // Nothing to ask the platform with: the issue closed by a human ends the Run as before.
    if (!cfg) return false;
    const latest = await this.host().getChangeRequest(await this.issuesRepo(repo, cfg), pr.number);
    if (latest.state !== 'merged') return false;
    await this.completeMerged(repo.name, repo, [{ run, pr: latest }]);
    return true;
  }

  /**
   * Keep `git status` in the clone honest when its origin is the platform's project `full`: its
   * remote-tracking branch of the target branch is set to `head`, which the platform has.
   */
  private async trackOrigin(repo: Repo, full: string, head: string): Promise<void> {
    try {
      const url = (await runGit(repo.path, ['remote', 'get-url', 'origin'])).replace(/\.git$/, '');
      const host = this.platform.remoteHost();
      if (url.endsWith(`${host}:${full}`) || url.endsWith(`${host}/${full}`)) {
        await runGit(repo.path, ['update-ref', `refs/remotes/origin/${repo.targetBranch}`, head]);
      }
    } catch {
      // no origin: nothing to keep in step
    }
  }

  /**
   * Bring commits others pushed to the target branch on GitHub into the local one, so that later
   * Runs build on them and the pushes keep fast-forwarding. Only for repos that push (without
   * `push` the code need not be on GitHub at all), and only while no Run of the repo merges, so
   * as not to race the engine for the branch (a merge that starts meanwhile is guarded by
   * fastForwardBranch's compare-and-swap). Runs going on merge the new commits as usual when
   * they merge. By GitHub's commit (remote) and the local one (local):
   * - GitHub has no such branch yet (a new, empty repo, or the branch was deleted): as local
   *   ahead, the push later in the round creates it;
   * - the same, or local ahead (not pushed yet): nothing to do, the push follows;
   * - local behind: fast-forwarded (`github.pulled`). GitHub has it, so it is not pushed back,
   *   nor is the old commit while the fast-forward is refused because the branch is checked
   *   out with uncommitted changes (`github.pull_blocked`, each reason once per streak);
   * - diverged: GitHub's commits are merged in by the Master when they merge without conflicts
   *   and the repo's checks pass on the result (`mergeDiverged`); the push later in the round
   *   takes the merge to GitHub. Otherwise a Run's agent merges them, or a human does when no
   *   Run can, and nothing is pushed until then (pushTarget).
   * A fetch that fails is thrown, to be reported like every GitHub error.
   * Returns GitHub's commit of the target branch as fetched: null when GitHub has no such branch,
   * undefined when nothing was fetched (no push, or a Run merges).
   */
  private async syncTarget(name: string): Promise<string | null | undefined> {
    const { repo, cfg } = this.repoSetup(name);
    if (!cfg.push || this.repoMerging(repo)) return undefined;
    const branch = repo.targetBranch;
    const full = await this.issuesRepo(repo, cfg);
    const remote = await this.host().fetch(repo.path, full, branch);
    if (remote === null) {
      this.diverged.delete(repo.id);
      this.pullBlocked.delete(repo.id);
      // What was pushed is gone (or never was): the push later in the round creates it again.
      this.pushed.delete(repo.path);
      return null;
    }
    await this.trackOrigin(repo, full, remote);
    const local = await revParse(repo.path, branch);
    if (remote === local || (await isAncestor(repo.path, remote, local))) {
      this.diverged.delete(repo.id);
      this.pullBlocked.delete(repo.id);
      return remote;
    }
    if (!(await isAncestor(repo.path, local, remote))) {
      await this.mergeDiverged(repo, name, local, remote);
      return remote;
    }
    this.diverged.delete(repo.id);
    // GitHub has the local commit: pushing it would only be refused, as not a fast-forward.
    this.pushed.set(repo.path, local);
    // Looked at again: a Run may have started merging while GitHub answered.
    if (this.repoMerging(repo)) return remote;
    if (await this.fastForwardTarget(repo, name, remote)) {
      this.pushed.set(repo.path, remote);
      this.hostEvent(null, 'github.pulled', { repo: name, branch, from: local, to: remote });
    }
    return remote;
  }

  /**
   * Fast-forward the target branch to `head` (fastForwardBranch); returns whether it moved. When
   * the branch moved on meanwhile it is left to the next round; when it is checked out with
   * uncommitted changes that is recorded (`github.pull_blocked`), each reason once per streak.
   */
  private async fastForwardTarget(repo: Repo, name: string, head: string): Promise<boolean> {
    const ff = await fastForwardBranch(repo.path, repo.targetBranch, head);
    if (ff.ok) {
      this.pullBlocked.delete(repo.id);
      return true;
    }
    if (ff.reason === 'diverged') return false;
    if (this.pullBlocked.get(repo.id) === ff.reason) return false;
    this.pullBlocked.set(repo.id, ff.reason);
    this.hostEvent(null, 'github.pull_blocked', {
      repo: name,
      branch: repo.targetBranch,
      reason: ff.reason,
      worktree: ff.worktree,
      status: ff.status,
    });
    return false;
  }

  /**
   * The target branch (`local`) and GitHub's (`remote`) have diverged. Nothing is pushed until
   * they are merged (pushTarget). The Master merges GitHub's commits in by itself (`mergeRemote`)
   * and fast-forwards the target branch to the merge (`github.merged_remote`, not notified); the
   * push later in the round takes it to GitHub. Not while a Run of the repo merges, looked at
   * again after the checks; a fast-forward that has to wait is tried again next round with the
   * same merge commit. When the merge conflicts or a check fails on it, the branch stays as it
   * is and the merge is not tried again for the same pair of commits. It is handed to a Run that
   * merges GitHub's commits (`handToRun`): the repo's one that goes on already, whichever commit
   * it was created for, so that a repo has one merging at a time; else one created for `remote`
   * (`github.diverged_run`). The Run's coding agent finishes the merge, and once the Run is merged
   * the target branch has moved: the next round finds it ahead and pushes, or tries the new pair
   * (GitHub's newer commit, when the Run merged an earlier one) like any. Without a Run going on
   * (none could be created, or the one it was handed to, found by its id, was terminated or
   * failed, at the time or later) a human merges. Either way it is recorded (`github.diverged`,
   * with the conflicted files or the failed command, and `runId` while a Run has it). A check that
   * cannot start for a missing program is recorded too, with no Run, but tried again each round,
   * to go on once it is installed; so is one meant for a container of the repo's image that
   * docker or the image cannot run. Each kind of record notifies once while the divergence lasts
   * (`repeated` on the others): handing it to a Run (once per Run), asking for a hand merge, a
   * missing program (once for each thing missing). A merge Run going on when the Master's own
   * merge goes through is left to the engine: once it finds the target branch has the Run's
   * commit, it completes the Run without starting another agent (`run.merge_remote_obsolete`).
   */
  private async mergeDiverged(
    repo: Repo,
    name: string,
    local: string,
    remote: string,
  ): Promise<void> {
    const seen = this.diverged.get(repo.id);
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
      reported: seen?.reported,
      reportedRun: seen?.reportedRun,
      reportedProblem: seen?.reportedProblem,
    };
    this.diverged.set(repo.id, divergence);
    let merge = divergence.merge;
    // A merge commit kept for long may have been garbage-collected meanwhile.
    if (merge && !(await revParse(repo.path, merge).catch(() => null))) merge = undefined;
    if (!merge) {
      const result = await this.mergeRemote(repo, local, remote);
      if (result.kind === 'later') return;
      if (result.kind !== 'merged') {
        this.pullBlocked.delete(repo.id);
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
    if (this.stopping || this.repoMerging(repo)) return;
    if (!(await this.fastForwardTarget(repo, name, merge))) return;
    this.diverged.delete(repo.id);
    this.hostEvent(null, 'github.merged_remote', {
      repo: name,
      branch: repo.targetBranch,
      local,
      remote,
      merge,
    });
  }

  /**
   * The Run that merges GitHub's commit `remote` into the repo's target branch, at `local`, after
   * the Master's own merge failed (`why`). At most one such Run of a repo merges at a time, so
   * that two agents never merge GitHub's commits side by side, the later one running into
   * conflicts with the earlier: while the repo has one that has not finished
   * (`unfinishedMergeRemoteRuns`), whichever commit it was created for, the pair is handed to it,
   * and no Run is created. It merges its own commit; once it is merged the target branch has
   * moved, so the next round tries the new pair, by the Master's merge first, and hands it to a
   * new Run when that fails again. A Run whose commit the target branch has already does not
   * count: it has nothing left to merge, and completes without an agent when it next goes on
   * (`run.merge_remote_obsolete`), maybe only after a human, if it waits for one. Else a new one,
   * with `mergeRemoteGoal` and the repo's template, without approval before merging when
   * `auto_merge` is on, like the Runs of its issues. One Run per commit, found again after a
   * restart (`runMergingRemote`). Null when a human merges instead: the repo's Run for `remote`
   * was terminated or failed, the repo no longer pushes, its template is missing or has no agent
   * stage to merge in, or the Run could not be created.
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
    const cfg = this.platform.repoConfig(name);
    if (!cfg?.push) return null;
    const template = this.template(name, cfg);
    if (!template?.stages.some((s) => s.kind === 'agent')) return null;
    try {
      const run = this.deps.engine.createRun({
        repo: repo.name,
        template: cfg.template,
        goal: mergeRemoteGoal({
          branch: repo.targetBranch,
          local,
          remote,
          why,
          host: this.platform.name,
        }),
        overrides: issueRunOverrides(template, cfg.auto_merge),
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
   * created for another commit of GitHub than the pair's.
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
      this.hostEvent(null, 'github.diverged', {
        repo: name,
        branch,
        local,
        remote,
        ...data,
        ...(run ? { runId: run.id } : {}),
        ...(repeated ? { repeated: true } : {}),
      });
      if (run?.created) {
        this.hostEvent(null, 'github.diverged_run', {
          repo: name,
          branch,
          local,
          remote,
          runId: run.id,
        });
      }
    });
  }

  /**
   * Merge GitHub's commit `remote` into the target branch's `local` (`git merge --no-ff`, with
   * `mergeRemoteMessage`) in a temporary worktree in the system's temp directory, and run the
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
    const { vars, files, secrets } = readRepoSecrets(this.deps.paths, repo.id);
    const container = commandContainer(repo.container, this.cfg.master.bins, vars);
    const env = prepareAgentEnv(this.deps.paths.agentGhConfigDir, container ? {} : vars);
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
      const message = mergeRemoteMessage(repo.targetBranch, this.platform.name, secrets);
      const merged = await mergeOrAbort(dir, remote, message);
      if (!merged.ok) {
        if (merged.files.length === 0) throw new Error(merged.error);
        return { kind: 'failed', data: { conflict: true, files: merged.files } };
      }
      const merge = await revParse(dir, 'HEAD');
      if (commands.length === 0) return { kind: 'merged', merge };
      const logPath = join(this.deps.paths.logsDir, `github-merge-${repo.name}.log`);
      mkdirSync(this.deps.paths.logsDir, { recursive: true });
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
        timeoutMs: this.cfg.master.defaults.command_timeout_minutes * 60_000,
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

  /** Some Run of the repo is merging into its target branch now. */
  private repoMerging(repo: Repo): boolean {
    return this.deps.store.listRuns({ status: 'running', repoId: repo.id }).some((run) => {
      if (!run.currentStageRunId) return false;
      const sr = this.deps.store.getStageRun(run.currentStageRunId);
      return sr.status === 'executing' && this.merging(run);
    });
  }

  private dashboardUrl(): string {
    return `http://127.0.0.1:${this.cfg.master.port}`;
  }

  /**
   * Follow what humans do to the issues of unfinished Runs. A human closed the issue (completed or
   * not planned): nobody wants the work any more, so its Run is terminated; unless the Run's pull
   * request was merged (deliver: pr), whose `Closes #N` closed it: that Run completes
   * (`mergedThroughPullRequest`). A human changed its title or body: the Run is started over on
   * the new text (`restartForChangedIssue`). Returns false when some issue could not be read or
   * its Run not terminated (retried on the next poll); the Run stays as it is then. Only the Runs
   * of issues on this bridge's platform: the other platform's bridge follows its own.
   */
  private async followIssues(): Promise<boolean> {
    let ok = true;
    const unfinished = this.deps.store
      .listRuns()
      .filter((r) => this.platform.ownsRun(r) && !FINISHED_RUN_STATUSES.includes(r.status));
    for (const run of unfinished) {
      if (this.stopping) break;
      const issue = run.issue;
      if (!issue) continue;
      try {
        const latest = await this.host().getIssue(issue.repo, issue.number);
        if (latest.state === 'closed') {
          if (await this.mergedThroughPullRequest(run)) continue;
          await this.cancelForClosedIssue(run.id, issue, latest.stateReason);
        } else {
          await this.restartForChangedIssue(run, latest);
        }
      } catch (err) {
        ok = false;
        this.report(err);
      }
    }
    return ok;
  }

  /**
   * A human changed the title or body of the issue after its Run was created. The goal was read
   * once, when the Run was created, so the Run would do the old requirement through to the merge
   * while nobody is around. It is terminated instead, and a new Run does the changed one from the
   * start, as the same attempt: a change is no failure, so it uses up none of
   * `max_run_attempts`. The old Run's worktree and branch are removed, nobody needs them.
   *
   * Left alone, as before: Runs of issues by people the Master does not trust (their goal stays as
   * it was when the Run was created, and a human confirms it), Runs that merge or wait for the
   * approval to merge (too late to start over; the change does not go into them either), and
   * everything while the work switch is off (nothing new starts then; the first poll after it is
   * on does it).
   */
  private async restartForChangedIssue(stale: Run, latest: HostIssue): Promise<void> {
    const prev = stale.issue;
    if (!prev || prev.untrusted || !this.deps.store.working) return;
    const goal = goalFromIssue(latest);
    // The engine keeps the goal trimmed.
    if (goal.trim() === stale.goal) return;
    const store = this.deps.store;
    const repo = store.getRepo(stale.repoId);
    const cfg = this.platform.repoConfig(repo.name);
    // The new Run could not be created: the old one goes on rather than leave the issue without.
    if (
      !cfg ||
      this.cfg.errors[this.platform.configKey(repo.name)] ||
      !this.template(repo.name, cfg)
    ) {
      return;
    }
    if (!isTrusted(latest, await this.masterLogin()) || this.stopping) return;
    // Read again right before terminating it: the Run may have moved on while GitHub answered.
    // Nothing is awaited between this check and the engine stopping it.
    const run = store.getRun(stale.id);
    if (FINISHED_RUN_STATUSES.includes(run.status) || this.merging(run)) return;
    try {
      await this.deps.engine.cancel(run.id);
    } catch (err) {
      // It finished meanwhile; it is caught up on the issue as usual.
      if (err instanceof InvalidStateError) return;
      throw err;
    }
    // Created before the old Run is marked caught up, so a crash in between leaves the issue
    // with an unfinished Run rather than none.
    const next = this.createIssueRun(repo, cfg, goal, {
      repo: prev.repo,
      number: prev.number,
      url: prev.url,
      auto: prev.auto,
      attempt: prev.attempt ?? 1,
      ...(prev.earlier ? { earlier: prev.earlier } : {}),
    });
    store.tx(() => {
      // Terminated on purpose: no ares1:failed, no comment saying it was terminated.
      const old = store.getRun(run.id);
      store.setIssueSynced(old.id, old.status);
      store.setIssueDiscussionSynced(old.id, old.discussion.length);
      store.event(old.id, 'run.goal_changed', {
        repo: prev.repo,
        issue: prev.number,
        newRun: next.id,
      });
    });
    // The label and the comment are each tried even when the other fails: a lost comment must not
    // leave the old Run's label on the issue (ares1:needs-you on an issue whose Run only waits in
    // the queue), and a lost label must not cost the comment. The first error is reported.
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<void>) => {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    };
    try {
      await attempt(async () => {
        // The Run may have moved on already; the next sync reports where it is.
        await this.host().setLabels(
          prev.repo,
          prev.number,
          withStatusLabel(latest.labels, LABELS.running),
        );
        // Marked caught up only once the label is set: until then the next sync sets the label
        // the new Run's status wants. A crash in between only sets the same label again.
        store.setIssueSynced(next.id, 'queued');
      });
      await attempt(() =>
        this.comment(
          prev.repo,
          prev.number,
          goalChangedComment({
            oldRunId: run.id,
            runId: next.id,
            templateName: this.templateName(repo.name, cfg),
            dashboardUrl: this.dashboardUrl(),
          }),
          next,
        ),
      );
    } finally {
      // A removal that fails is recorded on the old Run by the engine.
      await this.deps.engine.removeGoalChangedWorkspace(run.id, next.id);
    }
    if (errors.length > 0) throw errors[0];
  }

  /** The Run merges, or waits for the approval to merge: too late to start it over. */
  private merging(run: Run): boolean {
    if (!run.currentStageRunId) return false;
    const sr = this.deps.store.getStageRun(run.currentStageRunId);
    return run.template.stages.find((s) => s.id === sr.stageId)?.kind === 'merge';
  }

  /**
   * The issue stays as the human left it: no label change, no comment, not closed again, so their
   * closing comment is still the last one (the scout reads it as the reason not to do it).
   */
  private async cancelForClosedIssue(
    runId: string,
    issue: RunIssue,
    stateReason: string | null,
  ): Promise<void> {
    try {
      await this.deps.engine.cancel(runId);
    } catch (err) {
      // It finished meanwhile; it is caught up on the issue as usual.
      if (err instanceof InvalidStateError) return;
      throw err;
    }
    const store = this.deps.store;
    store.tx(() => {
      const run = store.getRun(runId);
      store.setIssueSynced(runId, run.status);
      store.setIssueDiscussionSynced(runId, run.discussion.length);
      store.event(runId, 'run.issue_closed', {
        repo: issue.repo,
        issue: issue.number,
        stateReason,
      });
    });
  }

  /**
   * Catch the issues on this bridge's platform up with their Runs. Returns false when some issue
   * could not be updated (retried on the next poll).
   */
  private async syncRuns(): Promise<boolean> {
    let ok = true;
    for (const run of this.deps.store.runsWithIssueBehind()) {
      if (this.stopping) break;
      if (!this.platform.ownsRun(run)) continue;
      try {
        await this.syncRun(run);
      } catch (err) {
        ok = false;
        this.report(err);
      }
    }
    return ok;
  }

  /**
   * `run` with the values its repo's variables and secret files have now (`repoSecretValues`)
   * masked in the texts the comments on its issue quote: its goal, error, block and earlier
   * failures. Before they are cut or quoted line by line, which could leave part of a value that
   * masking the whole comment no longer finds.
   */
  private maskedTexts(run: Run): Run {
    const secrets = repoSecretValues(this.deps.paths, run.repoId);
    if (secrets.length === 0) return run;
    const mask = (text: string) => maskSecrets(text, secrets);
    const { issue, blocked, error } = run;
    return {
      ...run,
      goal: mask(run.goal),
      error: error === null ? null : mask(error),
      blocked: blocked === null ? null : { ...blocked, message: mask(blocked.message) },
      issue:
        issue?.earlier === undefined
          ? issue
          : { ...issue, earlier: issue.earlier.map((f) => ({ ...f, error: mask(f.error) })) },
    };
  }

  private async syncRun(run: Run): Promise<void> {
    const issue = run.issue;
    if (!issue) return;
    // The discussion first, so a conclusion is on the issue before it closes.
    await this.syncDiscussion(run, issue);
    if (run.issueSynced === run.status) return;
    const repo = this.deps.store.getRepo(run.repoId);
    const stageName = this.stageNameOf(run);
    const announced = this.announcedApproval(run);
    // The issue closes once the code is on the platform; a failed push is retried on the next
    // poll. While the target branch has diverged from the platform's, the issue waits as it is,
    // open, until the two are merged (by the Master, or by a human when that failed) and the push
    // goes through. A Run merged through its pull request (deliver: pr, or mr on GitLab) is on the
    // code host already.
    let pushed = false;
    const merged =
      run.status === 'completed' && run.pr
        ? mergedPullRequestOf(this.deps.store, run.id)
        : undefined;
    if (run.status === 'completed' && !merged) {
      const name = repo.name;
      const cfg = this.platform.repoConfig(name);
      // With deliver: pr (mr on GitLab) the target branch is never pushed: a Run merged locally
      // (before the repo was switched to it) is not on the code host.
      if (cfg?.push && !repoDeliversByPr(cfg)) {
        if (!(await this.pushTarget(name))) return;
        pushed = true;
      }
    }
    const shown = this.maskedTexts(run);
    const failure =
      run.status === 'failed' ? this.failureOutcome(shown, repo, stageName ?? null) : undefined;
    const update = issueUpdate(shown, {
      dashboardUrl: this.dashboardUrl(),
      targetBranch: repo.targetBranch,
      platform: this.platform.platform,
      stageName,
      pollMinutes: this.pollMinutes,
      pushed,
      pr: merged,
      times: run.status === 'completed' ? storedRunTimes(this.deps.store, run) : undefined,
      failure,
    });
    const gh = this.host();
    const current = await gh.getLabels(issue.repo, issue.number);
    const wanted = withStatusLabel(current, update.label);
    if (wanted.length !== current.length || wanted.some((l) => !current.includes(l))) {
      await gh.setLabels(issue.repo, issue.number, wanted);
    }
    if (update.comment) await this.comment(issue.repo, issue.number, update.comment, run);
    let close = update.close;
    // The pull request's `Closes #N` has most likely closed the issue already: not closed again.
    if (close && merged && (await gh.getIssue(issue.repo, issue.number)).state === 'closed') {
      close = null;
    }
    if (close) await gh.close(issue.repo, issue.number, close);
    const store = this.deps.store;
    store.tx(() => {
      // A comment saying the Run waits for an approval that was decided while the issue was
      // updated (or before, the Run read being out of date) does not count as saying it of the
      // next one: the issue is left behind, and the next poll says the Run waits again before a
      // command is read for it. Likewise a comment saying the Run is stuck on something, when
      // it is stuck on something else by now.
      const now = store.getRun(run.id);
      const caughtUp =
        run.status === 'waiting_approval'
          ? announced !== null && this.announcedApproval(run) === announced
          : run.status !== 'blocked' ||
            now.status !== 'blocked' ||
            blockKey(now.blocked) === blockKey(run.blocked);
      store.setIssueSynced(run.id, caughtUp ? run.status : null);
      if (failure?.kind === 'redo') {
        // The failed Run's page learns when the next attempt starts.
        store.event(run.id, 'issue.redo_scheduled', {
          repo: repo.name,
          issue: issue.number,
          attempt: failure.attempt + 1,
          maxAttempts: failure.max,
          redoAt: new Date(failure.redoAt).toISOString(),
        });
      }
      if (failure?.kind === 'exhausted') {
        store.event(run.id, 'issue.retries_exhausted', {
          repo: repo.name,
          issue: issue.number,
          attempts: failure.attempt,
          maxAttempts: failure.max,
          runIds: failure.failures.map((f) => f.runId),
        });
      }
    });
    if (failure?.kind === 'exhausted') await this.removeExhaustedAttempts(run, failure.failures);
  }

  /**
   * The issue is closed after its last attempt: only that Run keeps its worktree and branch.
   * After the issue is caught up, so a removal that goes wrong costs no second comment; each
   * failed removal is recorded on its Run by the engine.
   */
  private async removeExhaustedAttempts(run: Run, failures: FailedAttempt[]): Promise<void> {
    const earlier = failures.map((f) => f.runId).filter((id) => id !== run.id);
    if (earlier.length === 0) return;
    try {
      await this.deps.engine.removeExhaustedAttempts(run.id, earlier);
    } catch (err) {
      console.warn(
        t({
          zh: `没能删除 Run ${run.id} 之前几次失败尝试的工作目录：${errorMessage(err)}`,
          en: `Could not remove the working directories of the failed attempts before Run ${run.id}: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /** Name of the stage the Run is in, or ended in. */
  private stageNameOf(run: Run): string | undefined {
    return this.deps.store.currentStageName(run);
  }

  /**
   * The id of the approval an update of the issue saying the Run waits for one is about: the one
   * pending in the store, when it is of the stage round `run` (read earlier) is at. null when
   * `run` waits for none, or the Run has moved on from that round since.
   */
  private announcedApproval(run: Run): string | null {
    if (run.status !== 'waiting_approval') return null;
    const pending = this.deps.store.pendingApproval(run.id);
    return pending && pending.stageRunId === run.currentStageRunId ? pending.id : null;
  }

  /**
   * What follows a failed Run of an issue: redone while the issue has attempts left
   * (`max_run_attempts`), otherwise the issue is closed. Decided once and kept with the Run, so
   * catching the issue up again after an error of the platform says the same. undefined when the
   * repo is no longer configured for the platform: the issue waits for a human then.
   */
  private failureOutcome(run: Run, repo: Repo, stage: string | null): FailureOutcome | undefined {
    const issue = run.issue;
    const cfg = this.platform.repoConfig(repo.name);
    if (!issue || !cfg) return undefined;
    const attempt = issue.attempt ?? 1;
    let redo = issue.redo;
    if (!redo) {
      redo = attempt < cfg.max_run_attempts ? 'pending' : 'exhausted';
      this.deps.store.setIssueRedo(run.id, redo);
    }
    const max = attemptsAllowed(cfg.max_run_attempts, attempt);
    if (redo === 'exhausted') {
      const failures = [...(issue.earlier ?? []), failedAttempt(run, stage)];
      return { kind: 'exhausted', attempt, max, failures };
    }
    const redoAt = redoDueAt({ ...run, issue: { ...issue, redo } }, this.pollMinutes);
    return {
      kind: 'redo',
      attempt,
      max,
      budgetReached: this.overBudget(repo, cfg),
      redoAt: redoAt ?? Date.now(),
    };
  }

  /**
   * Redo the repo's failed Runs whose issue is still open: a new Run, the next attempt, told why
   * the earlier ones failed. Only once the failure is on the issue, so the comments come in
   * order, and once the wait after the failure is over (see redoDueAt), so a passing outage does
   * not use up the attempts. Over today's budget the redos wait for the next day. Neither wait
   * costs an attempt.
   */
  private async redoFailedRuns(name: string): Promise<void> {
    const { repo, cfg } = this.repoSetup(name);
    const store = this.deps.store;
    for (const failed of this.ownRunsAwaitingRedo(repo)) {
      if (this.stopping) return;
      const prev = failed.issue;
      if (!prev || failed.issueSynced !== 'failed') continue;
      if (store.latestRunForIssue(prev)?.id !== failed.id) {
        // A human started the issue over with ares1:ready meanwhile.
        this.abandonRedo(name, failed, prev, 'restarted');
        continue;
      }
      // Still waiting; the other issues' redos go on. A sync is set for when it ends.
      if ((redoDueAt(failed, this.pollMinutes) ?? 0) > Date.now()) continue;
      if (this.overBudget(repo, cfg)) return;
      const gh = this.host();
      const issue = await gh.getIssue(prev.repo, prev.number);
      if (issue.state === 'closed') {
        // Nobody wants it any more; the issue stays as the human left it.
        this.abandonRedo(name, failed, prev, 'closed');
        continue;
      }
      const attempt = (prev.attempt ?? 1) + 1;
      const max = attemptsAllowed(cfg.max_run_attempts, attempt);
      // The goal is read from the issue again: a human may have made it clearer meanwhile.
      const goal = goalFromIssue(issue);
      let untrusted: UntrustedAuthor | undefined;
      if (!isTrusted(issue, await this.masterLogin())) {
        // What a human confirmed for the failed Run goes on; a changed text is asked about again.
        const confirmed = prev.untrusted?.confirmedAt;
        untrusted = untrustedAuthor(
          issue,
          confirmed && goal.trim() === failed.goal ? confirmed : null,
        );
      }
      const next = this.createIssueRun(
        repo,
        cfg,
        goal,
        {
          repo: prev.repo,
          number: prev.number,
          url: issue.url,
          auto: prev.auto,
          attempt,
          earlier: [
            ...(prev.earlier ?? []),
            failedAttempt(failed, this.stageNameOf(failed) ?? null),
          ],
          ...(untrusted ? { untrusted } : {}),
        },
        untrusted && untrusted.confirmedAt === null ? untrustedGoalMessage(issue) : undefined,
      );
      store.tx(() => {
        store.setIssueRedo(failed.id, 'redone');
        store.event(next.id, 'issue.redone', {
          repo: name,
          issue: prev.number,
          attempt,
          maxAttempts: max,
          failedRunId: failed.id,
        });
      });
      await this.comment(
        prev.repo,
        prev.number,
        redoStartedComment({
          runId: next.id,
          attempt,
          max,
          templateName: this.templateName(name, cfg),
          dashboardUrl: this.dashboardUrl(),
        }),
        next,
      );
      // The Run may have moved on already; the next sync reports where it is.
      await gh.setLabels(prev.repo, prev.number, withStatusLabel(issue.labels, LABELS.running));
      store.setIssueSynced(next.id, 'queued');
    }
  }

  private abandonRedo(
    name: string,
    run: Run,
    issue: RunIssue,
    reason: 'closed' | 'restarted',
  ): void {
    const store = this.deps.store;
    store.tx(() => {
      store.setIssueRedo(run.id, 'abandoned');
      store.event(run.id, 'issue.redo_abandoned', { repo: name, issue: issue.number, reason });
    });
  }

  /** Post the discussion entries the issue does not have yet, one comment each, in order. */
  private async syncDiscussion(run: Run, issue: RunIssue): Promise<void> {
    if (run.issueDiscussionSynced >= run.discussion.length) return;
    const stageOf = new Map(
      this.deps.store.listStageRuns(run.id).map((sr) => [sr.id, sr.stageId] as const),
    );
    // How long the round's assess stage waits for a reply, as the engine reads it.
    const waitOf = (entry: DiscussionEntry): number | null => {
      if (entry.role !== 'assessor') return null;
      const def = run.template.stages.find((s) => s.id === stageOf.get(entry.stageRunId));
      return def ? replyTimeoutHours(def) : null;
    };
    const ctx = {
      dashboardUrl: this.dashboardUrl(),
      runId: run.id,
      pollMinutes: this.pollMinutes,
      host: this.platform.name,
    };
    for (let i = run.issueDiscussionSynced; i < run.discussion.length; i++) {
      if (this.stopping) return;
      const entry = run.discussion[i];
      const body = entry
        ? discussionComment(entry, { ...ctx, replyTimeoutHours: waitOf(entry) })
        : null;
      if (body) await this.comment(issue.repo, issue.number, body, run);
      this.deps.store.setIssueDiscussionSynced(run.id, i + 1);
    }
  }

  /**
   * Replies on the issue to the assessment's questions: comments without the Master's marker
   * after its last comment, written by people it trusts (`isTrusted`); the others are only
   * counted on the questions. Only once the latest questions are on the issue, so earlier
   * comments are never taken for answers to them. The Run is assessed again with the replies.
   */
  private async collectReplies(name: string): Promise<void> {
    const { repo } = this.repoSetup(name);
    const waiting = this.deps.store
      .listRuns({ status: 'blocked', repoId: repo.id })
      .filter((r) => this.platform.ownsRun(r) && r.blocked?.kind === 'discussion');
    for (const run of waiting) {
      if (this.stopping) return;
      const issue = run.issue;
      if (!issue || run.issueDiscussionSynced < run.discussion.length) continue;
      const master = await this.masterLogin();
      const comments = await this.host().listComments(issue.repo, issue.number);
      const { replies, ignored } = repliesAfterMaster(comments, master);
      // Someone may have replied on the dashboard meanwhile; the next questions come first then.
      const now = this.deps.store.getRun(run.id);
      const still =
        now.blocked?.kind === 'discussion' && now.discussion.length === run.discussion.length;
      if (now.status !== 'blocked' || !still) continue;
      this.recordIgnored(now, issue, ignored);
      if (replies.length === 0) continue;
      const replied = this.deps.engine.reply(run.id, replies, 'issue');
      // The replies came from the issue: nothing to post for them.
      this.deps.store.setIssueDiscussionSynced(run.id, replied.discussion.length);
    }
  }

  /**
   * Commands on the issues of Runs that have not ended (`commandsAfterMaster`): a trusted human's
   * command is carried out as the dashboard would when the Run takes it in what it is at
   * (`commandsFor`): `/ares1 approve [comment]` and `/ares1 reject <comment>` on an approval,
   * `/ares1 retry [note]` on a blocked Run, `/ares1 confirm` on a Run from an issue by someone
   * the Master does not trust, `/ares1 resume` on a paused Run, `/ares1 cancel` on any; commands
   * of others are only counted (`recordIgnoredCommands`). Only once the issue says what the Run
   * is at: each new approval and each new block leaves the issue behind until a new comment says
   * so (the engine's `requestApproval` and `block`), so that no command written for an earlier
   * one acts on it. The earliest command after the Master's last comment is taken, the later
   * ones left alone, and each command taken is answered on the issue whatever became of it: the
   * answer, the Master's last comment now, keeps it from being read again. A queued or running
   * Run's issue is read less often than at every check (`commandsReadInterval`).
   */
  private async followCommands(name: string): Promise<void> {
    const { repo } = this.repoSetup(name);
    const store = this.deps.store;
    const runs = store
      .listRuns({ repoId: repo.id })
      .filter((r) => this.platform.ownsRun(r) && r.issue);
    // Neither queued nor running any more: read at every check, and again at once should it be.
    for (const r of runs) if (commandState(r) !== 'active') this.commandsReadAt.delete(r.id);
    const ids = runs.filter((r) => commandState(r) !== null).map((r) => r.id);
    for (const id of ids) {
      if (this.stopping) return;
      // Read again: the Runs before it took their time.
      const run = store.getRun(id);
      const issue = run.issue;
      const wait = this.commandWait(run);
      if (!issue || !wait || !issueCaughtUp(run)) continue;
      const every = commandsReadInterval(wait.state, this.pollMinutes);
      const readAt = Date.now();
      if (readAt - (this.commandsReadAt.get(id) ?? Number.NEGATIVE_INFINITY) < every) continue;
      const master = await this.masterLogin();
      const comments = await this.host().listComments(issue.repo, issue.number);
      if (every > 0) this.commandsReadAt.set(id, readAt);
      const { commands, ignored } = commandsAfterMaster(comments, master);
      const now = store.getRun(id);
      // Decided on the dashboard while the comments were read, for one.
      const same = this.commandWait(now)?.key === wait.key;
      if (same) this.recordIgnoredCommands(now, issue, wait, ignored);
      const [command, ...later] = commands;
      if (!command) continue;
      // Replies to the assessment's questions go to the Run first (`collectReplies`, on the
      // next poll): with an answer to the command after them they would no longer be read.
      if (same && wait.state === 'discussion') {
        if (repliesAfterMaster(comments, master).replies.length > 0) continue;
      }
      const outcome: CommandOutcome = same
        ? await this.carryOut(now, wait, command)
        : { kind: 'refused', reason: movedOnReason(run, now) };
      const stageId = wait.stageId;
      const reply = commandReply(outcome, {
        command,
        state: wait.state,
        stageName: stageId
          ? (run.template.stages.find((s) => s.id === stageId)?.name ?? stageId)
          : undefined,
        skipped: later.length,
        platform: this.platform.platform,
        dashboardUrl: this.dashboardUrl(),
        runId: run.id,
      });
      await this.comment(issue.repo, issue.number, reply, run);
    }
  }

  /** What the Run waits for, for the commands on its issue; null once it has ended. */
  private commandWait(run: Run): CommandWait | null {
    const state = commandState(run);
    if (!state) return null;
    if (state === 'approval') {
      const approval = this.deps.store.pendingApproval(run.id);
      if (!approval) return null;
      return {
        state,
        key: `approval ${approval.id}`,
        approvalId: approval.id,
        stageId: this.deps.store.getStageRun(approval.stageRunId).stageId,
      };
    }
    return { state, key: run.status === 'blocked' ? `blocked ${blockKey(run.blocked)}` : state };
  }

  /**
   * Carry out the command on the Run when it takes it in what it waits for (`wait`, still the
   * same) and the command says so properly. Should the Master stop between carrying it out and
   * answering it on the issue, it is not carried out again: the Run has moved on, and once it
   * waits for an approval or is blocked again, the issue says so in a new comment before a
   * command is read for it; a Run that went on takes no approve, retry, confirm or resume, and a
   * cancelled one no command.
   */
  private async carryOut(
    run: Run,
    wait: CommandWait,
    command: AuthoredCommand,
  ): Promise<CommandOutcome> {
    const { name, note } = command;
    if (name === null) return { kind: 'malformed' };
    if (!commandsFor(wait.state).includes(name)) return { kind: 'not_applicable' };
    if (name === 'reject' && !note) return { kind: 'note_missing' };
    const engine = this.deps.engine;
    const origin = { source: 'issue', author: command.author } as const;
    try {
      switch (name) {
        case 'approve':
          engine.approve(run.id, note || undefined, origin);
          return { kind: 'approved' };
        case 'reject': {
          engine.reject(run.id, note, origin);
          const target = wait.stageId ? rollbackTarget(run.template, wait.stageId, 'reject') : null;
          return {
            kind: 'rejected',
            target: target && (run.template.stages.find((s) => s.id === target)?.name ?? target),
          };
        }
        case 'retry':
          await engine.retry(run.id, note ? { note } : {}, origin);
          return { kind: 'retried' };
        case 'confirm':
          // As "Confirm and start" on the dashboard: the confirmation is recorded on the Run.
          await engine.retry(run.id, {}, origin);
          return { kind: 'confirmed' };
        case 'resume':
          engine.resume(run.id, origin);
          return { kind: 'resumed' };
        case 'cancel':
          await engine.cancel(run.id, origin);
          return { kind: 'cancelled' };
      }
    } catch (err) {
      // The Run's state refused it: it moved on while the command was carried out (a retry
      // waits for git), or the engine asks for more than a command gives.
      if (err instanceof InvalidStateError) return { kind: 'refused', reason: err.message };
      throw err;
    }
  }

  /**
   * Record on the Run how many commands on its issue were not carried out because the Master
   * does not trust their authors, so the dashboard shows them: once per count while the Run
   * waits for the same thing, i.e. has had no status of its own since. The data say what it
   * waited for: the approval, else its status and what it is blocked on.
   */
  private recordIgnoredCommands(
    run: Run,
    issue: RunIssue,
    wait: CommandWait,
    ignored: number,
  ): void {
    if (ignored === 0) return;
    const events = this.deps.store.listEvents(run.id);
    const at = events.findLastIndex((e) => e.type === 'issue.commands_ignored');
    const recorded =
      at >= 0 &&
      events[at]?.data.count === ignored &&
      !events.slice(at + 1).some((e) => e.type === 'run.status');
    if (recorded) return;
    this.hostEvent(run.id, 'issue.commands_ignored', {
      repo: issue.repo,
      issue: issue.number,
      ...(wait.approvalId
        ? { approvalId: wait.approvalId }
        : { status: run.status, ...(run.blocked ? { kind: run.blocked.kind } : {}) }),
      count: ignored,
    });
  }

  /**
   * Count, on the questions the Run waits on, the comments after them that were not taken as
   * replies because the Master does not trust their authors, so the dashboard can show them.
   */
  private recordIgnored(run: Run, issue: RunIssue, ignored: number): void {
    const last = run.discussion.at(-1);
    if (last?.role !== 'assessor' || (last.ignoredComments ?? 0) === ignored) return;
    // Stored as JSON, where an undefined count is left out.
    const entry: DiscussionEntry = { ...last, ignoredComments: ignored > 0 ? ignored : undefined };
    const store = this.deps.store;
    store.tx(() => {
      store.updateRun(run.id, { discussion: [...run.discussion.slice(0, -1), entry] });
      store.event(run.id, 'discussion.comments_ignored', {
        repo: issue.repo,
        issue: issue.number,
        count: ignored,
      });
    });
  }

  // ---- guardrails (src/backlog/guard.ts) ---------------------------------

  /** Today's spend reached the configured limit (none = never). */
  private overBudget(repo: Repo, cfg: HostRepoConfig): boolean {
    return overBudget(this.deps.store, repo, cfg);
  }

  /** Within today's auto-accept count and spend. */
  private mayAutoAccept(repo: Repo, cfg: HostRepoConfig): boolean {
    return mayAutoAccept(this.deps.store, repo, cfg);
  }

  /**
   * Scout by itself when there is nothing to do (see Scouting.autoScoutWaiting); the open issues
   * labeled ares1:proposal that hold it back are those of proposalsHoldingScout. Records why it
   * waits, for the dashboard.
   */
  private async maybeAutoScout(name: string): Promise<void> {
    const { repo, cfg } = this.repoSetup(name);
    const waiting = await this.deps.scouting.autoScoutWaiting(this.scoutSource, repo, cfg);
    this.scoutWaiting.set(name, waiting);
    if (waiting === null) await this.startScout(name, 'auto');
  }

  // ---- scouting ------------------------------------------------------------

  /** Some repo is being scouted (an upgrade waits for it). */
  get scoutRunning(): boolean {
    return this.deps.scouting.running;
  }

  /**
   * Start a scout of a repo of the platform's section; it runs in the background. `goal`: the
   * direction a human gave a scout by hand (see Scouting.startScout).
   */
  async startScout(name: string, trigger: Scout['trigger'], goal?: string): Promise<Scout> {
    const { repo, cfg } = this.repoSetup(name);
    return this.deps.scouting.startScout(this.scoutSource, repo, cfg, trigger, goal);
  }

  /**
   * The platform's issues as where the scouts' proposals go: each proposal becomes an issue
   * labeled ares1:proposal, and the scout is shown the repo's issues by people the Master trusts.
   * Its kind is the platform, which the prompt and the scout's events name. Made once, by the
   * constructor, once the platform is known.
   */
  private newScoutSource(): ProposalSource<HostRepoConfig> {
    return {
      kind: this.platform.platform,
      configPath: (name) => this.platform.configPath(name),
      pollMinutes: () => this.pollMinutes,
      prepareScout: async (repo, cfg) => {
        const full = await this.issuesRepo(repo, cfg);
        await this.ensureLabels(full);
        return full;
      },
      known: (scout, repo) => this.knownIssues(scout, repo),
      file: (scout, repo, cfg, proposals) => this.fileProposals(scout, repo, cfg, proposals),
      fileIteration: (scout, repo, cfg, plan) => this.fileIteration(scout, repo, cfg, plan),
      adjustIteration: (scout, repo, _cfg, iteration, update) =>
        this.adjustIteration(scout, repo, iteration, update),
      // The auto-accepted issues are labeled ares1:ready: take them at once.
      completed: (_repo, filed) => {
        if (filed.auto > 0 || filed.iteration?.auto) void this.poll();
      },
      holdingProposals: async (repo, cfg, scouts) => {
        const full = await this.issuesRepo(repo, cfg);
        const open = await this.host().listIssues(full, {
          state: 'open',
          label: LABELS.proposal,
          limit: 100,
        });
        const iterations = this.hostIterations(repo, full);
        return proposalsHoldingScout(open, scouts, cfg.auto_accept, iterations).length;
      },
    };
  }

  /**
   * The repo's issues for the scout's prompt: open ones, the latest closed, and the ones closed
   * as not planned however old (see issueDigest).
   */
  private async knownIssues(scout: Scout, repo: Repo): Promise<KnownRequirements> {
    const gh = this.host();
    // Rejections stay counterexamples however long ago they were made. Only extra ones: the
    // latest closed issues hold the recent rejections already, so when the search fails (it
    // has rate limits and an index of its own) the scout goes on without them, not fails.
    // Sent along with the two lists but settled into a value, so that its failure is reported
    // only once both lists came back: when they fail too the scout fails, the note that it goes
    // on with the recently closed issues would be false, and as a github.error it would notify
    // people at once, past the rule that only scouts failing several times in a row do.
    const searched = gh.listNotPlannedIssues(scout.issuesRepo, { limit: SCOUT_NOT_PLANNED }).then(
      (issues) => ({ ok: true as const, issues }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    const [open, closed] = await Promise.all([
      gh.listIssues(scout.issuesRepo, { state: 'open', limit: 100 }),
      gh.listIssues(scout.issuesRepo, {
        state: 'closed',
        limit: SCOUT_RECENT_CLOSED,
        comments: true,
      }),
    ]);
    const search = await searched;
    const notPlanned = search.ok ? search.issues : null;
    if (!search.ok) {
      this.report(
        new Error(
          t({
            zh: `侦察 ${repo.name} 时搜索被关闭为不做的 issue 失败，这次只用最近关闭的 issue：${errorMessage(search.err)}`,
            en: `Searching the issues closed as not planned for the scout of ${repo.name} failed; this scout uses only the recently closed issues: ${errorMessage(search.err)}`,
          }),
        ),
      );
    }
    return {
      issues: issueDigest(open, closed, await this.masterLogin(), notPlanned),
      // Only a GitHub name tells whether the repo is the Master's own source.
      github: this.platform.platform === 'github' ? scout.issuesRepo : null,
    };
  }

  /**
   * Create an issue per proposal; low-risk ones are auto-accepted within today's limits. A
   * proposal whose issue could not be created keeps the error, which is reported.
   */
  private async fileProposals(
    scout: Scout,
    repo: Repo,
    cfg: HostRepoConfig,
    proposals: ScoutProposal[],
  ): Promise<FiledProposals> {
    for (const p of proposals) {
      const auto = isAutoAcceptable(p, cfg.auto_accept) && this.mayAutoAccept(repo, cfg);
      const labels: string[] = [LABELS.proposal];
      if (auto) labels.push(LABELS.ready, LABELS.auto);
      try {
        // The scout wrote them in a worktree under the user's home directory.
        const issue = await this.host().createIssue(scout.issuesRepo, {
          title: this.publishable(p.title, scout),
          body: this.publishable(proposalBody(p, scout.id, auto), scout),
          labels,
        });
        p.issue = { ...issue, auto };
        if (auto) {
          this.deps.store.event(
            null,
            'issue.auto_accepted',
            this.platform.eventData({ repo: repo.name, issue: issue.number }),
          );
        }
      } catch (err) {
        p.error = errorMessage(err);
        this.report(err);
      }
      // Keep what was created so far even if the Master stops halfway.
      this.deps.store.updateScout(scout.id, { proposals });
    }
    return {
      created: proposals.filter((p) => p.issue).length,
      auto: proposals.filter((p) => p.issue?.auto).length,
      /** Issues that wait for a human. */
      pending: proposals.filter((p) => p.issue && !p.issue.auto).length,
    };
  }

  // ---- iterations ------------------------------------------------------------

  /**
   * The repo's iterations on this bridge's platform whose issues are in `full`, newest first; of
   * `status` if given.
   */
  private hostIterations(
    repo: Repo,
    full: string,
    status?: IterationStatus | readonly IterationStatus[],
  ): Iteration[] {
    return this.deps.store
      .listIterations({ repoId: repo.id, ...(status === undefined ? {} : { status }) })
      .filter((it) => it.source === this.platform.platform && it.issuesRepo === full);
  }

  /** The iteration whose own issue is #`number` of `full`; null when the Master planned none. */
  private iterationOfIssue(repo: Repo, full: string, number: number): Iteration | null {
    return this.hostIterations(repo, full).find((it) => it.issue?.number === number) ?? null;
  }

  /**
   * Write out the iteration a scout planned: its record first, so that nothing created is lost
   * if the Master stops or GitHub fails halfway (a later poll finishes it, finishIterations), then
   * its issues (writeOutIteration). Accepted as a whole when its riskiest and largest step is
   * within auto_accept (`iterationKind`) and today's limits allow; it counts once. null when not
   * even its own issue could be created: the record is dropped then, so that it does not hold the
   * repo as the iteration under way, and the error is reported.
   */
  private async fileIteration(
    scout: Scout,
    repo: Repo,
    cfg: HostRepoConfig,
    plan: PlannedIteration,
  ): Promise<FiledIteration | null> {
    const store = this.deps.store;
    const created = store.createIteration({
      repoId: repo.id,
      scoutId: scout.id,
      source: this.platform.platform,
      issuesRepo: scout.issuesRepo,
      title: plan.title,
      goal: plan.goal,
      readmeGoal: plan.readmeGoal,
      criteria: plan.criteria,
      outOfScope: plan.outOfScope,
      children: plannedChildren(plan),
    });
    const auto =
      isAutoAcceptable(iterationKind(created.children), cfg.auto_accept) &&
      this.mayAutoAccept(repo, cfg);
    this.writing.add(created.id);
    try {
      const written = await this.writeOutIteration(created, auto);
      if (auto) await this.acceptIteration(repo, written, true);
    } catch (err) {
      this.report(err);
    } finally {
      this.writing.delete(created.id);
    }
    const iteration = store.getIteration(created.id);
    if (!iteration.issue) {
      store.deleteIteration(iteration.id);
      return null;
    }
    return { id: iteration.id, auto: iteration.auto };
  }

  /**
   * Finish the repo's pending iterations a scout left half written out: the Master stopped, or
   * GitHub failed, before every issue was created and the plan written with them (writeOutPlan).
   * Written out, an iteration's issue lists each step's issue in its plan (`planLists`); one
   * whose issue is not open with ares1:proposal (a human closed or relabeled it) is left as it
   * is. One whose own issue was never created is dropped, as fileIteration does. A failure fails
   * the round and is tried again at the next one. Accepted iterations are finished as they are
   * followed (followIteration).
   */
  private async finishIterations(name: string): Promise<void> {
    const { repo, cfg } = this.repoSetup(name);
    const full = await this.issuesRepo(repo, cfg);
    const pending = this.hostIterations(repo, full, 'pending').filter(
      (it) => !this.writing.has(it.id),
    );
    if (pending.length === 0) return;
    const open = await this.host().listIssues(full, {
      state: 'open',
      label: LABELS.proposal,
      limit: 100,
    });
    for (const iteration of pending) {
      if (this.stopping) return;
      const own = iteration.issue;
      if (!own) {
        this.deps.store.deleteIteration(iteration.id);
        continue;
      }
      const issue = open.find((i) => i.number === own.number);
      if (!issue) continue;
      const numbers = iteration.children.flatMap((c) => (c.issue ? [c.issue.number] : []));
      if (writtenOut(iteration) && planLists(issue.body, numbers)) continue;
      // A scout may have started to change its plan while the issues were listed.
      if (this.writing.has(iteration.id)) continue;
      this.writing.add(iteration.id);
      try {
        await this.writeOutPlan(this.deps.store.getIteration(iteration.id));
      } finally {
        this.writing.delete(iteration.id);
      }
    }
  }

  /**
   * Create the issues of the iteration not created yet, recording each at once, then write its
   * plan with them. Its own issue first (labeled ares1:iteration and ares1:proposal, the plan
   * listing its steps by title), so that its steps can name it; then one issue per step in the
   * order of the plan (labeled ares1:proposal), naming the issues of the steps it depends on,
   * which come before it; last, the plan as the task list of their issues. `auto`: its body says
   * it was accepted without a human. Titles and bodies leave out the user's home directory: the
   * scout wrote them in a worktree under it. Returns the iteration as recorded then.
   */
  private async writeOutIteration(iteration: Iteration, auto: boolean): Promise<Iteration> {
    const store = this.deps.store;
    const gh = this.host();
    const full = iteration.issuesRepo;
    const scoutId = iteration.scoutId ?? '';
    let own = iteration.issue;
    if (!own) {
      own = await gh.createIssue(full, {
        title: this.publishable(iteration.title, iteration),
        body: this.publishable(iterationBody(iterationText(iteration), scoutId, auto), iteration),
        labels: [LABELS.iteration, LABELS.proposal],
      });
      store.updateIteration(iteration.id, { issue: own });
    }
    await this.createStepIssues(iteration.id, own);
    const written = store.getIteration(iteration.id);
    await gh.editIssue(full, own.number, {
      body: this.publishable(iterationBody(iterationText(written), scoutId, auto), written),
    });
    return written;
  }

  /**
   * Create an issue for each step of the iteration (whose own issue is `own`) that has none yet,
   * in the order of the plan, recording each at once: it names the issues of the steps it depends
   * on, which come before it. Labeled ares1:proposal while the iteration waits to be accepted,
   * which takes them with it; ares1:ready besides once it is accepted (and ares1:auto when it was
   * without a human), so that intake takes them in the order of their dependencies.
   */
  private async createStepIssues(iterationId: string, own: IssueRef): Promise<void> {
    const store = this.deps.store;
    const gh = this.host();
    for (const position of store.getIteration(iterationId).children.map((c) => c.position)) {
      // As recorded now: each step created before this one has its issue.
      const iteration = store.getIteration(iterationId);
      const children = iteration.children;
      const child = children.find((c) => c.position === position);
      if (!child || child.issue || child.replacedBy !== undefined) continue;
      const labels: string[] = [LABELS.proposal];
      if (iteration.status === 'active' || iteration.status === 'blocked') {
        labels.push(LABELS.ready);
        if (iteration.auto) labels.push(LABELS.auto);
      }
      const issue = await gh.createIssue(iteration.issuesRepo, {
        title: this.publishable(child.title, iteration),
        body: this.publishable(
          iterationChildBody(
            child,
            { iteration: own.number, dependsOn: dependencyIssues(child, children) },
            iteration.scoutId ?? '',
          ),
          iteration,
        ),
        labels,
      });
      // Read again: the record may have changed while the issue was created.
      const latest = store.getIteration(iterationId).children;
      store.updateIteration(iterationId, {
        children: latest.map((c) => (c.position === position ? { ...c, issue } : c)),
      });
    }
  }

  /**
   * Accept a pending iteration as a whole, by a human (who labeled its issue ares1:ready) or
   * without one (`auto`: its issue gets ares1:ready and ares1:auto here, and the acceptance counts
   * once toward today's limit). Each of its steps' issues still open and undecided gets
   * ares1:ready (and ares1:auto) with it; intake creates their Runs in the order of their
   * dependencies. Its steps wait for the ones they depend on (`waiting`), or are `ready`.
   */
  private async acceptIteration(repo: Repo, iteration: Iteration, auto: boolean): Promise<void> {
    const own = iteration.issue;
    if (iteration.status !== 'pending' || !own) return;
    const gh = this.host();
    const full = iteration.issuesRepo;
    const accepted = (labels: readonly string[]) => [
      ...new Set([...withStatusLabel(labels, LABELS.ready), ...(auto ? [LABELS.auto] : [])]),
    ];
    for (const child of iteration.children) {
      if (!child.issue) continue;
      const issue = await gh.getIssue(full, child.issue.number);
      // Closed meanwhile, or decided on its own already: left as it is.
      if (issue.state !== 'open' || hasStatusLabel(issue.labels)) continue;
      await gh.setLabels(full, issue.number, accepted(issue.labels));
    }
    if (auto) {
      const issue = await gh.getIssue(full, own.number);
      await gh.setLabels(full, own.number, accepted(issue.labels));
    }
    recordAccepted(this.deps.store, iteration.id, repo.name, auto);
  }

  /**
   * Follow the repo's iterations on this bridge's platform that are not over
   * (`followIteration`), but those a scout is writing out right now: the next round follows them.
   * Runs whatever the work switch: it starts no work. A failure of one iteration leaves the others
   * to go on and fails the round afterwards; it is tried again the next round.
   */
  private async followIterations(name: string): Promise<void> {
    const repo = this.deps.store.findRepo(name);
    if (!repo) return;
    const open = this.deps.store
      .listIterations({ repoId: repo.id, status: ITERATION_OPEN_STATUSES })
      .filter((it) => it.source === this.platform.platform && it.issue !== null);
    let failure: { err: unknown } | undefined;
    for (const iteration of open) {
      if (this.stopping) break;
      if (this.writing.has(iteration.id)) continue;
      try {
        await this.followIteration(repo, iteration);
      } catch (err) {
        failure ??= { err };
      }
    }
    if (failure) throw failure.err;
  }

  /**
   * Follow an iteration that is not over. Pending, only whether a human turned it down by closing
   * its issue (cancelClosedIteration). Accepted, where each step stands by its issue and its Runs
   * (`followChildren`): done once its issue is closed as completed; failed or dropped once it is
   * closed some other way (blocking the iteration until it is reopened or replaced); running
   * while a Run works on it, waiting while a step it depends on is not done, otherwise ready. A
   * step done or replaced is not read again. Then:
   * - its issue closed: summed up and done if every step is (the Master closed it after the
   *   summary, or a human once nothing was left), otherwise turned down (cancelClosedIteration);
   * - a change of its plan GitHub failed to take in full (a step without its issue, or the plan
   *   not listing every step's): written out again (writeOutPlan), and followed the next round;
   * - otherwise each step done is checked in the plan on its issue (`checkPlanItem`), which is
   *   edited only when that changes it, and once every step is done the iteration is summed up
   *   and closed (completeIteration).
   */
  private async followIteration(repo: Repo, iteration: Iteration): Promise<void> {
    const own = iteration.issue;
    if (!own) return;
    const gh = this.host();
    const full = iteration.issuesRepo;
    if (iteration.status === 'pending') {
      const issue = await gh.getIssue(full, own.number);
      if (issue.state === 'closed') await this.cancelClosedIteration(repo, iteration, issue);
      return;
    }
    const outcomes = new Map<number, ChildOutcome>();
    for (const child of iteration.children) {
      if (!child.issue || child.status === 'done' || child.replacedBy !== undefined) continue;
      const issue = await gh.getIssue(full, child.issue.number);
      outcomes.set(
        child.position,
        issue.state === 'open' ? 'open' : issue.stateReason === 'completed' ? 'done' : 'closed',
      );
    }
    const followed = followChildren(this.deps.store, iteration.id, repo.name, outcomes);
    const issue = await gh.getIssue(full, own.number);
    const allDone = iterationStatusOf(followed.children) === 'done';
    if (issue.state === 'closed') {
      if (allDone) await this.completeIteration(repo, followed, issue);
      else await this.cancelClosedIteration(repo, followed, issue);
      return;
    }
    const numbers = followed.children.flatMap((c) => (c.issue ? [c.issue.number] : []));
    if (!writtenOut(followed) || !planLists(issue.body, numbers)) {
      // A scout that changed the plan meanwhile writes it out itself.
      if (this.writing.has(iteration.id)) return;
      this.writing.add(iteration.id);
      try {
        await this.writeOutPlan(followed);
      } finally {
        this.writing.delete(iteration.id);
      }
      return;
    }
    let body = issue.body;
    for (const child of followed.children) {
      if (child.status === 'done' && child.issue) body = checkPlanItem(body, child.issue.number);
    }
    if (body !== issue.body) {
      await gh.editIssue(full, own.number, { body: this.publishable(body, followed) });
    }
    if (allDone) await this.completeIteration(repo, followed, issue);
  }

  /**
   * A human closed the issue of an iteration that was not done (as not planned, or any other
   * way: the Master closes it only once every step is done). Nobody wants the rest of it, so for
   * each step neither done nor over nor replaced: its unfinished Run is terminated
   * (`run.iteration_closed`, so that neither the Run's page nor the scout takes it for a
   * failure), and its issue, if still open, gets a comment saying why (quoting the last comment
   * a trusted human left on the iteration's issue, which the scout then reads as the reason) and
   * is closed as not planned, its status label removed. Then the iteration is cancelled
   * (`recordCancelled`). The iteration's issue stays as the human left it, their reason its last
   * comment. A failure leaves it to the next round, which goes on with the steps still open.
   */
  private async cancelClosedIteration(
    repo: Repo,
    iteration: Iteration,
    own: HostIssue,
  ): Promise<void> {
    const gh = this.host();
    const store = this.deps.store;
    const full = iteration.issuesRepo;
    const master = await this.masterLogin();
    const reason =
      (await gh.listComments(full, own.number)).findLast(
        (c) => isTrusted(c, master) && !isMasterCommentBy(c, master),
      )?.body ?? null;
    for (const child of iteration.children) {
      if (this.stopping) return;
      if (!child.issue || child.replacedBy !== undefined || STEP_OVER.includes(child.status)) {
        continue;
      }
      const number = child.issue.number;
      const run = store.unfinishedRunForIssue(this.platform.issueRef(full, number));
      const terminated = run
        ? await this.cancelForClosedIteration(run.id, number, own.number)
        : null;
      const issue = await gh.getIssue(full, number);
      if (issue.state !== 'open') continue;
      await this.comment(
        full,
        number,
        closedWithIterationComment({ iteration: own.number, runId: terminated, reason }),
        iteration,
      );
      const labels = withStatusLabel(issue.labels, null);
      if (labels.length !== issue.labels.length) await gh.setLabels(full, number, labels);
      await gh.close(full, number, 'not_planned');
    }
    recordCancelled(store, iteration.id, repo.name);
  }

  /**
   * Terminate the unfinished Run of step #`number` whose iteration (#`iteration`) a human closed,
   * as cancelForClosedIssue does for a closed issue: caught up on the issue already (the Master
   * closes the issue itself, with a comment saying why), and recorded as `run.iteration_closed`.
   * Returns its id, or null when it finished meanwhile.
   */
  private async cancelForClosedIteration(
    runId: string,
    number: number,
    iteration: number,
  ): Promise<string | null> {
    try {
      await this.deps.engine.cancel(runId);
    } catch (err) {
      // It finished meanwhile; it is caught up on the issue as usual.
      if (err instanceof InvalidStateError) return null;
      throw err;
    }
    const store = this.deps.store;
    store.tx(() => {
      const run = store.getRun(runId);
      store.setIssueSynced(runId, run.status);
      store.setIssueDiscussionSynced(runId, run.discussion.length);
      store.event(runId, 'run.iteration_closed', {
        repo: run.issue?.repo ?? '',
        issue: number,
        iteration,
      });
    });
    return runId;
  }

  /**
   * Change the plan of the repo's iteration under way as a scout says (`recordAdjustment`): its
   * steps added, the ones they replace marked, the closing step waiting for them, the note kept,
   * all recorded first. Then GitHub follows: the new steps' issues, the dependencies of the steps
   * whose changed, the plan on the iteration's issue (writeOutPlan), and a comment there with the
   * note and the changes. Nothing is written on GitHub while a poll writes the iteration out; that
   * poll's next round does it then. Failures are reported, not thrown: the scout keeps its
   * result, and a later round finishes writing the plan out (followIteration).
   */
  private async adjustIteration(
    scout: Scout,
    repo: Repo,
    iteration: Iteration,
    update: IterationUpdate,
  ): Promise<void> {
    const own = iteration.issue;
    if (iteration.source !== this.platform.platform || !own) return;
    const store = this.deps.store;
    const { adjusted } = recordAdjustment(store, iteration.id, repo.name, update, scout.id);
    if (!this.writing.has(iteration.id)) {
      this.writing.add(iteration.id);
      try {
        await this.writeOutPlan(store.getIteration(iteration.id));
      } catch (err) {
        this.report(err);
      } finally {
        this.writing.delete(iteration.id);
      }
    }
    const children = store.getIteration(iteration.id).children;
    const byPosition = new Map(children.map((c) => [c.position, c]));
    const added = adjusted.added.map((position): AddedStep => {
      const child = byPosition.get(position);
      const old = adjusted.replaced.find((r) => r.by === position);
      return {
        position,
        number: child?.issue?.number ?? null,
        title: child?.title ?? '',
        ...(old
          ? {
              replaces: {
                position: old.position,
                number: byPosition.get(old.position)?.issue?.number ?? null,
              },
            }
          : {}),
      };
    });
    try {
      await this.comment(
        iteration.issuesRepo,
        own.number,
        iterationAdjustedComment({
          note: update.note,
          scoutId: scout.id,
          added,
          leftOut: adjusted.leftOut,
          max: MAX_ITERATION_CHILDREN,
        }),
        iteration,
      );
    } catch (err) {
      this.report(err);
    }
  }

  /**
   * Bring an iteration's issues on GitHub in line with its plan after the plan changed: create
   * the issues of the steps that have none (createStepIssues); rewrite the dependencies of each
   * step not over whose issue names other ones than the plan now has (`withDependsOn`: a step it
   * depends on was replaced, or the closing step waits for steps added); then write the plan on
   * the iteration's issue: all of it again while it waits to be accepted, otherwise item by item
   * (`revisedPlan`), keeping whatever else a human wrote. Returns the iteration as recorded then.
   */
  private async writeOutPlan(iteration: Iteration): Promise<Iteration> {
    const own = iteration.issue;
    if (!own) return iteration;
    const store = this.deps.store;
    const gh = this.host();
    const full = iteration.issuesRepo;
    await this.createStepIssues(iteration.id, own);
    const written = store.getIteration(iteration.id);
    for (const child of written.children) {
      if (!child.issue || child.replacedBy !== undefined || STEP_OVER.includes(child.status)) {
        continue;
      }
      const deps = dependencyIssues(child, written.children);
      const issue = await gh.getIssue(full, child.issue.number);
      if (issue.state !== 'open' || sameIssues(parseDependsOn(issue.body), deps)) continue;
      await gh.editIssue(full, issue.number, {
        body: this.publishable(withDependsOn(issue.body, own.number, deps), written),
      });
    }
    const issue = await gh.getIssue(full, own.number);
    const body =
      written.status === 'pending'
        ? iterationBody(iterationText(written), written.scoutId ?? '', false)
        : revisedPlan(issue.body, iterationText(written));
    if (body !== issue.body) {
      await gh.editIssue(full, own.number, { body: this.publishable(body, written) });
    }
    return written;
  }

  /**
   * Sum up an iteration whose steps are all done: its summary (`iterationSummary`, put together
   * from the Runs' records) posted on its issue through comment(), so marked and redacted, and
   * recorded; then its issue closed as completed, its status label removed; then the iteration
   * done, with an `iteration.completed` event. The summary is posted once: a later round, after
   * GitHub failed or the Master stopped halfway, goes on from where it got (`summaryPosted`, and
   * the summary's marker among the issue's comments for a stop right after posting it).
   */
  private async completeIteration(
    repo: Repo,
    iteration: Iteration,
    issue: HostIssue,
  ): Promise<void> {
    const store = this.deps.store;
    const gh = this.host();
    const full = iteration.issuesRepo;
    if (!iteration.summaryPosted) {
      const summary = iterationSummary(store, iteration);
      const master = await this.masterLogin();
      const comments = await gh.listComments(full, issue.number);
      if (!comments.some((c) => isIterationSummaryComment(c, master))) {
        await this.comment(full, issue.number, iterationSummaryComment(summary), iteration);
      }
      store.updateIteration(iteration.id, { summaryPosted: true, summary });
    }
    if (issue.state === 'open') {
      const labels = withStatusLabel(issue.labels, null);
      if (labels.length !== issue.labels.length) await gh.setLabels(full, issue.number, labels);
      await gh.close(full, issue.number, 'completed');
    }
    recordDone(store, iteration.id, repo.name);
  }

  // ---- status ----------------------------------------------------------------------

  /** The platform's section, its repos and the bridge's last poll, for the dashboard. */
  status(): GitHubStatus {
    const section = this.platform.section();
    const repos: GitHubRepoStatus[] = Object.entries(section?.repos ?? {}).map(([name, cfg]) => {
      const repo = this.deps.store.findRepo(name);
      const problems = [...(this.cfg.errors[this.platform.configKey(name)] ?? [])];
      if (!repo) problems.push(notRegistered(name));
      return {
        ...this.deps.scouting.sourceStatus(name, cfg, repo, problems, this.scoutWaiting.get(name)),
        issuesRepo: this.platform.knownIssuesRepo(repo, cfg),
        push: cfg.push,
        deliver: cfg.deliver,
      };
    });
    return {
      platform: this.platform.platform,
      host: this.platform.platform === 'gitlab' ? this.platform.remoteHost() : null,
      enabled: section !== undefined,
      account: section?.account ?? null,
      pollMinutes: this.platform.pollMinutes(),
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      repos,
    };
  }
}
