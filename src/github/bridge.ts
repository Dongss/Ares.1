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
import { targetRepairRequirement } from '../backlog/target-repair.js';
import { brandName } from '../brand.js';
import {
  attemptsAllowed,
  changeRequestTerms,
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
  TARGET_CI_EVENT,
  TARGET_CI_LOGS_MAX,
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_DUE_EVENTS,
  TARGET_REPAIR_FILED_EVENT,
  type TargetCiHealthChange,
  type TargetFixedEventData,
  type TargetRepairBasis,
  type TargetRepairClosedEventData,
  type TargetRepairFiledEventData,
  targetBrokenStart,
  targetCiChanged,
  targetCiDetails,
  targetCiHealthChange,
  targetCiOf,
  targetCiPlatform,
  targetCiState,
  targetFixedOf,
  targetRepairClosedData,
  targetRepairDue,
  targetRepairObsolete,
  targetRepairsFiled,
} from '../config/flow.js';
import {
  findTemplate,
  giteaConfigKey,
  githubConfigKey,
  gitlabConfigKey,
  type HomePaths,
  type LoadedConfig,
} from '../config/load.js';
import { repoSecretValues } from '../config/repo-env.js';
import type {
  GiteaRepoConfig,
  GitHubRepoConfig,
  GitLabRepoConfig,
  WorkflowTemplate,
} from '../config/schema.js';
import { type Engine, InvalidStateError } from '../engine/engine.js';
import { storedRunTimes } from '../engine/times.js';
import type {
  ChangeRequest,
  ChangeRequestStatus,
  CodeHost,
  HostCheck,
  HostIssue,
} from '../host/code-host.js';
import { CodeHostFactory, type CodeHostPlatform } from '../host/factory.js';
import { t } from '../i18n.js';
import { NotFoundError, type RunIssueKey, type Store } from '../store/store.js';
import {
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
import { errorMessage, nowIso } from '../util.js';
import { isAncestor, git as runGit } from '../workspace/git.js';
import { RemoteMerges } from '../workspace/remote-merge.js';
import {
  repoMerging,
  runMerging,
  TargetSync,
  type TargetTransport,
} from '../workspace/target-sync.js';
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
  parseTargetRepair,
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
  targetRepairAcceptedComment,
  targetRepairBody,
  targetRepairClosedComment,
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

// What the merges of a diverged target branch publish and tell, kept importable from here.
export {
  type FailedCheck,
  mergeRemoteGoal,
  mergeRemoteMessage,
  type RemoteMergeFailure,
} from '../workspace/remote-merge.js';

/** How many of the latest closed issues the scout sees, done or not. */
const SCOUT_RECENT_CLOSED = 30;
/** How many issues closed as not planned the scout sees besides, with their reasons. */
const SCOUT_NOT_PLANNED = 300;
/**
 * How many of the latest closed issues of a related repo the scout sees: fewer than of the repo
 * scouted, whose own work it plans.
 */
const RELATED_RECENT_CLOSED = 15;
/**
 * How many different GitHub errors one streak of failures records (and notifies). Error messages
 * may carry what changes on every call, such as a request id; without a cap such a streak would
 * keep growing the set and keep notifying. Past it, the streak records no new github.error.
 */
const MAX_REPORTED_ERRORS = 20;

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
  if (events.some((e) => e.type === TARGET_REPAIR_CANCELLED_EVENT)) return 'target_fixed';
  return 'cancelled';
}

/**
 * Whether the Run was cancelled as no longer needed, the target branch it was to fix having been
 * fixed another way (`Engine.cancelTargetRepair`, which records run.target_repair_cancelled in the
 * same transaction).
 */
function cancelledAsNotNeeded(store: Store, run: Pick<Run, 'id' | 'status'>): boolean {
  return (
    run.status === 'cancelled' &&
    store.listEvents(run.id).some((e) => e.type === TARGET_REPAIR_CANCELLED_EVENT)
  );
}

/** The code host an event the bridge recorded is of: GitLab's and Gitea's carry it in their data. */
const eventPlatform = (e: Pick<EventRow, 'data'>): HostPlatform =>
  e.data.platform === 'gitlab' || e.data.platform === 'gitea' ? e.data.platform : 'github';

/** What tells an issue to fix a repo's target branch in `repairsFoundClosed`. */
const repairKey = (name: string, number: number) => JSON.stringify([name, number]);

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

/**
 * A repo's settings in its platform's section of config.yaml (`github.repos` / `gitlab.repos` /
 * `gitea.repos`).
 */
type HostRepoConfig = GitHubRepoConfig | GitLabRepoConfig | GiteaRepoConfig;

/**
 * A platform's section of config.yaml (`github` / `gitlab` / `gitea`), as far as the bridge reads
 * it.
 */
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
    return changeRequestTerms(this.platform).host;
  }

  /** The platform's section of config.yaml; undefined when config.yaml has none. */
  section(): HostSection | undefined {
    const master = this.config().master;
    switch (this.platform) {
      case 'github':
        return master.github;
      case 'gitlab':
        return master.gitlab;
      case 'gitea':
        return master.gitea;
    }
  }

  /** The repo's settings in the platform's section; undefined when it is not there. */
  repoConfig(name: string): HostRepoConfig | undefined {
    return this.section()?.repos[name];
  }

  /**
   * The environment variable the Master reads the platform's API token from: Gitea's
   * `token_env`; null for GitHub and GitLab, whose CLIs keep their logins, and without a section.
   */
  tokenEnv(): string | null {
    return this.platform === 'gitea' ? (this.config().master.gitea?.token_env ?? null) : null;
  }

  /** How often the bridge looks at the platform (`poll_minutes`). */
  pollMinutes(): number {
    return this.section()?.poll_minutes ?? DEFAULT_POLL_MINUTES;
  }

  /** Key of the repo's problems in the loaded config's `errors`. */
  configKey(name: string): string {
    switch (this.platform) {
      case 'github':
        return githubConfigKey(name);
      case 'gitlab':
        return gitlabConfigKey(name);
      case 'gitea':
        return giteaConfigKey(name);
    }
  }

  /** Where the repos' settings are in config.yaml, for messages: `github.repos`. */
  reposPath(): string {
    return `${this.platform}.repos`;
  }

  /** Where the repo's settings are in config.yaml, for messages: `github.repos.<name>`. */
  configPath(name: string): string {
    return `${this.reposPath()}.${name}`;
  }

  /**
   * The platform's client: gh or glab, as the account the section names, or Gitea's REST client
   * with the token of the variable the section names.
   */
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
   * or Gitea repo always has; for a GitHub repo without it, resolved by gh from the repo's
   * remotes, once.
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

  /**
   * The host the platform's git remotes point at: github.com, the GitLab's `host`, or the host
   * name of the Gitea's `url`, with its port if it has one.
   */
  remoteHost(): string {
    switch (this.platform) {
      case 'github':
        return 'github.com';
      case 'gitlab':
        return this.config().master.gitlab?.host ?? 'gitlab.com';
      case 'gitea': {
        const url = this.config().master.gitea?.url;
        return (url ? URL.parse(url)?.host : undefined) ?? '';
      }
    }
  }

  /**
   * Whether a git remote's URL (`url`, without .git) is of the project `full` on the platform:
   * over ssh as host:project, over https as host/project. On Gitea the https form has the port
   * and the path it is served under (https://example.com:3000/gitea/owner/name), and the ssh form
   * the host name alone, the port of `url` being its web server's.
   */
  isRemoteOf(url: string, full: string): boolean {
    if (this.platform !== 'gitea') {
      const host = this.remoteHost();
      return url.endsWith(`${host}:${full}`) || url.endsWith(`${host}/${full}`);
    }
    const gitea = URL.parse(this.config().master.gitea?.url ?? '');
    if (!gitea) return false;
    const root = `${gitea.host}${gitea.pathname.replace(/\/+$/, '')}`;
    return url.endsWith(`${gitea.hostname}:${full}`) || url.endsWith(`${root}/${full}`);
  }

  /**
   * The Gitea's address (`gitea.url`), which the dashboard links to its issues by; the host name
   * for GitLab (`gitlab.host`); null for GitHub.
   */
  statusHost(): string | null {
    switch (this.platform) {
      case 'github':
        return null;
      case 'gitlab':
        return this.remoteHost();
      case 'gitea':
        return this.config().master.gitea?.url ?? null;
    }
  }

  /**
   * Whether the Run's issue is on this platform (`RunIssue.platform`), so that this bridge, and
   * not another platform's, follows it. False for a Run of no issue.
   */
  ownsRun(run: Pick<Run, 'issue'>): boolean {
    return run.issue !== null && (run.issue.platform ?? 'github') === this.platform;
  }

  /** What a Run's issue records of the platform: nothing on GitHub, as before GitLab was. */
  issueFields(): Pick<RunIssue, 'platform'> {
    return this.platform === 'github' ? {} : { platform: this.platform };
  }

  /**
   * Issue `number` of `repo` on this platform, as the store looks up its Runs: an issue of the
   * same path and number on another platform is another issue.
   */
  issueRef(repo: string, number: number): RunIssueKey {
    return { repo, number, ...this.issueFields() };
  }

  /**
   * The data of an event the bridge records about the platform or an issue on it (`github.*`,
   * `issue.auto_accepted`), with `platform: 'gitlab'` on GitLab and `platform: 'gitea'` on Gitea,
   * so that the dashboard and the notifications tell them apart; GitHub's go without, as before.
   */
  eventData(data: Record<string, unknown>): Record<string, unknown> {
    return this.platform === 'github' ? data : { ...data, platform: this.platform };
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
   * as the section's account, or Gitea's REST client.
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
 * (`github.repos`), GitLab's (`gitlab.repos`) or Gitea's (`gitea.repos`), one platform per bridge
 * (`BridgePlatform`), each polling on its own. The issue protocol is the same on all of them
 * (labels, hidden markers, iterations, src/github/issues.ts), and so are pull requests: a GitHub
 * or Gitea repo's with deliver: pr, a GitLab repo's merge requests with deliver: mr
 * (`repoDeliversByPr`).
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
 * - target CI: the checks of the commit the target branch points at on the code host are read
 *   each poll, and a change of how they stand is recorded (`repo.target_ci`) for the dashboard;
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
  /**
   * The pulling and pushing of the target branches, with the commit last pushed and why a
   * fast-forward was refused; what happens when they diverge is `merges`'.
   */
  private readonly target: TargetSync;
  /**
   * The repos whose target branch and the one on the platform diverged, and their merges: by the
   * Master, by a Run, or by a human (`RemoteMerges`). Nothing is pushed while one lasts.
   */
  private readonly merges: RemoteMerges;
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
  /**
   * The issues to fix a target branch, by repo name and number (`repairKey`), found closed on the
   * platform although no longer needed (`closeTargetRepairs`): by a human, or by syncRuns once
   * their Runs failed for good. Not asked about again while this Master runs.
   */
  private readonly repairsFoundClosed = new Set<string>();
  /**
   * The commit each repo's target branch points at on the platform, by repo id, as a fetch or a
   * push of it found it (`targetTransport`'s `track`): what `followTargetCi` reads the checks of.
   * Forgotten at the start of each round, so that only what this round fetched or pushed counts.
   */
  private readonly platformHeads = new Map<string, string>();
  /**
   * The latest failure to read the CI of a repo's target branch that was warned of, by repo name:
   * each message once per streak, which ends with a read that goes through.
   */
  private readonly ciWarned = new Map<string, string>();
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
    this.target = new TargetSync({
      event: (type, data) => this.hostEvent(null, type, data),
      merging: (repo) => repoMerging(this.deps.store, repo),
      diverged: (repo, local, remote) => this.merges.diverged(repo, repo.name, local, remote),
      converged: (repo) => this.merges.converged(repo.id),
    });
    this.merges = new RemoteMerges({
      store: deps.store,
      engine: deps.engine,
      paths: deps.paths,
      config: deps.config,
      target: this.target,
      nodeMissing: deps.nodeMissing,
      stopping: () => this.stopping,
      event: (type, data) => this.hostEvent(null, type, data),
      hostName: () => this.platform.name,
      runSettings: (_repo, name) => {
        const cfg = this.platform.repoConfig(name);
        if (!cfg?.push) return null;
        const template = this.template(name, cfg);
        if (!template?.stages.some((s) => s.kind === 'agent')) return null;
        return { templateId: cfg.template, template, autoMerge: cfg.auto_merge };
      },
    });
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
   * The scouts' own records and leftovers are taken care of by `Scouting.start`, and the temporary
   * worktrees of merges a previous Master left (`removeLeftoverMergeDirs`, which are no
   * platform's), both of which the Master runs before this, once for all the bridges.
   */
  start(opts: { poll: boolean } = { poll: true }): void {
    this.deps.store.bus.on('event', this.onEvent);
    if (opts.poll) this.schedulePoll(2_000);
  }

  /** The scouts in progress are stopped by `Scouting.stop`, which the Master runs alongside. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.merges.stop();
    this.deps.store.bus.off('event', this.onEvent);
    clearTimeout(this.pollTimer);
    clearTimeout(this.syncTimer);
    clearTimeout(this.redoTimer);
    await this.chain;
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
   * Record a `github.*` event of the bridge, with the platform in its data on GitLab and Gitea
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
   * for one (deliver: pr) and follow those opened, close the issues to fix a target branch that
   * was fixed another way, open the issue to fix a target branch broken by
   * itself, finish writing out the iterations scouts left halfway, accept proposals the settings
   * allow, start Runs for ready issues (the steps of an iteration once their dependencies are
   * done), terminate Runs whose issue a human closed and start over those whose issue a human
   * changed, catch issues up, follow the iterations under way (blocked by a step that failed or
   * was dropped, turned down when a human closed their issue, summed up once done), pass on
   * replies to the assessments' questions, carry out the commands trusted humans wrote on issues
   * (approve, reject, retry, confirm, resume, cancel), push the target branches and read the CI
   * of the commits they point at on GitHub (`followTargetCi`), recording a target branch broken
   * when it failed (`watch_ci`) or fixed when it passed on a newer commit, start a scout where the
   * repo is idle. With the work switch off only the pulling, the pull requests, the closing of
   * issues no longer needed, the terminating, the catching up, the pushing and the reading of CI
   * happen: none of them starts new work.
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
      // What the platform's target branches point at is found again by this round's fetches.
      this.platformHeads.clear();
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
      // With the work switch off too, as it starts nothing. After followPullRequests, so that a
      // fixing Run whose pull request was merged counts as merged; before fileTargetRepair, so
      // that the issue of a time broken that is over is closed before the next one's is opened.
      await each((name) => this.closeTargetRepairs(name));
      if (working) {
        // Before acceptBacklog and intake: an issue to fix a target branch, accepted at once
        // under auto-accept, gets its Run this round.
        await each(async (name) => {
          await this.fileTargetRepair(name);
        });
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
      // After the push, so that the commit just pushed is the one whose CI is read. With the work
      // switch off too, as it starts nothing: what it records of the branch's health (broken or
      // fixed by the CI) only holds Runs back or lets them go. It never fails the round; the
      // requirement to fix a branch it finds broken is filed at once (the Master's listener).
      for (const name of Object.keys(section.repos)) await this.followTargetCi(name);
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

  /** The error of a repo not in the platform's section of config.yaml. */
  private notInSection(name: string): NotFoundError {
    const repos = this.platform.reposPath();
    return new NotFoundError(
      t({
        zh: `config.yaml 的 ${repos} 里没有 ${name}`,
        en: `${name} is not in ${repos} of config.yaml`,
      }),
    );
  }

  private repoSetup(name: string): { repo: Repo; cfg: HostRepoConfig } {
    const cfg = this.platform.repoConfig(name);
    if (!cfg) throw this.notInSection(name);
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
          {
            confirmGoal: untrusted ? untrustedGoalMessage(issue) : undefined,
            // The issue the Master opened to fix the target branch: its Run does not wait for the
            // fix, and goes before the repo's other Runs. Only the marker of a trusted author.
            fixesTarget: !untrusted && parseTargetRepair(issue.body) !== null,
          },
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
   * `confirmGoal`: the issue's author is not trusted, a human confirms the goal first.
   * `fixesTarget`: the issue is the one the Master opened to fix the repo's target branch
   * (`Run.fixesTarget`).
   */
  private createIssueRun(
    repo: Repo,
    cfg: HostRepoConfig,
    goal: string,
    issue: Omit<RunIssue, 'platform'>,
    opts: { confirmGoal?: string; fixesTarget?: boolean } = {},
  ): Run {
    return this.deps.engine.createRun({
      repo: repo.name,
      template: cfg.template,
      goal,
      overrides: issueRunOverrides(this.template(repo.name, cfg), cfg.auto_merge),
      issue: { ...issue, ...this.platform.issueFields() },
      confirmGoal: opts.confirmGoal,
      fixesTarget: opts.fixesTarget ?? false,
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
   * accepted as a whole, by its riskiest and largest step (`iterationKind`), and counts once. An
   * issue to fix the target branch (`targetRepairIssues`) is accepted whatever the limits on risk,
   * size and the day's count, and counts nothing against the latter, as when it is filed
   * (`fileTargetRepair`); only the day's budget holds it back.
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
    const waiting = untriaged(open).sort((a, b) => a.number - b.number);
    const repairs = await this.targetRepairIssues(waiting);
    for (const issue of repairs) {
      if (this.stopping || this.overBudget(repo, cfg)) break;
      await this.host().setLabels(full, issue.number, [
        ...withStatusLabel(issue.labels, LABELS.ready),
        LABELS.auto,
      ]);
      await this.comment(full, issue.number, targetRepairAcceptedComment(), { repoId: repo.id });
    }
    const scouts = this.deps.store.listScouts({ repoId: repo.id, limit: 200 });
    const iterations = this.hostIterations(repo, full, 'pending');
    for (const issue of waiting) {
      if (repairs.includes(issue)) continue;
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

  // ---- the target branch broken by itself ------------------------------------

  /**
   * Open the issue to fix the target branch of the repo named `name` if one is due, and take it
   * at once if it was accepted at once, now rather than at the next poll: the Master calls it when
   * `repo.target_broken` is recorded. The issue of an earlier time broken no longer needed is
   * closed first (`closeTargetRepairs`), as in a poll. Nothing while the work switch is off (the
   * poll that turning it on starts files it) or for a repo not in this platform's section; a
   * failure is reported, and the next poll tries again.
   */
  fileTargetRepairNow(name: string): Promise<void> {
    return this.serial(async () => {
      if (this.stopping || !this.deps.store.working || !this.platform.repoConfig(name)) return;
      try {
        await this.closeTargetRepairs(name);
        if (!(await this.fileTargetRepair(name))) return;
        // As a poll does before it creates Runs.
        await this.deps.refreshTemplates?.();
        await this.intake(name);
      } catch (err) {
        this.report(err);
      }
    });
  }

  /**
   * Open the issue to fix the repo's target branch, broken by itself, when one is due
   * (`targetRepairDue`): one per time broken, and none while the repo has one open. Its title and
   * text are `targetRepairRequirement`'s, its footer carries the hidden marker the Master tells it
   * by (`targetRepairBody`), and both are `publishable`: the repo's variables and secret files
   * masked, the home directory left out. Under the repo's auto-accept (max_risk not none) and
   * within the day's budget it is labeled ares1:ready and ares1:auto at once, whatever the limits
   * on risk, size and the day's count, and counts nothing against the latter (no
   * issue.auto_accepted); else it waits for a human as ares1:proposal. Recorded as
   * repo.target_repair_filed; its Runs fix the target branch by its marker (`intake`).
   *
   * Whether one was filed for this time broken is read from the store; but the Master may have
   * stopped between creating the issue and recording it, so the open issues labeled
   * ares1:proposal are looked at too: an open issue to fix the target branch
   * (`targetRepairIssues`), whichever time broken it was opened for, is recorded as filed for
   * this one rather than another opened. Returns whether it opened an issue accepted at once.
   */
  private async fileTargetRepair(name: string): Promise<boolean> {
    const { repo, cfg } = this.repoSetup(name);
    // From the store first: nothing is asked of the platform while none is due.
    if (!targetRepairDue(this.targetRepairEvents(), name, false)) return false;
    const full = await this.issuesRepo(repo, cfg);
    const host = this.host();
    // Filed with ares1:proposal, which it keeps whatever it goes through (accepted, its Run):
    // asked by that label, so that the repo's other open issues, however many, do not crowd it
    // out of the page, as one filed by a Master that stopped before recording it could be.
    const repairs = await this.targetRepairIssues(
      await host.listIssues(full, { state: 'open', label: LABELS.proposal, limit: 100 }),
    );
    if (this.stopping) return false;
    // Read again: the branch may have been found fixed while the platform answered.
    const basis = targetRepairDue(this.targetRepairEvents(), name, false);
    if (!basis) return false;
    const open =
      repairs.find((i) => parseTargetRepair(i.body)?.brokenAt === basis.brokenAt) ?? repairs[0];
    if (open) {
      this.recordTargetRepairFiled(name, basis, open, open.labels.includes(LABELS.auto));
      return false;
    }
    await this.ensureLabels(full);
    const auto = cfg.auto_accept.max_risk !== 'none' && !this.overBudget(repo, cfg);
    const about: TextAbout = { repoId: repo.id };
    const publish = (text: string) => this.publishable(text, about);
    const place = { repo: name, targetBranch: repo.targetBranch };
    const p = targetRepairRequirement(basis, place, publish);
    const issue = await host.createIssue(full, {
      title: publish(p.title),
      body: publish(targetRepairBody(p, basis, auto)),
      labels: auto ? [LABELS.proposal, LABELS.ready, LABELS.auto] : [LABELS.proposal],
    });
    this.recordTargetRepairFiled(name, basis, issue, auto);
    return auto;
  }

  /**
   * The events whether a repo's issue to fix its target branch is due goes by
   * (`TARGET_REPAIR_DUE_EVENTS`) and those recording such issues closed by the Master
   * (`TARGET_REPAIR_CLOSED_EVENT`), every repo's.
   */
  private targetRepairEvents(): EventRow[] {
    const store = this.deps.store;
    return [...TARGET_REPAIR_DUE_EVENTS, TARGET_REPAIR_CLOSED_EVENT].flatMap((type) =>
      store.listEventsOfType(type, ''),
    );
  }

  /**
   * The issues among `issues` that fix the repo's target branch: with the hidden marker in their
   * footer (`parseTargetRepair`), written by someone the Master trusts, as its own are. Anybody
   * can copy the marker into an issue of theirs; that does not make it one.
   */
  private async targetRepairIssues(issues: readonly HostIssue[]): Promise<HostIssue[]> {
    const marked = issues.filter((i) => parseTargetRepair(i.body) !== null);
    if (marked.length === 0) return [];
    const login = await this.masterLogin();
    return marked.filter((i) => isTrusted(i, login));
  }

  /**
   * Record repo.target_repair_filed: `issue` fixes the target branch of the repo named `name` for
   * the time broken `basis` is of, accepted at once (`auto`) or waiting for a human; for phase ci
   * with the code host and the failed checks, which its notification links.
   */
  private recordTargetRepairFiled(
    name: string,
    basis: TargetRepairBasis,
    issue: Pick<HostIssue, 'number' | 'url'>,
    auto: boolean,
  ): void {
    const { brokenAt, commit, phase, command } = basis;
    const data: TargetRepairFiledEventData = {
      repo: name,
      brokenAt,
      commit,
      phase,
      command,
      source: this.platform.platform,
      issue: { number: issue.number, url: issue.url },
      auto,
      ...targetCiDetails(basis),
    };
    this.hostEvent(null, TARGET_REPAIR_FILED_EVENT, { ...data });
  }

  /**
   * Close the issues of the repo named `name` to fix its target branch that are no longer needed
   * now rather than at the next poll: the Master calls it when `repo.target_fixed` is recorded.
   * Nothing for a repo not in this platform's section; a failure is reported, and the next poll
   * tries again.
   */
  closeTargetRepairsNow(name: string): Promise<void> {
    return this.serial(async () => {
      if (this.stopping || !this.platform.repoConfig(name)) return;
      try {
        await this.closeTargetRepairs(name);
      } catch (err) {
        this.report(err);
      }
    });
  }

  /**
   * Close the repo's issues to fix its target branch that are no longer needed
   * (`targetRepairObsolete`): the time broken each was opened for is over, the branch found fixed
   * on some commit, and not by the issue's Run: it has none, or one that did not complete, is
   * neither past its merge stage nor merging, has no commits of its own in the fix, and whose pull
   * request (deliver: pr) was not merged. Its unfinished Run is cancelled first
   * (`Engine.cancelTargetRepair`, which records run.target_repair_cancelled with it), so that
   * neither followIssues takes the issue for one a human closed nor syncRuns comments that the Run
   * was terminated; then a comment says on which commit the branch was fixed, that the issue's Run
   * did not do it and that the issue is no longer needed (`targetRepairClosedComment`, through
   * `comment`: marked and publishable), the status label goes, the issue is closed as not planned
   * and repo.target_repair_closed is recorded. An issue whose Run fixed it is left to syncRuns,
   * which closes it as completed.
   *
   * The issues looked at are those recorded as filed (repo.target_repair_filed) on this platform
   * and not as closed by the Master; one is asked of the platform only once the store says it is
   * no longer needed, and one found closed already (by a human, or by syncRuns after its Runs
   * failed for good) is not asked about again while this Master runs. A failure of the platform
   * leaves the rest to the next poll.
   */
  private async closeTargetRepairs(name: string): Promise<void> {
    const store = this.deps.store;
    const repo = store.findRepo(name);
    if (!repo) return;
    const events = this.targetRepairEvents();
    const open = this.unclosedTargetRepairs(name, events);
    if (open.size === 0) return;
    const runs = store.listRuns({ repoId: repo.id }).filter((r) => this.platform.ownsRun(r));
    for (const [number, filed] of open) {
      if (this.stopping) return;
      if (this.repairsFoundClosed.has(repairKey(name, number))) continue;
      const brokenSince = targetBrokenStart(this.targetRepairEvents(), name);
      if (filed.brokenAts.has(brokenSince ?? '')) continue;
      // The latest end of the times broken it was filed for.
      const fixed = [...filed.brokenAts]
        .map((brokenAt) => targetFixedOf(events, name, brokenAt))
        .filter((f) => f !== null)
        .sort((a, b) => a.brokenAt.localeCompare(b.brokenAt))
        .at(-1);
      if (!fixed) continue;
      const latest = runs
        .filter((r) => r.issue?.number === number)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .at(-1);
      const run = latest ? store.getRun(latest.id) : undefined;
      if (!(await this.repairObsolete(run, fixed, brokenSince))) continue;
      const { cfg } = this.repoSetup(name);
      const full = await this.issuesRepo(repo, cfg);
      const host = this.host();
      if (run?.blocked?.kind === 'pr_open' && run.pr) {
        // Merged on the code host: followPullRequests completes the Run, and syncRuns closes the
        // issue as completed.
        if ((await host.getChangeRequest(full, run.pr.number)).state === 'merged') continue;
      }
      const issue = await host.getIssue(full, number);
      if (issue.state === 'closed') {
        this.repairsFoundClosed.add(repairKey(name, number));
        continue;
      }
      // Its own marker may say another time broken: the one it was opened for.
      const marked = parseTargetRepair(issue.body)?.brokenAt;
      if (this.stopping || (marked !== undefined && marked === brokenSince)) continue;
      if (run && !FINISHED_RUN_STATUSES.includes(run.status)) {
        await this.deps.engine.cancelTargetRepair(run.id, fixed, { prNotMerged: true });
        // Not cancelled: it moved on meanwhile (to its merge, say); the next poll looks again.
        if (!cancelledAsNotNeeded(store, store.getRun(run.id))) continue;
      }
      const cancelled = run && cancelledAsNotNeeded(store, store.getRun(run.id)) ? run.id : null;
      await this.comment(
        full,
        number,
        targetRepairClosedComment({
          targetBranch: repo.targetBranch,
          commit: fixed.commit,
          runId: cancelled,
          brokenAgain: brokenSince !== null,
          dashboardUrl: this.dashboardUrl(),
        }),
        { repoId: repo.id },
      );
      if (hasStatusLabel(issue.labels)) {
        await host.setLabels(full, number, withStatusLabel(issue.labels, null));
      }
      await host.close(full, number, 'not_planned');
      const data: TargetRepairClosedEventData = {
        repo: name,
        brokenAt: fixed.brokenAt,
        commit: fixed.commit,
        issue: { number, url: issue.url },
        ...(cancelled ? { runId: cancelled } : {}),
      };
      this.hostEvent(null, TARGET_REPAIR_CLOSED_EVENT, { ...data });
    }
  }

  /**
   * Whether the issue to fix a target branch whose latest Run is `run` (undefined for none) is no
   * longer needed (`targetRepairObsolete`), the time broken it was filed for having ended with
   * `fixed` and the branch broken since `brokenSince` now (null while ok).
   */
  private async repairObsolete(
    run: Run | undefined,
    fixed: TargetFixedEventData,
    brokenSince: string | null,
  ): Promise<boolean> {
    const state = run ? await this.deps.engine.targetRepairRunState(run, fixed.commit) : null;
    return targetRepairObsolete(fixed.brokenAt, brokenSince, state);
  }

  /**
   * The repo's issues to fix its target branch on this platform recorded as filed
   * (repo.target_repair_filed) and not as closed by the Master (repo.target_repair_closed), by
   * number, with the times broken each was filed for (more than one when one already open was
   * recorded for a later one) and its URL.
   */
  private unclosedTargetRepairs(
    name: string,
    events: readonly EventRow[],
  ): Map<number, { brokenAts: Set<string>; url: string }> {
    const platform = this.platform.platform;
    const closed = new Set<number>();
    for (const e of events) {
      if (e.type !== TARGET_REPAIR_CLOSED_EVENT || eventPlatform(e) !== platform) continue;
      const data = targetRepairClosedData(e.data);
      if (data?.repo === name && data.issue) closed.add(data.issue.number);
    }
    const open = new Map<number, { brokenAts: Set<string>; url: string }>();
    for (const filed of targetRepairsFiled(events, name)) {
      if (filed.source !== platform || !filed.issue || closed.has(filed.issue.number)) continue;
      const known = open.get(filed.issue.number);
      if (known) known.brokenAts.add(filed.brokenAt);
      else
        open.set(filed.issue.number, {
          brokenAts: new Set([filed.brokenAt]),
          url: filed.issue.url,
        });
    }
    return open;
  }

  /**
   * Whether the issue to fix the target branch of the repo named `name`, `issue` as the platform
   * has it, is no longer needed by the time broken it is for: neither the time its marker names
   * nor any it was recorded as filed for is the one the branch is broken since now. Whether its
   * Run fixed it is not asked: for a failed Run's redo, which is left to `closeTargetRepairs`.
   */
  private targetRepairOver(name: string, issue: Pick<HostIssue, 'number' | 'body'>): boolean {
    const events = this.targetRepairEvents();
    const brokenSince = targetBrokenStart(events, name);
    if (brokenSince === null) return true;
    if (parseTargetRepair(issue.body)?.brokenAt === brokenSince) return false;
    const filed = this.unclosedTargetRepairs(name, events).get(issue.number);
    return !filed?.brokenAts.has(brokenSince);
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
    if (this.merges.has(repo.id)) return false;
    await this.target.push(repo, this.targetTransport(repo, cfg));
    return true;
  }

  /**
   * How the repo's target branch reaches its project on the platform: the client's fetch and
   * push, and `trackOrigin`. The project is resolved (`issuesRepo`) on the first call that needs
   * it, as before the fetch or the push.
   */
  private targetTransport(repo: Repo, cfg: HostRepoConfig): TargetTransport {
    let resolved: string | undefined;
    const project = async () => {
      resolved ??= await this.issuesRepo(repo, cfg);
      return resolved;
    };
    return {
      fetch: async (path, branch) => {
        const full = await project();
        return this.host().fetch(path, full, branch);
      },
      push: async (path, branch) => {
        const full = await project();
        await this.host().push(path, full, branch);
      },
      track: async (head) => {
        // Called after every fetch that found the branch and every push: the platform has it.
        this.platformHeads.set(repo.id, head);
        await this.trackOrigin(repo, await project(), head);
      },
    };
  }

  /**
   * Read the CI of the repo's target branch on the platform: the checks of the commit the branch
   * points at there, as this round's fetch or push found it (`platformHeads`), summed up
   * (`targetCiState`) and recorded as `repo.target_ci` when that changed since the one recorded
   * last (`targetCiChanged`), the failed checks' names, links and conclusions `publishable`
   * first. Then what the latest `repo.target_ci` says of the branch's health
   * (`targetCiHealthChange`) is recorded through the engine (`followTargetHealth`): with the
   * repo's `watch_ci`, the CI failing records the branch broken (phase ci), with the end of the
   * failed checks' logs (`ciLogTails`), read only then, and the repo's queued Runs wait; broken
   * in phase ci, the CI passing on a newer commit records it fixed, whether or
   * not `watch_ci` is still on, and they go on. Only for the repos whose CI the Master follows on
   * this platform (`targetCiPlatform`), with the work switch off too: it starts nothing, and what
   * the CI says holds all the same. Nothing is read when nothing was fetched or pushed this round:
   * a Run merges, the fetch failed, or the platform has no such branch. A read that fails (no
   * access, the network, gh or glab) is only warned of, each message once per streak
   * (`ciWarned`): it records no github.error and fails nothing, the other repos and the Runs go
   * on.
   */
  private async followTargetCi(name: string): Promise<void> {
    if (targetCiPlatform(this.cfg.master, name) !== this.platform.platform) return;
    if (this.cfg.errors[this.platform.configKey(name)]) return;
    const cfg = this.platform.repoConfig(name);
    const repo = this.deps.store.findRepo(name);
    if (!cfg || !repo) return;
    const commit = this.platformHeads.get(repo.id);
    if (!commit) return;
    let full: string;
    let checks: HostCheck[];
    try {
      full = await this.issuesRepo(repo, cfg);
      checks = await this.host().commitChecks(full, commit);
    } catch (err) {
      this.warnCi(name, err);
      return;
    }
    this.ciWarned.delete(name);
    const about = { repoId: repo.id };
    const failed = checks.filter((c) => c.failed);
    const ci = {
      commit,
      state: targetCiState(checks),
      failed: failed.map((c) => ({
        name: this.publishable(c.name, about),
        url: c.url === null ? null : this.publishable(c.url, about),
        conclusion: this.publishable(c.conclusion ?? '', about),
      })),
    };
    const store = this.deps.store;
    // What the latest repo.target_ci, the one just recorded or the same as it, says of the
    // branch's health. Its names and links are publishable already; the output made of them and
    // of the logs is masked (again) with what the repo has now, then cut.
    const health = (logs?: ReadonlyMap<string, string>) =>
      targetCiHealthChange(
        name,
        { platform: this.platform.platform, watchCi: cfg.watch_ci },
        TARGET_HEALTH_EVENTS.flatMap((type) => store.listEventsOfType(type, '')),
        targetCiOf(store.latestGlobalEventsByRepo(TARGET_CI_EVENT), name),
        (text) => this.publishable(text, about),
        logs,
      );
    let change = store.tx(() => {
      const last = targetCiOf(store.latestGlobalEventsByRepo(TARGET_CI_EVENT), name);
      if (targetCiChanged(last, ci)) this.hostEvent(null, TARGET_CI_EVENT, { repo: name, ...ci });
      return health();
    });
    if (change.change === 'broken') {
      // About to be recorded broken: only now are the failed checks' logs worth reading, for the
      // requirement to fix it. The health is read again with them, as it may have changed since.
      const logs = await this.ciLogTails(name, full, failed, about);
      change = store.tx(() => health(logs));
    }
    await this.followTargetHealth(name, change);
  }

  /**
   * The end of the logs of the failed checks of the target branch's commit (`checkLogTail`), by
   * their names as `repo.target_ci` records them (`publishable`), for `repo.target_broken` of phase
   * ci (`targetCiHealthChange`): the first check of each name whose log the client can read,
   * until TARGET_CI_LOGS_MAX of them have one. A check of which the client can read no log costs
   * no call. A log that cannot be read (no access, expired, the network) is only warned of, and the
   * requirement to fix the branch says to look behind the check's link.
   */
  private async ciLogTails(
    name: string,
    full: string,
    failed: readonly HostCheck[],
    about: TextAbout,
  ): Promise<Map<string, string>> {
    const logs = new Map<string, string>();
    for (const check of failed) {
      if (logs.size >= TARGET_CI_LOGS_MAX || this.stopping) break;
      const key = this.publishable(check.name, about);
      if (logs.has(key)) continue;
      try {
        const tail = await this.host().checkLogTail(full, check);
        if (tail !== null) logs.set(key, tail);
      } catch (err) {
        const host = this.platform.name;
        const message = errorMessage(err);
        console.warn(
          t({
            zh: `没能读到 ${name} 的目标分支在 ${host} 上失败的 CI 检查 ${check.name} 的日志，修复需求里只写它的链接：${message}`,
            en: `Could not read the log of the failed CI check ${check.name} of ${name}'s target branch on ${host}; the requirement to fix it gives only its link: ${message}`,
          }),
        );
      }
    }
    return logs;
  }

  /**
   * Record what the CI of the repo's target branch says of the branch's health (`change`, from
   * `targetCiHealthChange`) through the engine, which reads the health again as it records it:
   * broken, `repo.target_broken` (phase ci) and the repo's queued Runs wait for the fix; fixed,
   * `repo.target_fixed`, the fixing Runs no longer needed cancelled and the waiting Runs going on.
   * A failure there (the store) is only warned of: like a failed read of the CI, it fails nothing
   * and the next round reads the CI again.
   */
  private async followTargetHealth(name: string, change: TargetCiHealthChange): Promise<void> {
    if (change.change === 'none') return;
    try {
      if (change.change === 'broken') this.deps.engine.recordTargetBrokenFromCi(name, change.data);
      else await this.deps.engine.recordTargetFixedFromCi(name, change.commit, change.broken);
    } catch (err) {
      const host = this.platform.name;
      const message = errorMessage(err);
      console.warn(
        change.change === 'broken'
          ? t({
              zh: `${name} 的目标分支在 ${host} 上的 CI 失败了，没能记为目标分支坏了，下一轮再试：${message}`,
              en: `The CI of ${name}'s target branch failed on ${host}, but the branch could not be recorded as broken; the next round tries again: ${message}`,
            })
          : t({
              zh: `${name} 的目标分支在 ${host} 上的 CI 在新提交上通过了，没能记为目标分支修好了，下一轮再试：${message}`,
              en: `The CI of ${name}'s target branch passed on a newer commit on ${host}, but the branch could not be recorded as fixed; the next round tries again: ${message}`,
            }),
      );
    }
  }

  /** Warn of a failed read of the CI of a repo's target branch, once per streak and message. */
  private warnCi(name: string, err: unknown): void {
    const message = errorMessage(err);
    if (this.ciWarned.get(name) === message) return;
    this.ciWarned.set(name, message);
    const host = this.platform.name;
    console.warn(
      t({
        zh: `没能读到 ${name} 的目标分支在 ${host} 上的 CI：${message}`,
        en: `Could not read the CI of ${name}'s target branch on ${host}: ${message}`,
      }),
    );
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
      if (this.platform.isRemoteOf(url, full)) {
        await runGit(repo.path, ['update-ref', `refs/remotes/origin/${repo.targetBranch}`, head]);
      }
    } catch {
      // no origin: nothing to keep in step
    }
  }

  /**
   * Bring commits others pushed to the target branch on GitHub into the local one
   * (`TargetSync.sync`), so that later Runs build on them and the pushes keep fast-forwarding.
   * Only for repos that push (without `push` the code need not be on GitHub at all), and only
   * while no Run of the repo merges. When the two have diverged, GitHub's commits are merged in
   * by the Master when they merge without conflicts and the repo's checks pass on the result
   * (`RemoteMerges.diverged`); the push later in the round takes the merge to GitHub. Otherwise
   * a Run's agent merges them, or a human does when no Run can, and nothing is pushed until then
   * (pushTarget).
   * A fetch that fails is thrown, to be reported like every GitHub error.
   * Returns GitHub's commit of the target branch as fetched: null when GitHub has no such branch,
   * undefined when nothing was fetched (no push, or a Run merges).
   */
  private async syncTarget(name: string): Promise<string | null | undefined> {
    const { repo, cfg } = this.repoSetup(name);
    if (!cfg.push) return undefined;
    return this.target.sync(repo, this.targetTransport(repo, cfg));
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
   * of issues on this bridge's platform: each other platform's bridge follows its own.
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
    // Merging, or waiting for the approval to merge: too late to start it over.
    if (FINISHED_RUN_STATUSES.includes(run.status) || runMerging(store, run)) return;
    try {
      await this.deps.engine.cancel(run.id);
    } catch (err) {
      // It finished meanwhile; it is caught up on the issue as usual.
      if (err instanceof InvalidStateError) return;
      throw err;
    }
    // Created before the old Run is marked caught up, so a crash in between leaves the issue
    // with an unfinished Run rather than none.
    const next = this.createIssueRun(
      repo,
      cfg,
      goal,
      {
        repo: prev.repo,
        number: prev.number,
        url: prev.url,
        auto: prev.auto,
        attempt: prev.attempt ?? 1,
        ...(prev.earlier ? { earlier: prev.earlier } : {}),
      },
      // Still the issue to fix the target branch, if it was.
      { fixesTarget: run.fixesTarget },
    );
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
    // Cancelled as no longer needed, the target branch fixed another way: closeTargetRepairs says
    // so on the issue and closes it, rather than a comment that the Run was terminated and the
    // ares1:failed label inviting a redo.
    if (cancelledAsNotNeeded(this.deps.store, run)) {
      this.deps.store.setIssueSynced(run.id, run.status);
      return;
    }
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
      // An issue to fix the target branch whose time broken is over, the branch fixed another
      // way: no longer needed, closeTargetRepairs closes it, and the redo is abandoned then.
      if (failed.fixesTarget && this.targetRepairOver(name, issue)) continue;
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
        {
          confirmGoal:
            untrusted && untrusted.confirmedAt === null ? untrustedGoalMessage(issue) : undefined,
          // A redo of the issue to fix the target branch fixes it too.
          fixesTarget: failed.fixesTarget,
        },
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
      requirementsDigest: (repo) => this.requirementsDigest(repo),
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
   * The issues of a repo of the platform's section, for the scout of a repo it is related to
   * (`ProposalSource.requirementsDigest`): the open ones and the latest closed with their
   * comments, by people the Master trusts (see issueDigest). No search for older issues closed as
   * not planned: the related repo's own scout keeps those in sight. Throws when the repo is not
   * in the platform's section of config.yaml, or its issues could not be read.
   */
  async requirementsDigest(repo: Repo): Promise<string> {
    const cfg = this.platform.repoConfig(repo.name);
    if (!cfg) throw this.notInSection(repo.name);
    const full = await this.issuesRepo(repo, cfg);
    const gh = this.host();
    const [open, closed] = await Promise.all([
      gh.listIssues(full, { state: 'open', limit: 100 }),
      gh.listIssues(full, { state: 'closed', limit: RELATED_RECENT_CLOSED, comments: true }),
    ]);
    return issueDigest(open, closed, await this.masterLogin(), []);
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
      host: this.platform.statusHost(),
      enabled: section !== undefined,
      account: section?.account ?? null,
      tokenEnv: this.platform.tokenEnv(),
      pollMinutes: this.platform.pollMinutes(),
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      repos,
    };
  }
}
