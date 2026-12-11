import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isOurProcess, killProcessGroup, prepareAgentEnv } from '../adapters/process.js';
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentResult,
  readOnlyClis,
} from '../adapters/types.js';
import type {
  AgentEventRecord,
  LiveAgentEvent,
  QueueWaits,
  RateLimitedWait,
  RunWorkspaceState,
} from '../api/types.js';
import {
  type AgentSelection,
  type AgentWaitKind,
  agentWaitEvent,
  attemptApiContact,
  type Backoff,
  backoffMs,
  type ChangeRequestTerms,
  type ConflictBlock,
  changeRequestTerms,
  chooseStageAgent,
  conflictBlocker,
  DISK_HEALTH_EVENTS,
  DISK_WAIT_EVENT,
  type DiskWaitEventData,
  deliversByPr,
  discussionReplyWait,
  diskWaitOf,
  ENOSPC_REASON,
  ENOSPC_REQUEUE_EVENT,
  type EnospcRequeueEventData,
  type EnospcStep,
  enospcRequeuesInARow,
  fullDiskNeedsLowDisk,
  hostTokenEnvNames,
  humanAskedToTry,
  knownQuotaWait,
  LEFTOVER_WORKSPACE_EVENTS,
  type LeftoverWorkspaceReason,
  type LowDisk,
  leftoverRelatedSnapshots,
  leftoverRunTmpDirs,
  leftoverWorkspaces,
  levelRank,
  lowDisks,
  MAX_ENOSPC_REQUEUES,
  outcomesInARow,
  outOfDiskSpace,
  plansStage,
  type QuotaWaiting,
  RATE_LIMIT_WAIT,
  type RateLimitWait,
  RELATED_SNAPSHOTS_EVENT,
  REPO_SOURCE_DEFAULTS,
  REPO_WORKFLOWS_DIR,
  type RelatedSnapshotRecord,
  type RelatedSnapshotSkipped,
  type RelatedSnapshotsEventData,
  type RunLimitWait,
  type RunTouches,
  rateLimitDelayMs,
  recordedLimitWait,
  relatedSnapshotsData,
  relatedSnapshotsDue,
  requirementSource,
  roomUnderMaxRuns,
  runPlatform,
  serviceContainerName,
  stageAgentIds,
  startOrder,
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_WAIT_EVENT,
  type TargetBrokenEventData,
  type TargetFixedEventData,
  type TargetHealth,
  type TargetRepairCancelledEventData,
  type TargetRepairRunState,
  type TargetWaitEventData,
  targetBranchHealth,
  targetBrokenStart,
  targetBrokenTail,
  targetBrokenToRecord,
  targetCiDetails,
  targetRepairObsolete,
  targetWaitLifted,
  UNREACHABLE_WAIT,
  waitsForDisk,
  waitsForMaxRuns,
  waitsForTargetFix,
} from '../config/flow.js';
import {
  findTemplate,
  type HomePaths,
  type LoadedConfig,
  loadRepoTemplates,
  relatedSnapshotsDir,
  repoTemplateKey,
  runTmpDir,
} from '../config/load.js';
import { type RepoFiles, readRepoEnv, readRepoFiles, readRepoSecrets } from '../config/repo-env.js';
import {
  type AgentConfig,
  agentEffort,
  conflictTarget,
  type EffectiveStage,
  effectiveBudget,
  effectiveMaxLoops,
  effectiveStage,
  failTarget,
  loopsExhausted,
  type RunOverrides,
  RunOverridesSchema,
  replyTimeoutHours,
  rollbackTarget,
  type ScoutConfig,
  type StageDef,
  stageVerifyCommands,
  type TemplateFile,
} from '../config/schema.js';
import {
  type PrReworkKind,
  pullRequestPushPending,
  reworkReason,
  reworksDone,
} from '../github/pr-rework.js';
import {
  MIN_SECRET_LENGTH,
  maskSecrets,
  maskSecretsDeep,
  redactForGitHub,
  secretMasker,
  secretStream,
} from '../github/redact.js';
import { join as joinList, t, zhAfter } from '../i18n.js';
import { enRemote, zhRemote } from '../notify/notice.js';
import { ConflictError, NotFoundError, type Store } from '../store/store.js';
import {
  type Artifact,
  type Attempt,
  type BlockInfo,
  type ContainerProblemKind,
  type DiscussionEntry,
  type EventRow,
  FINISHED_RUN_STATUSES,
  type HostPlatform,
  type RecheckPhase,
  type ReplyEntry,
  type ReplyTimeoutEntry,
  type Repo,
  type Run,
  type RunIssue,
  type RunPullRequest,
  type RunStatus,
  type StageRun,
  type Task,
} from '../store/types.js';
import { errorMessage, executionSlot, newId, nowIso } from '../util.js';
import {
  type CommandResult,
  commandOptions,
  DOCKER_FAILED,
  dockerBin,
  dockerCliEnv,
  environmentProblem,
  firstMissingCommand,
  formatCommandFailure,
  missingProgram,
  type RepoCommandEnv,
  removeContainersNamed,
  repoCommandEnv,
  runCommands,
} from '../verify/commands.js';
import {
  type BaselineRecheckResult,
  BaselineRechecks,
  BaselineRecheckUndecided,
} from '../verify/recheck.js';
import {
  type RunScript,
  removeRunScript,
  runScriptDir,
  runScriptUsed,
  usedRunScripts,
  writeRunScript,
} from '../verify/run-script.js';
import {
  formatServiceExited,
  formatServiceFailure,
  leftoverServiceGroupsWarning,
  type RunningService,
  type ServiceEnv,
  type ServiceExit,
  type ServiceFailure,
  type ServiceGroupRecord,
  serviceContainerLabels,
  serviceEnvironmentProblem,
  startService,
  sweepLeftoverServiceGroups,
} from '../verify/serve.js';
import {
  addExistingWorktree,
  addWorktree,
  branchExists,
  commitAll,
  commitsBetween,
  committedPathConflict,
  committedYamlFiles,
  conflictedFiles,
  currentBranch,
  diffStat,
  fastForwardBranch,
  filesWithConflictMarkers,
  hasChanges,
  isAncestor,
  isMerging,
  listBranches,
  mergeBase,
  mergeOrAbort,
  pathDiffers,
  removeUntrackedRepoFiles,
  removeWorktree,
  resetHard,
  restoreTo,
  revParse,
  startMerge,
  targetCheckoutDirty,
  unstageRepoFiles,
  writeRepoFiles,
} from '../workspace/git.js';
import {
  removeSnapshotDir,
  type SyncedSnapshot,
  syncRelatedSnapshots,
  type WantedSnapshot,
} from '../workspace/related.js';
import {
  ACCEPTANCE_REPORT_JSON_SCHEMA,
  AcceptanceReportSchema,
  ASSESS_REPORT_JSON_SCHEMA,
  AssessReportSchema,
  extractStructured,
  formatAcceptanceFailures,
  formatAcceptanceReport,
  formatFeedback,
  formatPlan,
  formatReviewIssues,
  PLAN_REPORT_JSON_SCHEMA,
  PlanReportSchema,
  parseReport,
  REVIEW_REPORT_JSON_SCHEMA,
  ReviewReportSchema,
  resultProblem,
  schemaEnumValues,
  TASK_REPORT_JSON_SCHEMA,
  TaskReportSchema,
} from './contracts.js';
import {
  assessedDifficulty,
  assessedSize,
  assessedTouches,
  assessmentProblem,
  formatAssessment,
  takeAssessment,
  waitText,
} from './discussion.js';
import { AgentOutages } from './outages.js';
import { planSteps } from './plan.js';
import {
  acceptancePrompt,
  assessmentArtifact,
  assessPrompt,
  type MergeInProgress,
  mergeSubject,
  type PlannedStep,
  type PreviousAcceptance,
  type PreviousPlan,
  type PreviousReview,
  type PromptContext,
  planPrompt,
  type RelatedSnapshot,
  type RepoEnvironment,
  reviewPrompt,
  reworkPrompt,
  taskPrompt,
} from './prompts.js';
import { AgentQuotas } from './quota.js';
import { conflictWaitSpans, diskWaitSpans, targetWaitSpans } from './times.js';

export interface EngineDeps {
  store: Store;
  paths: HomePaths;
  config: () => LoadedConfig;
  adapters: ReadonlyMap<string, AgentAdapter>;
  /** The current time in epoch milliseconds (tests move it on); default Date.now. */
  now?: () => number;
  /** How long to wait before retrying an agent that errored; default `AGENT_RETRY_BACKOFF`. */
  agentRetryBackoff?: Backoff;
  /** How long a Run waits for its rate-limited agent's quota; default `RATE_LIMIT_WAIT`. */
  rateLimitWait?: RateLimitWait;
  /**
   * How long a Run waits for its agent's API after the agent could not reach it; default
   * `UNREACHABLE_WAIT`.
   */
  unreachableWait?: Backoff;
  /**
   * How long an agent's outage (it could not reach its API) lasts before `agent.unreachable` tells
   * a human; default `AGENT_UNREACHABLE_NOTIFY_AFTER_MS`.
   */
  agentUnreachableNotifyAfterMs?: number;
  /**
   * How long an agent stays out of quota with Runs or scouts waiting for it before
   * `agent.quota_exhausted` tells a human; default `AGENT_QUOTA_NOTIFY_AFTER_MS`.
   */
  agentQuotaNotifyAfterMs?: number;
  /**
   * How often a Run blocked on uncommitted changes on its target branch looks again whether they
   * are gone; default `DIRTY_TARGET_CHECK_MS`.
   */
  dirtyTargetCheckMs?: number;
  /**
   * How often, while a repo's target branch is broken by itself, the engine looks whether it has
   * moved on, to run the command that broke it again on its new head; default
   * `TARGET_HEALTH_CHECK_MS`.
   */
  targetHealthCheckMs?: number;
  /**
   * Whether a Run's setup or verify command that failed for its code runs again on the Run's base
   * commit, to tell whether the target branch is broken by itself (`recheckBaseline`); default
   * true. Off, no Run finds the branch broken, and none waits for it to be fixed.
   */
  recheckBaseline?: boolean;
  /**
   * Whether the node the Master runs on is gone (deleted by a version manager); checked before
   * setup and verify commands run. Default: never.
   */
  nodeMissing?: () => boolean;
  /**
   * Looks at the disks now (DiskWatch's `check`), recording one found low (`master.disk_low`) or
   * fine again; never rejects. Asked when a step of a Run failed for a full disk
   * (`outOfDiskSpace`), so that the Run going back to the queue waits for room when a disk is low
   * (`requeueOnFullDisk`). Default: no look, as if no disk were low.
   */
  checkDisks?: () => Promise<void>;
}

/**
 * Waits before retrying an agent that errored: an error is often passing (a network hiccup, an
 * overloaded service), and retrying at once tends to hit it again.
 */
export const AGENT_RETRY_BACKOFF: Backoff = { firstMs: 30_000, maxMs: 600_000 };

/**
 * The agent to switch a task to after its agent kept erroring or could not run at all
 * (`on_agent_error: switch_agent`): one the task has not tried yet that can run the stage, those
 * of the current agent's tier or higher first (any tier when the current agent is gone from
 * agents.yaml), then the cheaper first; agents.yaml's order decides the rest. Those `limited`
 * says are out of quota are passed over, unless all of them are: then the choice goes as if none
 * were. Undefined when there is none. `agents` holds only enabled agents.
 */
export function switchCandidate(
  agents: Iterable<AgentConfig>,
  current: AgentConfig | undefined,
  tried: ReadonlySet<string>,
  usable: (agent: AgentConfig) => boolean,
  limited: (agent: AgentConfig) => boolean = () => false,
): AgentConfig | undefined {
  const floor = current ? levelRank(current.tier) : 0;
  const lower = (a: AgentConfig) => (levelRank(a.tier) >= floor ? 0 : 1);
  const candidates = [...agents].filter((a) => !tried.has(a.id) && usable(a));
  // Array.prototype.sort is stable: equal ranks keep the file order.
  candidates.sort((a, b) => lower(a) - lower(b) || levelRank(a.cost) - levelRank(b.cost));
  return candidates.find((a) => !limited(a)) ?? candidates[0];
}

/**
 * The longest single wait of a timer for a time ahead (a reply timeout, the end of a wait for a
 * quota): a time days away is checked again on the way, so a sleeping machine or a changed clock
 * is caught up with soon after.
 */
const MAX_TIMER_MS = 3_600_000;

/**
 * How often Runs blocked on uncommitted changes on their target branch (`target_dirty`) look
 * again whether a human has committed or discarded them, to go on merging by themselves.
 */
export const DIRTY_TARGET_CHECK_MS = 60_000;

/**
 * How often, while a repo's target branch is broken by itself (`targetBranchHealth`), the engine
 * looks whether the branch has moved on (a merge, a pull, a pull request merged on the platform)
 * and runs the command that broke it again on its new head (`checkTargetHealth`).
 */
export const TARGET_HEALTH_CHECK_MS = 60_000;

/**
 * How often Runs blocked on the environment (`environment`: a command could not find its
 * program) look again whether the program is there, to go on by themselves.
 */
export const ENVIRONMENT_CHECK_MS = 60_000;

/** Where an attempt's normalized events are kept (one JSON record per line), next to its raw log. */
export function attemptEventsPath(logPath: string): string {
  return logPath.replace(/(\.jsonl)?$/, '.events.jsonl');
}

/** Read back the normalized events of an attempt; unreadable lines are skipped. */
export function readAttemptEvents(logPath: string): AgentEventRecord[] {
  const file = attemptEventsPath(logPath);
  if (!existsSync(file)) return [];
  const records: AgentEventRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as AgentEventRecord);
    } catch {
      // a partially written last line
    }
  }
  return records;
}

export interface CreateRunInput {
  /** Repo id or name. */
  repo: string;
  template: string;
  goal: string;
  overrides?: unknown;
  /** The GitHub issue the Run is created from. */
  issue?: RunIssue;
  /**
   * The goal comes from someone the Master does not trust: the Run is created blocked
   * (`untrusted_issue`) with this message, and starts once a human confirms it with a retry.
   */
  confirmGoal?: string;
  /**
   * Only for the Master itself: a commit of the target branch on GitHub the Run merges in. Its
   * first agent task starts the merge in the worktree and leaves conflicts to the agent.
   */
  mergeRemote?: string;
  /**
   * Only for the Master itself: the Run fixes its repo's target branch, broken by itself
   * (`Run.fixesTarget`), created from the requirement the Master opened for the breakage.
   */
  fixesTarget?: boolean;
}

/**
 * Where a human decided what a Run waited for, recorded in the data of the one event that says
 * so (`approval.approved` / `approval.rejected`, `run.retry`, the `run.resumed` of a resume, and
 * the `run.status` of a cancellation): on the dashboard (its HTTP API), or by a command on the
 * Run's issue, with the login of who wrote it (null for a deleted account).
 */
export type DecisionOrigin = { source: 'dashboard' } | { source: 'issue'; author: string | null };

export interface RetryInput {
  /** Switch the task to another agent. */
  agentId?: string;
  /** Extra instructions for the agent. */
  note?: string;
  /**
   * New budget of the Run in USD, above what it has spent; required when it is blocked by its
   * budget. Written to `overrides.budget_usd`.
   */
  budgetUsd?: number;
}

/** An executing Run. */
interface Active {
  runId: string;
  /** Its repo's execution slot (`slotOf`) when it started. */
  slot: string;
  controller: AbortController;
  done: Promise<void>;
}

/** A registered repo's name and whether its target branch is broken by itself now. */
interface RepoTargetHealth {
  name: string;
  health: TargetHealth;
}

/**
 * What the recheck of a Run's failed command on its base commit (`recheckBaseline`) concluded:
 * broken, the target branch fails it by itself, so the Run waits for the fix rather than fail;
 * passed, it passed there, so the failure is the Run's own; undecided, the recheck could not tell,
 * and the Run goes on as if there had been none.
 */
type BaselineVerdict = 'broken' | 'passed' | 'undecided';

/**
 * A merge in the worktree that a task's agent resolves (`conflictMerge`): of the target branch, or
 * of the commit from the code host or git remote the Run merges.
 */
interface ConflictMerge extends MergeInProgress {
  /** Started for this attempt: no earlier session saw the worktree as it is now. */
  started: boolean;
}

/** The merge a task of a round has to resolve (`mergeToResolve`). */
interface MergeToResolve {
  source: MergeInProgress['source'];
  /** The commit to merge in; MERGE_HEAD when `merging`. */
  targetHead: string;
  /** Already in progress in the worktree. */
  merging: boolean;
}

/** The commit from GitHub a Run merges (`mergeRemote`) is not in the repo. */
class MergeCommitMissing extends Error {}

/**
 * The commit from GitHub a Run merges, found in the target branch without the Run
 * (`mergedRemoteElsewhere`).
 */
interface MergedRemote {
  /** The commit, in full. */
  remote: string;
  /** The target branch's commit, which has it. */
  targetHead: string;
}

/** Why a Run's worktree no longer matches the records (`workspaceProblem`). */
interface WorkspaceProblem {
  /** Deleted; on another branch or a detached HEAD; or without the last accepted commit. */
  reason: 'missing' | 'wrong_branch' | 'diverged';
  message: string;
}

/**
 * What a stage that must not change the work (a review, an acceptance, commands) left in the
 * worktree and the Master dropped (`discardStageWork`), as the stage's event records it.
 */
type DiscardedWork = {
  /** The commit the stage started on, which the worktree is back on. */
  fromHead: string;
  /**
   * Where the Run's branch was when the stage ended: fromHead when it had not moved, null when it
   * was deleted.
   */
  toHead: string | null;
  /** Commits the branch had got past fromHead, newest first (`git rev-list fromHead..toHead`). */
  discardedCommits: string[];
  /** Whether uncommitted changes were dropped. */
  uncommitted: boolean;
  /**
   * What was checked out instead of the Run's branch: another branch, or null for a detached
   * HEAD. Absent when the Run's branch was checked out.
   */
  checkedOut?: string | null;
};

/**
 * Stages whose agent only checks the work, with its own permission: whatever it leaves in the
 * worktree, commits included, is dropped after it (`discardCheckerWork`), also when it is stopped
 * halfway (`discardInFlight`). Their events are named after the kind (`review.changes_discarded`,
 * `acceptance.changes_discarded`, and likewise `*.discard_deferred`).
 */
type CheckerKind = 'review' | 'acceptance';

function isCheckerKind(kind: StageDef['kind'] | undefined): kind is CheckerKind {
  return kind === 'review' || kind === 'acceptance';
}

/**
 * An artifact's content as a prompt shows it. An acceptance is saved as its report in JSON, to be
 * read back as data; agents get it as `formatAcceptanceReport` writes it, or as saved when it no
 * longer parses.
 */
function artifactText(artifact: Artifact): string {
  const content = readFileSync(artifact.path, 'utf8');
  if (artifact.kind !== 'acceptance') return content;
  try {
    const report = AcceptanceReportSchema.safeParse(JSON.parse(content));
    return report.success ? formatAcceptanceReport(report.data) : content;
  } catch {
    return content;
  }
}

/** Thrown inside a drive loop when the Run is being paused / cancelled / shut down. */
class Aborted extends Error {}

export class InvalidStateError extends Error {}

/**
 * A request that is wrong whatever the state, e.g. a text it needs left blank: the HTTP API
 * answers it with 400, where an InvalidStateError (the request is fine, the state refuses it) gets
 * 409.
 */
export class InvalidInputError extends Error {}

/**
 * Why a kept worktree and branch were removed, as their `workspace.removed` event records it: by
 * a human, or automatically (`LeftoverWorkspaceReason`).
 */
type KeptWorkspaceRemoval = { manual: true } | LeftoverWorkspaceReason;

/**
 * How a stage's work went around its service (`withStageService`): it ran (with the service, or
 * without one), the service did not become ready and the work did not run, or the stage was
 * stopped before the work could start.
 */
type Served<T> =
  | { kind: 'ran'; value: T }
  | { kind: 'not_ready'; command: string; failure: ServiceFailure }
  | { kind: 'aborted' };

/** How the engine runs an agent (`Engine.execute`). */
interface ExecuteOptions {
  prompt: string;
  resume?: string;
  outputSchema: object;
  timeoutMs: number;
  /** Only read and search the worktree (the adapter must support it). */
  readOnly?: boolean;
  /**
   * Whether the agent gets the variables the Run's repo has now (`agentEnv`), and `ares1-run`
   * when the repo registered an image: those that work on its code or check it do (agent, review
   * and acceptance stages); those that only read it do not (an assessment, a plan).
   */
  repoEnv?: boolean;
  /**
   * More environment for the agent (an acceptance's service: `PORT`, `ARES1_SERVICE_URL`), over
   * the agents' own (`agentEnv`), which still carries no GitHub or GitLab credentials.
   */
  env?: ServiceEnv;
  /**
   * The name of the container an acceptance's service runs in, when it does: the containers the
   * agent's `ares1-run` starts join its network (`RunScriptOptions.network`), so that
   * `ARES1_SERVICE_URL` reaches the service from them too.
   */
  serviceContainer?: string;
  /**
   * Directories outside the worktree the agent reads, absolute: the snapshots of the repo's
   * related repos this round (`prepareRelatedSnapshots`), handed to its CLI as it takes them
   * (`StartInput.addDirs`), read-only agents' too. Left out or empty: none, as before.
   */
  addDirs?: readonly string[];
  signal: AbortSignal;
}

/**
 * What a Run blocked on the environment lacked, as its block records it (`BlockInfo`): the
 * program, or for commands meant for a container, what kept them from running there and the
 * image.
 */
type EnvironmentBlock = Required<Pick<BlockInfo, 'missing'>> &
  Pick<BlockInfo, 'container' | 'image'>;

/**
 * What a failed command lacked, when it failed for the environment rather than for the code
 * (`environmentProblem`, which goes by what was found as it ran for a command meant for a
 * container); null when it did not, or nothing failed.
 */
function environmentBlock(
  failed: CommandResult | undefined,
  env: NodeJS.ProcessEnv,
): EnvironmentBlock | null {
  if (!failed) return null;
  const missing = environmentProblem(failed, env);
  if (!missing) return null;
  if (failed.environment && failed.image !== undefined) {
    return { missing, container: failed.environment.kind, image: failed.image };
  }
  return { missing };
}

/**
 * What `Engine.requeueOnFullDisk` did with a Run whose step failed for a full disk: sent it back
 * to the queue (or found it paused or cancelled meanwhile, which took it over), or not: the Run
 * having gone back for one `inARow` times in a row already (`MAX_ENOSPC_REQUEUES`), or, `inARow`
 * null, the failure not counting as one, no disk found low (`fullDiskNeedsLowDisk`).
 */
type FullDiskRequeue = { requeued: true } | { requeued: false; inARow: number | null };

/**
 * The end of the error of a Run that failed for a full disk once more than it may go back to the
 * queue for one (`MAX_ENOSPC_REQUEUES`): it failed as the step's failure would have without, after
 * going back `inARow` times in a row.
 */
function enospcLimitNote(inARow: number): string {
  return t({
    zh: `已连续 ${inARow} 次因磁盘写满回到队列，这次不再回队列。`,
    en:
      inARow === 1
        ? 'It already went back to the queue once for a full disk; this time it does not.'
        : `It went back to the queue for a full disk ${inARow} times in a row; this time it does not.`,
  });
}

/**
 * Whether a Master internal error (`Engine.internalError`) says a disk is full: Node's errno code
 * ENOSPC on the error or on its `cause` (a wrapper of a failed write), or its message in one of the
 * wordings of a full disk (`outOfDiskSpace`), which git's and other commands' errors give.
 */
function fullDiskError(err: unknown): boolean {
  const codeOf = (e: unknown) =>
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  if (codeOf(err) === 'ENOSPC') return true;
  if (err instanceof Error && codeOf(err.cause) === 'ENOSPC') return true;
  return outOfDiskSpace(errorMessage(err));
}

/**
 * How long a command stage waits, after a command joining its service's container's network
 * exited 125, to learn whether the service ended by itself (`serviceExitedUnder`): the service's
 * docker CLI may close its output a while after its `--rm` container is gone, which is what made
 * the command fail.
 */
const SERVICE_EXIT_WAIT_MS = 3000;

/**
 * A command stage's command results (`Engine.executeCommandStage`), and `serviceExited`: when the
 * last one failed because the stage's service in a container ended by itself while they ran
 * (`serviceExitedUnder`), how it ended and the end of its output then; null otherwise.
 */
interface StageCommands {
  results: CommandResult[];
  serviceExited: { exit: ServiceExit; outputTail: string } | null;
}

/**
 * A command stage's `results` as run against `service` (`Engine.withStageService`), told apart
 * from a failure of the image before the service is stopped. A command joining the network of a
 * service's container (`CommandContainer.network`) exits 125 also when the service ended by
 * itself meanwhile, a crash say, its container gone with it (`--rm`), which `runInContainer`
 * cannot tell from an image docker cannot run: its probe joins the same network and exits 125
 * too, so the result says `image`. When the last result is such a 125 and the
 * service has ended by itself, or does within `SERVICE_EXIT_WAIT_MS`, it is the code's failure:
 * the result loses its `environment`, and `serviceExited` says how the service ended. Without a
 * service in a container, with the service still running, or otherwise, the results as they are.
 */
async function serviceExitedUnder(
  service: RunningService | null,
  results: CommandResult[],
): Promise<StageCommands> {
  const last = results.at(-1);
  if (
    !service?.container ||
    !last ||
    last.passed ||
    last.environment?.kind !== 'image' ||
    last.exitCode !== DOCKER_FAILED
  ) {
    return { results, serviceExited: null };
  }
  const exit = await service.exited(SERVICE_EXIT_WAIT_MS);
  if (!exit) return { results, serviceExited: null };
  return {
    results: [...results.slice(0, -1), { ...last, environment: undefined }],
    serviceExited: { exit, outputTail: service.outputTail() },
  };
}

/**
 * What a stage's service that did not become ready lacked, when it failed for the environment
 * rather than for the code (`serviceEnvironmentProblem`): in a container of the repo's image, the
 * docker executable, the image, or the program its start command runs first, as found when it
 * started; on this machine, that program in `env`'s PATH. null otherwise.
 */
function serviceEnvironmentBlock(
  failure: ServiceFailure,
  command: string,
  env: NodeJS.ProcessEnv,
): EnvironmentBlock | null {
  const missing = serviceEnvironmentProblem(failure, command, env);
  if (!missing) return null;
  if (failure.environment && failure.image !== undefined) {
    return { missing, container: failure.environment.kind, image: failure.image };
  }
  return { missing };
}

/**
 * Why a Run is blocked on a program missing from this machine's environment
 * (`Engine.blockOnEnvironment`): `command` (`which`, as the message names it) could not find
 * `missing`; `incomplete`, the agent reported its task incomplete and `command` was not run.
 */
function environmentMessage(
  missing: string,
  command: string,
  which: string,
  incomplete: boolean,
): string {
  const goOn = t({
    zh: `装好 ${missing}，或者让 Master 的 PATH 里能找到它（比如换 Node 版本后重启 Master）之后，Run 会自己接着做：Master 大约每分钟查一次，重启后也会接着做；也可以在看板上重试。`,
    en: `Once ${missing} is installed or the Master's PATH finds it (restart the Master after switching Node versions, say), the Run goes on by itself: the Master looks about every minute, and after a restart; you can also retry it on the dashboard.`,
  });
  if (incomplete) {
    return t({
      zh: `运行环境里找不到 \`${missing}\`：Agent 报告没有完成，而检查命令 \`${command}\` 要用到的 \`${missing}\` 在 PATH 里找不到，Agent 多半也是因此没做完。这是 Master 运行环境的问题，不是代码的问题：这次执行不算返工，也不消耗返工和重做次数；它的改动已撤销，接着做时这个 Task 从开始前的提交重新执行。${goOn}`,
      en: `\`${missing}\` is not found in the environment: the agent reported its task incomplete, and \`${missing}\`, which the verify command \`${command}\` needs, is not in PATH, which is most likely why. That is a problem of the Master's environment, not of the code, so this execution does not count as rework and no rework or redo is used up; its changes were undone, and the task starts over from the commit before it when the Run goes on. ${goOn}`,
    });
  }
  return t({
    zh: `运行环境里找不到 \`${missing}\`：${which}的退出码是 127（找不到命令）。这是 Master 运行环境的问题，不是代码的问题：不返工，也不消耗返工和重做次数。${goOn}`,
    en: `\`${missing}\` is not found in the environment: ${which} exited with 127 (command not found). That is a problem of the Master's environment, not of the code, so there is no rework and no rework or redo is used up. ${goOn}`,
  });
}

/**
 * Why a Run whose commands, or a stage's service, were to run in a container of its repo's image
 * is blocked (`Engine.blockOnEnvironment`), and what to do: what kept `command` (`which`, as the
 * message names it: a setup, verify or start command) from running there (`block.container`).
 * `incomplete`: the agent reported its task incomplete and `command` was not run, which only the
 * docker executable missing does (`firstMissingCommand`).
 */
function containerBlockMessage(
  block: EnvironmentBlock & { container: ContainerProblemKind },
  command: string,
  which: string,
  incomplete: boolean,
): string {
  const { missing } = block;
  const image = block.image ?? '';
  const notCode = incomplete
    ? t({
        zh: '这是运行环境的问题，不是代码的问题：这次执行不算返工，也不消耗返工和重做次数；它的改动已撤销，接着做时这个 Task 从开始前的提交重新执行。',
        en: 'That is a problem of the environment, not of the code, so this execution does not count as rework and no rework or redo is used up; its changes were undone, and the task starts over from the commit before it when the Run goes on.',
      })
    : t({
        zh: '这是运行环境的问题，不是代码的问题：不返工，也不消耗返工和重做次数。',
        en: 'That is a problem of the environment, not of the code, so there is no rework and no rework or redo is used up.',
      });
  // Only a human tells when an image or what it holds is fixed: nothing on this machine shows it.
  const retry = t({
    zh: '处理好之后在看板上重试，或者重启 Master，Run 就会接着做；仓库登记的镜像改了也会接着做。',
    en: "Once that is fixed, retry the Run on the dashboard or restart the Master and it goes on; it also goes on once the repo's registered image changes.",
  });
  switch (block.container) {
    case 'docker': {
      const docker = missing === 'docker' ? 'docker' : `docker（${missing}）`;
      const dockerEn = missing === 'docker' ? 'docker' : `docker (${missing})`;
      const goOn = t({
        zh: '装好 docker，或者在 config.yaml 的 bins.docker 写明它的路径之后，Run 会自己接着做：Master 大约每分钟查一次，重启后也会接着做；也可以在看板上重试。',
        en: 'Once docker is installed, or its path set as bins.docker in config.yaml, the Run goes on by itself: the Master looks about every minute, and after a restart; you can also retry it on the dashboard.',
      });
      if (incomplete) {
        return t({
          zh: `本机找不到 ${docker}：Agent 报告没有完成，而这个仓库登记了镜像 ${image}，检查命令 \`${command}\` 要在它的容器里执行，没有 docker 就没法运行，Agent 多半也是因此没做完。${notCode}${goOn}`,
          en: `${dockerEn} is not found on this machine: the agent reported its task incomplete, and the verify command \`${command}\` runs in a container of the image ${image} this repo registered, which takes docker, so that is most likely why. ${notCode} ${goOn}`,
        });
      }
      return t({
        zh: `本机找不到 ${docker}：这个仓库登记了镜像 ${image}，${which}要在它的容器里执行，没有 docker 就没法运行。${notCode}${goOn}`,
        en: `${dockerEn} is not found on this machine: this repo registered the image ${image}, and ${which} runs in a container of it, which takes docker. ${notCode} ${goOn}`,
      });
    }
    case 'image':
      return t({
        zh: `docker 没能用镜像 ${image} 运行容器（退出码 125），${which}没有运行：检查镜像名对不对、网络和镜像仓库的登录，以及 docker 服务有没有在运行。${notCode}${retry}`,
        en: `docker could not run a container of the image ${image} (exit code 125), so ${which} did not run: check the image's name, the network and the login to its registry, and whether the docker service is running. ${notCode} ${retry}`,
      });
    case 'program':
      return t({
        zh: `镜像 ${image} 里找不到 \`${missing}\`：${which}在容器里的退出码是 127（找不到命令）。换一个带有 \`${missing}\` 的镜像，或者在镜像里装上它。${notCode}${retry}`,
        en: `\`${missing}\` is not found in the image ${image}: ${which} exited with 127 (command not found) in its container. Use an image that has it, or install it in the image. ${notCode} ${retry}`,
      });
  }
}

const IN_FLIGHT_TASK = new Set<Task['status']>(['running', 'verifying']);

/** No Run: a Run that has outlasted none (`outlasted`). */
const NO_RUNS: ReadonlySet<string> = new Set();

/**
 * The stage whose passing puts the Run's work in the target branch: its template's merge stage
 * (the last one, should it have several). undefined for a template without one.
 */
function mergeStageId(run: Pick<Run, 'template'>): string | undefined {
  return run.template.stages.findLast((s) => s.kind === 'merge')?.id;
}

/**
 * The workflow engine: a deterministic state machine that executes up to `concurrency.per_repo`
 * Runs at a time per repo, each in the Run's own worktree, one task and one commit at a time.
 * Runs of different repos execute side by side, up to `concurrency.max_runs` in all when that is
 * set. Side by side in one repo, two Runs whose assessments expect them to change the same place
 * (`touches`) do not work at once (`conflictWith`): the later one waits in the queue after its
 * assessment, progress kept, until the other has merged or ended, so that they do not conflict at
 * the merge; a Run it waited for that far does not hold it back again (`outlasted`). A repo's
 * Runs share its git repository (the
 * target branch, worktrees, branches), so what they do there besides their own worktree goes one
 * Run at a time, under the repo's merge lock (`withMergeLock`): merging, creating and removing
 * worktrees.
 */
export class Engine {
  /** Live agent output for the dashboard; not persisted (raw logs are on disk). */
  readonly live = new EventEmitter<{ agent: [LiveAgentEvent] }>();
  /**
   * The executing Runs by Run id, in the order they started; each records its execution slot
   * (`slotOf`), of which `kick` lets `concurrency.per_repo` Runs execute at a time, and
   * `concurrency.max_runs` of all slots together.
   */
  private readonly active = new Map<string, Active>();
  /**
   * The merge lock of each execution slot (`withMergeLock`): the end of the chain of the Runs
   * holding it or waiting for it, removed once the last one released it.
   */
  private readonly mergeLocks = new Map<string, Promise<void>>();
  private stopping = false;
  private holding = false;
  /** Workspace cleanups in progress, by Run id; a second request joins the first. */
  private readonly cleanups = new Map<string, Promise<Run>>();
  /** The `sweepLeftoverWorkspaces` in progress; a second call joins it, `stop` waits for it. */
  private sweeping: Promise<void> | undefined;
  /** The `sweepLeftoverServiceGroups` in progress; a second call joins it, `stop` waits for it. */
  private sweepingGroups: Promise<ServiceGroupRecord[]> | undefined;
  /** The `sweepLeftoverRunTmpDirs` in progress; a second call joins it, `stop` waits for it. */
  private sweepingTmpDirs: Promise<void> | undefined;
  /**
   * The `sweepLeftoverRelatedSnapshots` in progress; a second call joins it, `stop` waits for it.
   */
  private sweepingSnapshots: Promise<void> | undefined;
  /** The removals of ended Runs' related repo snapshots in progress; `stop` waits for them. */
  private readonly snapshotRemovals = new Set<Promise<void>>();
  /** Wakes `checkReplyTimeouts` at the next discussion's deadline. */
  private replyTimer: ReturnType<typeof setTimeout> | undefined;
  /** Wakes `checkDirtyTargets` while Runs wait for their target branch's changes to clear. */
  private dirtyTimer: ReturnType<typeof setTimeout> | undefined;
  /** The `checkDirtyTargets` in progress (or the last one); the next waits for it. */
  private dirtyCheck: Promise<unknown> = Promise.resolve();
  /** Wakes `checkTargetHealth` while some repo's target branch is broken by itself. */
  private healthTimer: ReturnType<typeof setTimeout> | undefined;
  /** The `checkTargetHealth` in progress (or the last one); the next waits for it. */
  private healthCheck: Promise<unknown> = Promise.resolve();
  /**
   * What `checkTargetHealth` last rechecked of each broken repo, by repo id: the command that
   * broke it on the head its target branch had then (`baselineRecheckKey`), and whether that told
   * anything. A told one is not rechecked until the branch moves on or the repo breaks otherwise;
   * one that could not tell is rechecked at the next check, and warned of once.
   */
  private readonly healthChecked = new Map<string, { key: string; told: boolean }>();
  /** Wakes `checkEnvironment` while Runs wait for a program missing from the environment. */
  private envTimer: ReturnType<typeof setTimeout> | undefined;
  /** `checkEnvironment({ all: true })` could not run yet (the work switch was off). */
  private envAllPending = false;
  /**
   * Queued Runs whose agent was out of quota or rate-limited, or could not reach its API, by Run
   * id: `kick` passes them by until `until` (epoch ms). `start` reads them back from the Runs'
   * events (`recordedLimitWait`), so they hold across Master restarts.
   */
  private readonly limitWaits = new Map<string, RunLimitWait>();
  /** The latest `cancel` of each Run while one is under way: the next waits for it. */
  private readonly cancelling = new Map<string, Promise<Run>>();
  /** Wakes `kick` when the first wait in `limitWaits` ends. */
  private limitTimer: ReturnType<typeof setTimeout> | undefined;
  /** Wakes `checkQuotas` when `agent.quota_exhausted` is next due for an agent. */
  private quotaTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Queued Runs held back by a Run they overlap (`conflictWith`), by Run id: the Run each waits
   * for and the overlapping paths, as its latest `run.waiting_conflict` event recorded them, so
   * that the event is recorded once per Run waited for and not on every `kick`.
   */
  private readonly conflictWaits = new Map<string, ConflictBlock>();
  /**
   * The Runs each Run has outlasted, by Run id: those it waited for in the queue
   * (`conflictWaits`) until they got past their merge stage or ended. None of them holds it back
   * again (`conflictWith`). A Run that waits for another only has to wait until that one has
   * merged once: were the other to go back before its merge after that (a merge stage is the
   * last stage today, so it would take a template that goes back from after it), it could hold
   * the waiting Run back once more each time, and the waiting Run could wait for the same Run
   * without end while that one keeps going ahead of it. This holds for every Run that waited, not
   * only the one at the head of the queue. Kept while the Run may queue again (an agent out of
   * quota, a pause and resume, a Master restart, for which `start` reads it back from the events:
   * `restoreConflictWaits`), dropped once it ends.
   */
  private readonly outlasted = new Map<string, Set<string>>();
  /**
   * The Runs whose `ares1-run` the last Master left with its mark (`usedRunScripts`), read by
   * `start` before it removes them: containers of theirs may be left too. The next agent of each
   * that gets `ares1-run` looks for them once it ends whether it ran it or not, then the Run is
   * dropped from here (`removeAgentRunScript`).
   */
  private readonly leftRunContainers = new Set<string>();
  private readonly store: Store;
  private readonly now: () => number;
  private readonly backoff: Backoff;
  private readonly limitWait: RateLimitWait;
  private readonly unreachableWait: Backoff;
  /**
   * The agents' outages, told once they last and once they are over: the engine records its
   * attempts there, and so do the scouts (src/backlog/scouting.ts).
   */
  readonly outages: AgentOutages;
  /**
   * Whether an agent is out of quota or rate-limited across its Runs and scouts, and when its
   * quota is expected back: read from the store each time. A time out of quota that holds work up
   * is told once it lasts and once it is over: the engine checks it (`checkQuotas`) and records
   * its attempts that completed there, and so do the scouts (src/backlog/scouting.ts).
   */
  readonly quotas: AgentQuotas;
  /**
   * The Runs' failed setup and verify commands run again on their base commit, to tell whether
   * the target branch is broken by itself: each repo, commit, phase and command once. Stopped
   * with the engine; the repos rechecking keep their worktrees from the trials' sweep.
   */
  readonly rechecks: BaselineRechecks;
  /**
   * The rechecks the engine started for its Runs (`recheckBaseline`): each settles, never
   * rejecting, once its recheck is over and what it found is recorded.
   */
  private readonly targetChecks = new Set<Promise<BaselineVerdict>>();

  constructor(private readonly deps: EngineDeps) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.backoff = deps.agentRetryBackoff ?? AGENT_RETRY_BACKOFF;
    this.limitWait = deps.rateLimitWait ?? RATE_LIMIT_WAIT;
    this.unreachableWait = deps.unreachableWait ?? UNREACHABLE_WAIT;
    this.outages = new AgentOutages(deps.store, deps.agentUnreachableNotifyAfterMs);
    this.quotas = new AgentQuotas(deps.store, this.now, deps.agentQuotaNotifyAfterMs);
    this.rechecks = new BaselineRechecks({
      store: deps.store,
      paths: deps.paths,
      config: deps.config,
    });
  }

  private get cfg(): LoadedConfig {
    return this.deps.config();
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  /**
   * Recover Runs that were executing when the Master stopped and the waits of queued Runs for
   * their agent's quota or API, then start scheduling.
   */
  async start(): Promise<void> {
    // What `ares1-run` an agent of the last Master had is left only when that Master did not get
    // to remove it; whichever agent runs next is given its own. Those that started a container
    // may have left it: noted, without asking docker now, which would hold the start up and could
    // remove the container of an agent that starts meanwhile. The Run's next agent looks for them.
    for (const runId of usedRunScripts(this.deps.paths.agentRunDir)) {
      this.leftRunContainers.add(runId);
    }
    removeRunScript(this.deps.paths.agentRunDir);
    // No Run executes yet: whatever service is recorded was left running by the last Master.
    try {
      await this.sweepLeftoverServiceGroups();
    } catch (err) {
      console.warn(leftoverServiceGroupsWarning(err));
    }
    for (const run of this.store.listRuns({ status: 'running' })) {
      for (const attempt of this.store.listRunAttempts(run.id, 'running')) {
        await this.killOrphan(attempt);
        this.store.updateAttempt(attempt.id, {
          status: 'interrupted',
          error: t({
            zh: 'Master 重启，执行被中断',
            en: 'The Master restarted and the execution was interrupted',
          }),
          endedAt: nowIso(),
        });
      }
      await this.discardInFlight(this.store.getRun(run.id));
      this.requeueHead(run.id, 'run.recovered');
    }
    // The snapshots of the Runs that ended without them going: the last Master stopped first, or
    // could not remove them. In the background: no Run's agent reads them any more.
    this.sweepLeftoverRelatedSnapshots().catch((err) => {
      console.warn(leftoverRelatedSnapshotsWarning(err));
    });
    this.restoreLimitWaits();
    this.restoreConflictWaits();
    // An agent may have stayed out of quota long enough meanwhile, with work waiting for it.
    this.checkQuotas();
    // Discussions may have timed out while the Master was not running, and target branches may
    // have been cleaned up. Runs blocked on the environment try again in this Master's: it may
    // have been restarted on another node (after a version manager deleted the last one), or with
    // another PATH.
    this.checkReplyTimeouts();
    this.checkEnvironment({ all: true });
    this.kick();
    void this.checkDirtyTargets();
    // A target branch broken when the last Master stopped may have moved on since.
    void this.checkTargetHealth();
  }

  /**
   * Queued Runs whose agent was out of quota or rate-limited, or could not reach its API, when the
   * last Master stopped wait on until the time they were given, as if it had not stopped: trying
   * again earlier would most likely hit the limit again, and an API that did not answer is given
   * the time its backoff gave it. The wait keeps when it began, for the dashboard.
   */
  private restoreLimitWaits(): void {
    const now = this.now();
    for (const run of this.store.queuedRuns()) {
      const wait = recordedLimitWait(
        run,
        this.store.listEvents(run.id),
        this.store.listRunAttempts(run.id),
        now,
      );
      if (wait) this.limitWaits.set(run.id, wait);
    }
  }

  /**
   * The Runs each queued Run had outlasted (`outlasted`) when the last Master stopped, read back
   * from its events, so that a restart does not make it wait for them again. Each wait it
   * recorded (`run.waiting_conflict`) lasted until it left the queue or waited for another Run
   * (`conflictWaitSpans`); it outlasted the Run it waited for when that one got past its
   * merge stage within the wait (its `stage.passed` event for the merge stage comes in between),
   * or has ended since. Which Run each waits for now (`conflictWaits`) is not read back: `kick`
   * works it out again.
   */
  private restoreConflictWaits(): void {
    const merges = new Map<string, number[]>();
    /** The ids of the events with which the Run got past its merge stage, oldest first. */
    const mergesOf = (blocker: Run): number[] => {
      let ids = merges.get(blocker.id);
      if (!ids) {
        const stage = mergeStageId(blocker);
        ids = this.store
          .listEvents(blocker.id)
          .filter((e) => e.type === 'stage.passed' && e.data.stageId === stage)
          .map((e) => e.id);
        merges.set(blocker.id, ids);
      }
      return ids;
    };
    for (const run of this.store.queuedRuns()) {
      const outlasted = new Set<string>();
      for (const wait of conflictWaitSpans(this.store.listEvents(run.id))) {
        if (outlasted.has(wait.runId)) continue;
        let blocker: Run;
        try {
          blocker = this.store.getRun(wait.runId);
        } catch (err) {
          if (err instanceof NotFoundError) continue;
          throw err;
        }
        if (
          FINISHED_RUN_STATUSES.includes(blocker.status) ||
          mergesOf(blocker).some((id) => id > wait.fromId && id < wait.toId)
        ) {
          outlasted.add(blocker.id);
        }
      }
      if (outlasted.size > 0) this.outlasted.set(run.id, outlasted);
    }
  }

  /** Graceful shutdown: stop the active agents like a manual pause and requeue their Runs. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    clearTimeout(this.dirtyTimer);
    this.dirtyTimer = undefined;
    clearTimeout(this.healthTimer);
    this.healthTimer = undefined;
    clearTimeout(this.envTimer);
    this.envTimer = undefined;
    clearTimeout(this.limitTimer);
    this.limitTimer = undefined;
    clearTimeout(this.quotaTimer);
    this.quotaTimer = undefined;
    this.limitWaits.clear();
    this.conflictWaits.clear();
    this.outlasted.clear();
    // A sweep ends after the removal in progress, or the process group it is ending; the store
    // must stay open until it has. The rechecks' commands are killed and their worktrees deleted;
    // what the engine does with their results records nothing once it is stopping.
    await Promise.all([
      this.stopActive(),
      this.rechecks.stop(),
      this.targetChecksIdle(),
      this.healthCheck,
      this.sweeping?.catch(() => {}),
      this.sweepingGroups?.catch(() => {}),
      this.sweepingTmpDirs?.catch(() => {}),
      this.sweepingSnapshots?.catch(() => {}),
    ]);
    // Those of the Runs that ended as the active ones stopped, or just before.
    await Promise.all(this.snapshotRemovals);
  }

  /**
   * Resolves once no recheck the engine started in the background for its Runs' failed commands
   * (`recheckBaseline`) is under way, and what each found is recorded. Never rejects.
   */
  async targetChecksIdle(): Promise<void> {
    while (this.targetChecks.size > 0) await Promise.all(this.targetChecks);
  }

  /**
   * Stop every executing Run and put them back at the head of the queue in the order they
   * started, so that the next Master goes on with them first, in the same order.
   */
  private async stopActive(): Promise<void> {
    const stopped = [...this.active.values()];
    await Promise.all(stopped.map((active) => this.interrupt(active)));
    // Each requeue goes in front of the ones before it, so the last started is requeued first.
    for (const { runId } of stopped.reverse()) {
      // It may have finished meanwhile, e.g. completed while removing superseded workspaces.
      if (FINISHED_RUN_STATUSES.includes(this.store.getRun(runId).status)) continue;
      await this.discardInFlight(this.store.getRun(runId));
      this.requeueHead(runId, 'run.interrupted');
    }
  }

  /** The Runs currently executing, in the order they started. */
  get activeRunIds(): string[] {
    return [...this.active.keys()];
  }

  /** The executing Run `runId`, if it is executing. */
  private activeOf(runId: string): Active | undefined {
    return this.active.get(runId);
  }

  /** How many Runs execute in the execution slot `slot`. */
  private executingIn(slot: string): number {
    let count = 0;
    for (const active of this.active.values()) if (active.slot === slot) count++;
    return count;
  }

  private async killOrphan(attempt: Attempt): Promise<void> {
    if (!attempt.pid || !attempt.command) return;
    const marker = attempt.sessionId ?? attempt.command.split(' ')[0] ?? '';
    if (marker && (await isOurProcess(attempt.pid, marker))) {
      await killProcessGroup(attempt.pid);
      this.store.event(attempt.runId, 'process.killed', {
        pid: attempt.pid,
        attemptId: attempt.id,
      });
    }
  }

  /**
   * Hold the queue: the executing Runs finish, no next one starts in any repo. Used while an
   * upgrade of the Master waits for the current Runs.
   */
  hold(on: boolean): void {
    this.holding = on;
    if (!on) this.kick();
  }

  get held(): boolean {
    return this.holding;
  }

  /**
   * While the work switch is on, start queued Runs in queue order, each repo's Runs that fix its
   * target branch before its others (`startOrder`): each one whose execution slot
   * (`slotOf`) has fewer than `concurrency.per_repo` Runs executing, while fewer than
   * `concurrency.max_runs` execute in all slots together (`roomUnderMaxRuns`), the ones started
   * in this round included. Both count the same Runs: every one in `active`, those waiting to
   * retry after an agent error or for their slot's merge lock included. Runs waiting for their
   * agent's quota are passed by until their wait ends; `kick` is woken up when the first wait
   * ends. A Run whose slot is full is passed by too, so a later Run of another repo may start
   * first; the queue order alone decides among the others, so no repo gets ahead of its turn.
   * With `concurrency.per_repo` above 1, an assessed Run that overlaps a Run of its slot not yet
   * past its merge (`conflictWith`) is passed by as well, so that later Runs that overlap nothing
   * start first; it is recorded once per Run it waits for (`run.waiting_conflict`). The Run it
   * waits for kicks again once past its merge stage, and when it ends; from then on that Run no
   * longer holds it back (`outlasted`). Before any of that, whatever room there is, a Run whose
   * repo's target branch is broken by itself is passed by until the branch is fixed or a human
   * lets it through (`waitsForTarget`): it would fail the same way; not one that fixes the branch.
   * The wait is recorded once (`run.waiting_target`), and recording `repo.target_fixed` kicks
   * again. Before even that, while a disk the Master writes to is low, every queued Run is passed
   * by (`waitsForDisk`), one that fixes its target branch too: it would most likely fail for want
   * of room. Executing Runs go on. The wait is recorded once per Run and disk found low
   * (`run.waiting_disk`), and the Master kicks again when a disk is recorded fine again
   * (`master.disk_ok`).
   */
  kick(): void {
    clearTimeout(this.limitTimer);
    this.limitTimer = undefined;
    // Whatever ends the early returns (a Run finishing, the switch turned on, the hold lifted)
    // kicks again; so does a Run finishing for the place it frees in its slot and in the total,
    // and a reload of config.yaml for higher limits.
    if (this.stopping || this.holding || !this.store.working) return;
    const { per_repo: perRepo, max_runs: maxRuns } = this.cfg.master.concurrency;
    // Each repo's Runs that fix its target branch first.
    const queued = startOrder(this.store.queuedRuns());
    // A Run that left the queue meanwhile (paused, cancelled) waits no more.
    const ids = new Set(queued.map((r) => r.id));
    for (const id of this.limitWaits.keys()) if (!ids.has(id)) this.limitWaits.delete(id);
    for (const id of this.conflictWaits.keys()) if (!ids.has(id)) this.conflictWaits.delete(id);
    const now = this.now();
    let wake: number | undefined;
    const slots = new Map<string, string>();
    // Each repo's target branch health, from the health events read once a round.
    let healthEvents: EventRow[] | undefined;
    const healths = new Map<string, RepoTargetHealth | null>();
    const healthOf = (repoId: string): RepoTargetHealth | null => {
      if (!healths.has(repoId)) {
        healthEvents ??= this.targetHealthEvents();
        const repo = this.store.findRepo(repoId);
        const health = repo && {
          name: repo.name,
          health: this.targetHealth(repo.name, healthEvents),
        };
        healths.set(repoId, health ?? null);
      }
      return healths.get(repoId) ?? null;
    };
    // The disks low now, from their events read once a round, and only with a Run to ask it of.
    let low: LowDisk[] | undefined;
    for (const run of queued) {
      // Started meanwhile by a kick from a listener of an earlier launch's status event.
      if (this.active.has(run.id)) continue;
      const until = this.limitWaits.get(run.id)?.until;
      if (until !== undefined && until > now) {
        wake = Math.min(wake ?? until, until);
        continue;
      }
      low ??= this.lowDisksNow();
      if (this.waitsForRoom(run, low)) continue;
      if (this.waitsForTarget(run, healthOf(run.repoId))) continue;
      // The total is reached: nothing more starts until an executing Run ends (or the limit is
      // raised), which kicks again; a lower limit stops none of those executing. The Runs after
      // this one are still looked at, so that those waiting for their target branch record it.
      if (!roomUnderMaxRuns(this.active.size, maxRuns)) continue;
      let slot = slots.get(run.repoId);
      if (slot === undefined) {
        slot = this.slotOf(run);
        slots.set(run.repoId, slot);
      }
      if (this.waitsForConflict(run, slot)) continue;
      if (this.executingIn(slot) < perRepo) this.launch(run.id, slot);
    }
    if (wake !== undefined) {
      const timer = setTimeout(() => this.kick(), Math.min(wake - now, MAX_TIMER_MS));
      timer.unref();
      this.limitTimer = timer;
    }
  }

  /** Execute the queued Run `runId` in the execution slot `slot`, which has room for it. */
  private launch(runId: string, slot: string): void {
    this.limitWaits.delete(runId);
    this.conflictWaits.delete(runId);
    const controller = new AbortController();
    const active: Active = { runId, slot, controller, done: Promise.resolve() };
    // Registered before its status changes: a listener of the status event may kick again, and
    // must count it and not start it a second time.
    this.active.set(runId, active);
    try {
      this.setStatus(runId, 'running', { queuePos: null });
    } catch (err) {
      this.active.delete(runId);
      throw err;
    }
    active.done = this.drive(runId, controller.signal).finally(async () => {
      try {
        // Ended, by its stages or by the engine (completed, failed, dropped by its assessment, a
        // merge of the remote's commit no longer needed): its agents read its related repos'
        // snapshots no more. Still executing meanwhile, so that no sweep removes them alongside.
        // A Run stopped by a pause, a cancellation or a shutdown is still running here: a
        // cancellation removes them once it has recorded the Run cancelled.
        if (this.runEnded(runId)) await this.removeRelatedSnapshots(runId);
      } finally {
        if (this.active.get(runId) === active) this.active.delete(runId);
        setImmediate(() => this.kick());
      }
    });
  }

  /**
   * Whether the Run has ended (FINISHED_RUN_STATUSES). False when it cannot be read: what awaits
   * an executing Run's end (a pause, a cancellation, a shutdown) is never failed by this, and the
   * sweep takes its snapshots later if it did end.
   */
  private runEnded(runId: string): boolean {
    try {
      return FINISHED_RUN_STATUSES.includes(this.store.getRun(runId).status);
    } catch {
      return false;
    }
  }

  /**
   * Run `fn` holding the merge lock of the Run's execution slot, after the Runs that hold it or
   * wait for it already. The Runs of a repo execute side by side in their own worktrees, but
   * share its git repository: what they do there besides their own worktree goes one at a time,
   * so that two merges never race for the target branch (each merges in what the one before it
   * merged) and git commands that change the shared worktree list and branches do not race
   * either (creating, restoring and removing worktrees). A pause, cancel or shutdown (`signal`)
   * ends the wait at once and throws `Aborted`; without a signal it waits until the lock is
   * free. Released however `fn` ends.
   */
  private async withMergeLock<T>(
    run: Run,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const slot = this.activeOf(run.id)?.slot ?? this.slotOf(run);
    const before = this.mergeLocks.get(slot) ?? Promise.resolve();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The next one waits for this one, and through it for those before, even when this one
    // stops waiting early: the lock is free only once the whole chain has settled.
    const chain = before.then(() => held);
    this.mergeLocks.set(slot, chain);
    void chain.then(() => {
      if (this.mergeLocks.get(slot) === chain) this.mergeLocks.delete(slot);
    });
    try {
      if (signal) {
        await untilAborted(before, signal);
        this.checkAbort(signal);
      } else {
        await before;
      }
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * The execution slot of a Run (`executionSlot` of its repo's path): two repos registered on the
   * same git repository share one, and with it its merge lock, so that their git commands do not
   * race. A repo whose path is gone gets its registered path: the Run then fails on it as before.
   */
  private slotOf(run: Run): string {
    return executionSlot(this.store.getRepo(run.repoId).path);
  }

  /**
   * A queued Run waiting in place for its agent: for its quota to come back (`rate_limited`) or
   * for its API to answer again (`unreachable`); the agent, when the Run goes on (then also
   * waiting for room in its repo's execution slot if `concurrency.per_repo` other Runs of the repo
   * execute, and in the total if `concurrency.max_runs` Runs execute), since when it has been
   * waiting, and the CLI's latest error. null when it does not wait (any more).
   */
  rateLimited(run: Run): RateLimitedWait | null {
    const wait = this.limitWaits.get(run.id);
    if (!wait || wait.until <= this.now() || run.status !== 'queued') return null;
    return {
      kind: wait.kind,
      agentId: wait.agentId,
      retryAt: new Date(wait.until).toISOString(),
      since: wait.since,
      error: wait.error,
    };
  }

  /**
   * Tell a human of the agents whose quota has been out long enough with work waiting for it
   * (`agent.quota_exhausted`, through `quotas`), and wake again when the next is due. Each time
   * out of quota is told once, from the store, so a check too many (or one after a restart)
   * records nothing twice. Called when a Run or a scout hits a limit, which may start work
   * waiting, and when the engine starts; the end is told with the attempt or scout that
   * completed. Agents of agents.yaml and those queued Runs wait for are looked at.
   */
  checkQuotas(): void {
    clearTimeout(this.quotaTimer);
    this.quotaTimer = undefined;
    if (this.stopping) return;
    const agents = new Set(this.cfg.agents.keys());
    for (const wait of this.limitWaits.values()) agents.add(wait.agentId);
    let wake: number | undefined;
    for (const agentId of agents) {
      const next = this.store.tx(() =>
        this.quotas.settle(agentId, () => this.quotaWaiting(agentId)),
      );
      if (next !== null) wake = Math.min(wake ?? next, next);
    }
    if (wake !== undefined) {
      const timer = setTimeout(
        () => this.checkQuotas(),
        Math.max(0, Math.min(wake - this.now(), MAX_TIMER_MS)),
      );
      timer.unref();
      this.quotaTimer = timer;
    }
  }

  /**
   * The work waiting for the quota of `agentId` now: queued Runs waiting in place for it (the
   * waits `rateLimited` shows, of kind `rate_limited`), and the repos whose automatic scout waits
   * for it, with when the first of them began to wait. A Run another agent took over, or one that
   * left the queue, waits for it no more.
   */
  private quotaWaiting(agentId: string): QuotaWaiting {
    const now = this.now();
    let runs = 0;
    let since: number | null = null;
    for (const [runId, wait] of this.limitWaits) {
      if (wait.kind !== 'rate_limited' || wait.agentId !== agentId || wait.until <= now) continue;
      try {
        if (this.store.getRun(runId).status !== 'queued') continue;
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
        continue;
      }
      runs++;
      since = since === null ? wait.began : Math.min(since, wait.began);
    }
    const scouts = this.quotas.waitingScouts(
      agentId,
      (repo) => this.autoScoutOf(repo),
      (id) => {
        const cli = this.cfg.agents.get(id)?.cli;
        return cli !== undefined && this.deps.adapters.get(cli)?.supportsReadOnly === true;
      },
    );
    if (scouts.since !== null)
      since = since === null ? scouts.since : Math.min(since, scouts.since);
    return { runs, scouts: scouts.count, since };
  }

  /**
   * The repo's scout settings when its scout starts by itself (`scout.auto` of its entry under the
   * source its requirements come from, `requirementSource`); null when it does not.
   */
  private autoScoutOf(repo: Pick<Repo, 'name'>): ScoutConfig | null {
    const source = requirementSource(this.cfg.master, repo.name);
    if (!source) return null;
    const scout = this.cfg.master[source]?.repos[repo.name]?.scout;
    return scout?.auto === true ? scout : null;
  }

  /**
   * What holds the Run in the queue now, as `kick` goes by it, each worked out once: its agent's
   * quota or API (`rateLimited`), which `kick` looks at first; room on the disks
   * (`waitingForDisk`); its target branch to be fixed (`waitingForTarget`); a Run it overlaps
   * (`waitingForConflict`); room under `concurrency.max_runs` (`waitingForMaxRuns`). A Run that
   * waits for room on the disks or for its target branch is passed by for that first: it is not
   * said to wait for the last two, which would not start it. Nothing holds a Run that is not
   * queued. `low`: the disks low now (`lowDisksNow`), read here when left out and needed; pass it
   * when asking this of many Runs, so that the disks' events are read once.
   */
  queueWaits(run: Run, low?: readonly LowDisk[]): QueueWaits {
    if (run.status !== 'queued') {
      return {
        rateLimited: null,
        waitingForDisk: null,
        waitingForTarget: null,
        waitingForConflict: null,
        waitingForMaxRuns: false,
      };
    }
    const rateLimited = this.rateLimited(run);
    let disk: DiskWaitEventData | null = null;
    if (rateLimited === null) {
      const lowNow = low ?? this.lowDisksNow();
      disk = waitsForDisk(run, lowNow) ? diskWaitOf(lowNow) : null;
    }
    const target = disk === null ? this.targetWaiting(run) : null;
    const held = disk !== null || target !== null;
    return {
      rateLimited,
      waitingForDisk: disk,
      waitingForTarget: target,
      waitingForConflict: held ? null : this.conflictWith(run, this.slotOf(run)),
      waitingForMaxRuns:
        !held &&
        waitsForMaxRuns(
          run,
          rateLimited !== null,
          this.active.size,
          this.cfg.master.concurrency.max_runs,
        ),
    };
  }

  /**
   * Whether the queued Run waits for room under `concurrency.max_runs` (`waitsForMaxRuns`): that
   * many Runs execute across every repo, and it is not waiting for its agent's quota or API, for
   * room on the disks or for its target branch (`queueWaits`).
   */
  waitingForMaxRuns(run: Run): boolean {
    return this.queueWaits(run).waitingForMaxRuns;
  }

  /**
   * A queued Run held back by a Run of its repo it overlaps (`conflictWith`): the Run it waits for
   * and the paths both expect to change. null when it does not wait for one (any more), or waits
   * for room on the disks or for its target branch first (`queueWaits`). The rule is `kick`'s: it
   * goes on once the other has merged or ended (then also waiting for room in its execution slot
   * and in the total, like any queued Run).
   */
  waitingForConflict(run: Run): ConflictBlock | null {
    return this.queueWaits(run).waitingForConflict;
  }

  /**
   * A queued Run that `kick` passes by for room on the disks (`waitsForDisk`): the disk found low
   * first of those low now, the room it had left then and since when, with how many disks are
   * low. null when it does not wait for it: no disk is low, or it is not queued; nor while it
   * waits for its agent's quota or API (`rateLimited`), which `kick` looks at first
   * (`queueWaits`).
   */
  waitingForDisk(run: Run): DiskWaitEventData | null {
    return this.queueWaits(run).waitingForDisk;
  }

  /** The disks low now (`lowDisks`), from their events in the store. */
  lowDisksNow(): LowDisk[] {
    return lowDisks(DISK_HEALTH_EVENTS.flatMap((type) => this.store.listGlobalEventsOfType(type)));
  }

  /**
   * Whether `kick` passes the queued Run by for room on the disks (`waitsForDisk`, `low` the disks
   * low this round). The wait is recorded (`run.waiting_disk`) when it begins: once per Run and
   * disk found low, as the Run's own events tell (`diskWaitSpans`: its latest wait has not ended
   * and is for the same disk and time found low), so that a Master that restarted records it no
   * second time. Another disk found low meanwhile records nothing more; the first one fine again
   * while the other is still low, a wait for that one.
   */
  private waitsForRoom(run: Run, low: readonly LowDisk[]): boolean {
    const wait = waitsForDisk(run, low) ? diskWaitOf(low) : null;
    if (!wait) return false;
    const last = diskWaitSpans(this.store.listEventsFromLast(run.id, DISK_WAIT_EVENT)).at(-1);
    if (!last || last.to !== null || last.key !== wait.key || last.since !== wait.since) {
      this.store.event(run.id, DISK_WAIT_EVENT, { ...wait });
    }
    return true;
  }

  /**
   * A queued Run that `kick` passes by for its repo's target branch to be fixed (`targetWaitOf`):
   * the repo, the commit the branch was found broken on, the phase and the command that broke it,
   * and since when. null when it does not wait for it (any more): the branch is not broken, a
   * human let the Run through (`targetWaitLifted`), or it is not queued; nor while it waits for
   * its agent's quota or API (`rateLimited`), or for room on the disks (`waitingForDisk`), which
   * `kick` looks at first (`queueWaits`).
   */
  waitingForTarget(run: Run): TargetWaitEventData | null {
    return this.queueWaits(run).waitingForTarget;
  }

  /**
   * `waitingForTarget` whether the Run waits for room on the disks or not: what it waits on for
   * its target branch, once the disks have room again if they have not now.
   */
  private targetWaiting(run: Run): TargetWaitEventData | null {
    if (run.status !== 'queued' || this.rateLimited(run) !== null) return null;
    const repo = this.store.findRepo(run.repoId);
    if (!repo) return null;
    return this.targetWaitOf(run, { name: repo.name, health: this.targetHealth(repo.name) });
  }

  /**
   * What the queued Run waits on while its repo's target branch is broken by itself
   * (`waitsForTargetFix`) and no human let it through since it began to wait
   * (`targetWaitLifted`): the repo, and the commit, phase, command and time of the breakage, as
   * `repo` says the branch is now. null when it does not wait for it. `events`: the Run's from its
   * latest `run.waiting_target` on (`targetWaitEvents`), read here when left out and needed. The
   * one rule of `kick` and `waitingForTarget`.
   */
  private targetWaitOf(
    run: Run,
    repo: RepoTargetHealth | null,
    events?: readonly EventRow[],
  ): TargetWaitEventData | null {
    // Only a broken branch makes a Run wait: the Run's events are read only then.
    if (repo?.health.status !== 'broken' || run.status !== 'queued') return null;
    const recent = events ?? this.targetWaitEvents(run);
    if (!waitsForTargetFix(run, repo.health, recent) || targetWaitLifted(recent)) return null;
    const { commit, phase, command, since } = repo.health;
    return { repo: repo.name, commit, phase, command, since, ...targetCiDetails(repo.health) };
  }

  /**
   * The Run's events from its latest `run.waiting_target` on, none without one: all that whether
   * it waits for its target branch (`waitsForTargetFix`, `targetWaitLifted`) and whether that
   * wait is recorded already (`targetWaitSpans`) go by. Not all its events: `kick` asks this of
   * every queued Run of a broken repo each time it runs.
   */
  private targetWaitEvents(run: Pick<Run, 'id'>): EventRow[] {
    return this.store.listEventsFromLast(run.id, TARGET_WAIT_EVENT);
  }

  /**
   * Whether `kick` passes the queued Run by for its repo's target branch to be fixed
   * (`targetWaitOf`, `repo` the repo's health this round). The wait is recorded
   * (`run.waiting_target`) when it begins: once per Run and breakage, as the Run's own events
   * tell (`targetWaitSpans`: its latest wait has not ended and is for the same breakage), so that
   * a Master that restarted records it no second time.
   */
  private waitsForTarget(run: Run, repo: RepoTargetHealth | null): boolean {
    // Only a broken branch makes a Run wait: the Run's events are read only then.
    if (repo?.health.status !== 'broken') return false;
    const events = this.targetWaitEvents(run);
    const wait = this.targetWaitOf(run, repo, events);
    if (!wait) return false;
    const last = targetWaitSpans(events).at(-1);
    if (!last || last.to !== null || last.since !== wait.since) {
      this.store.event(run.id, TARGET_WAIT_EVENT, { ...wait });
    }
    return true;
  }

  /**
   * The Run that keeps `run` from working past its assessment in the execution slot `slot`, and
   * the paths both expect to change (`conflictBlocker`); null when none does. Two Runs that
   * change the same place at once would most likely conflict when the second merges, and have
   * to rework. Only with `concurrency.per_repo` above 1, where Runs of a repo work side by side,
   * and only for a Run whose assessment gave touches (`assessedTouches`). The Runs that may hold
   * it back are the other Runs of the slot with touches that are not yet past their merge stage
   * (`pastMerge`): those executing, in the order they started, then those waiting for their pull
   * request to be merged on GitHub (`pr_open`), whose work is in no target branch yet either.
   * Other Runs that do not execute (queued, paused, waiting for a human) hold back none: they
   * may wait for long, and whichever goes on first merges first. Nor does a Run that `run` has
   * outlasted (`outlasted`): it already waited for that one until it merged or ended.
   */
  private conflictWith(run: Run, slot: string): ConflictBlock | null {
    if (this.cfg.master.concurrency.per_repo <= 1) return null;
    const touches = assessedTouches(run.discussion);
    if (!touches) return null;
    const others: RunTouches[] = [];
    const consider = (other: Run) => {
      if (other.id === run.id || this.pastMerge(other)) return;
      const otherTouches = assessedTouches(other.discussion);
      if (otherTouches) others.push({ runId: other.id, touches: otherTouches });
    };
    for (const active of this.active.values()) {
      if (active.slot !== slot) continue;
      const other = this.store.getRun(active.runId);
      // On its way out of `active`: queued again (e.g. after its own assessment), or blocked.
      if (other.status === 'running') consider(other);
    }
    for (const other of this.store.listRuns({ status: 'blocked' })) {
      if (other.blocked?.kind !== 'pr_open') continue;
      if (other.repoId !== run.repoId && this.slotOf(other) !== slot) continue;
      consider(other);
    }
    return conflictBlocker(touches, others, this.outlasted.get(run.id) ?? NO_RUNS);
  }

  /**
   * Whether the Run is past its merge stage (`mergeStageId`): its work is in the target branch,
   * so Runs that go on after it build on it. A Run of a template without a merge stage never is.
   */
  private pastMerge(run: Run): boolean {
    const stages = run.template.stages;
    const merge = stages.findIndex((s) => s.id === mergeStageId(run));
    if (merge < 0 || !run.currentStageRunId) return false;
    const sr = this.store.getStageRun(run.currentStageRunId);
    const at = stages.findIndex((s) => s.id === sr.stageId);
    return at > merge || (at === merge && sr.status === 'passed');
  }

  /**
   * The Run `blocker` got past its merge stage or ended: every queued Run waiting for it
   * (`conflictWaits`) has outlasted it, and is held back by it no more (`outlasted`).
   */
  private outlast(blocker: string): void {
    for (const [runId, block] of this.conflictWaits) {
      // A Run that left the queue meanwhile (paused, cancelled) no longer waited for it.
      if (block.runId !== blocker || this.store.getRun(runId).status !== 'queued') continue;
      const outlasted = this.outlasted.get(runId);
      if (outlasted) outlasted.add(blocker);
      else this.outlasted.set(runId, new Set([blocker]));
    }
  }

  /**
   * Whether `kick` passes the queued Run by for a Run it overlaps (`conflictWith`). The wait is
   * recorded (`run.waiting_conflict`) when it begins and whenever the Run waited for changes, and
   * forgotten once the Run no longer waits.
   */
  private waitsForConflict(run: Run, slot: string): boolean {
    const block = this.conflictWith(run, slot);
    if (!block) {
      this.conflictWaits.delete(run.id);
      return false;
    }
    const before = this.conflictWaits.get(run.id);
    this.conflictWaits.set(run.id, block);
    if (before?.runId !== block.runId) {
      const stageId = run.currentStageRunId
        ? this.store.getStageRun(run.currentStageRunId).stageId
        : null;
      this.store.event(run.id, 'run.waiting_conflict', {
        stageId,
        blockedBy: block.runId,
        paths: block.paths,
      });
    }
    return true;
  }

  /**
   * The Run's assessment passed and it is about to go on to its next stage. When a Run of its
   * slot not yet past its merge overlaps it (`conflictWith`), it gives up its place and goes back
   * to the head of the queue instead (`run.waiting_conflict`), as when its agent is out of quota:
   * the assessment stays passed and current, so that once `kick` finds it overlapping none it
   * goes on from here (`advance`) without assessing again. Returns whether it went back.
   */
  private yieldToConflict(run: Run, sr: StageRun): boolean {
    const block = this.conflictWith(run, this.activeOf(run.id)?.slot ?? this.slotOf(run));
    if (!block) return false;
    this.store.tx(() => {
      // Before the status changes: a listener of its event may kick, which must not record the
      // wait a second time.
      this.conflictWaits.set(run.id, block);
      this.store.event(run.id, 'run.waiting_conflict', {
        stageId: sr.stageId,
        blockedBy: block.runId,
        paths: block.paths,
      });
      this.setStatus(run.id, 'queued', { queuePos: this.store.queueHead() });
    });
    return true;
  }

  /** Stop an executing Run's drive loop and wait until it has left it. */
  private async interrupt(active: Active): Promise<void> {
    active.controller.abort();
    await active.done;
  }

  // =========================================================================
  // Commands (called by the API)
  // =========================================================================

  /**
   * The work switch. Off: queued Runs wait and nothing new starts; the executing Runs
   * finish (pause one to stop it now). On: the queue moves again.
   */
  setWorking(on: boolean): boolean {
    if (this.store.working !== on) this.store.setWorking(on);
    if (on) {
      this.checkReplyTimeouts();
      this.checkEnvironment();
      this.kick();
      void this.checkDirtyTargets();
      void this.checkTargetHealth();
    }
    return this.store.working;
  }

  createRun(input: CreateRunInput): Run {
    const repo = this.store.findRepo(input.repo);
    if (!repo) {
      throw new NotFoundError(
        t({ zh: `仓库 ${input.repo} 不存在`, en: `Repo ${input.repo} not found` }),
      );
    }
    // The home directory's first, else the one the repo keeps on its target branch.
    const template = findTemplate(this.cfg, repo.name, input.template)?.template;
    if (!template) {
      // The files that might have held it: the home directory's and this repo's own.
      const repoFiles = repoTemplateKey(repo.name, '');
      const problems = Object.entries(this.cfg.errors)
        .filter(([key]) => key.startsWith('workflows/') || key.startsWith(repoFiles))
        .map(([key, errs]) => `${key}: ${errs.join(t({ zh: '；', en: '; ' }))}`);
      const why = problems.length ? problems.join(' | ') : '';
      throw new NotFoundError(
        t({
          zh: `模板 ${input.template} 不存在或无效${why ? `（${why}）` : ''}`,
          en: `Template ${input.template} does not exist or is invalid${why ? ` (${why})` : ''}`,
        }),
      );
    }
    const goal = input.goal.trim();
    if (!goal)
      throw new InvalidStateError(t({ zh: '目标不能为空', en: 'The goal cannot be empty' }));
    const parsed = RunOverridesSchema.safeParse(input.overrides ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join(t({ zh: '；', en: '; ' }));
      throw new InvalidStateError(
        t({ zh: `覆盖配置无效：${issues}`, en: `Invalid overrides: ${issues}` }),
      );
    }
    const overrides: RunOverrides = parsed.data;
    for (const stageId of Object.keys(overrides.stages ?? {})) {
      if (!template.stages.some((s) => s.id === stageId)) {
        throw new InvalidStateError(
          t({
            zh: `覆盖配置中的阶段 ${stageId} 不在模板中`,
            en: `Stage ${stageId} in the overrides is not in the template`,
          }),
        );
      }
    }
    const run = this.store.tx(() => {
      const r = this.store.createRun({
        repoId: repo.id,
        templateId: template.id,
        template: structuredClone(template),
        goal,
        overrides,
        issue: input.issue ?? null,
        mergeRemote: input.mergeRemote ?? null,
        fixesTarget: input.fixesTarget ?? false,
      });
      this.store.event(r.id, 'run.created', {
        repo: repo.name,
        template: template.id,
        ...(input.issue ? { issue: input.issue.number } : {}),
        ...(input.mergeRemote ? { mergeRemote: input.mergeRemote } : {}),
        ...(input.fixesTarget ? { fixesTarget: true } : {}),
      });
      if (input.confirmGoal !== undefined) {
        // Blocked before it ever runs: no agent reads the goal until a human confirmed it.
        this.block(r.id, { kind: 'untrusted_issue', message: input.confirmGoal });
        return this.store.getRun(r.id);
      }
      return r;
    });
    this.kick();
    return run;
  }

  approve(runId: string, comment?: string, origin?: DecisionOrigin): Run {
    return this.decide(runId, 'approved', comment, origin);
  }

  reject(runId: string, comment: string, origin?: DecisionOrigin): Run {
    if (!comment.trim()) {
      throw new InvalidStateError(
        t({ zh: '驳回时必须填写意见', en: 'A rejection needs a comment' }),
      );
    }
    return this.decide(runId, 'rejected', comment, origin);
  }

  private decide(
    runId: string,
    status: 'approved' | 'rejected',
    comment?: string,
    origin?: DecisionOrigin,
  ): Run {
    const run = this.store.getRun(runId);
    if (run.status !== 'waiting_approval') {
      throw new InvalidStateError(
        t({
          zh: `Run 当前状态是 ${run.status}，没有待审批的事项`,
          en: `The Run is ${run.status} and has nothing awaiting approval`,
        }),
      );
    }
    const approval = this.store.pendingApproval(runId);
    if (!approval) {
      throw new InvalidStateError(
        t({ zh: '没有待审批的事项', en: 'Nothing is awaiting approval' }),
      );
    }
    this.store.tx(() => {
      this.store.updateApproval(approval.id, {
        status,
        comment: comment?.trim() || null,
        decidedAt: nowIso(),
      });
      this.store.event(runId, `approval.${status}`, {
        approvalId: approval.id,
        comment,
        ...origin,
      });
      this.requeueHead(runId, 'run.resumed');
    });
    this.kick();
    return this.store.getRun(runId);
  }

  /**
   * Human handling of a blocked Run: redo what failed, optionally with another agent. Also how a
   * human confirms the goal of a Run from an issue by someone the Master does not trust.
   */
  async retry(runId: string, input: RetryInput = {}, origin?: DecisionOrigin): Promise<Run> {
    const run = this.store.getRun(runId);
    if (run.status !== 'blocked' || !run.blocked) {
      throw new InvalidStateError(
        t({
          zh: `只有卡住（blocked）的 Run 可以重试，当前状态是 ${run.status}`,
          en: `Only a blocked Run can be retried; this one is ${run.status}`,
        }),
      );
    }
    if (run.blocked.kind === 'pr_open') {
      // The bridge moves it on from what becomes of the pull request on its code host.
      const { host, short, long } = this.changeRequestTermsOf(run);
      throw new InvalidStateError(
        t({
          zh: `Run 在等 ${host} 上的 ${short} 合并，不能重试：在 ${host} 上合并 ${short}，Run 会完成；关掉 ${short}，Run 会结束为失败`,
          en: `The Run waits for its ${long} on ${host} and cannot be retried: merge the ${long} on ${host} and the Run completes; close it and the Run ends as failed`,
        }),
      );
    }
    if (input.agentId && !this.cfg.agents.has(input.agentId)) {
      throw new InvalidStateError(unknownAgent(input.agentId));
    }
    if (!run.blocked.taskId && input.agentId) {
      throw new InvalidStateError(
        t({
          zh: '这次卡住与具体 Task 无关，不能换 Agent',
          en: 'This block is not about a task, so the agent cannot be switched',
        }),
      );
    }
    const info = run.blocked;
    if (info.kind === 'discussion') {
      // Retrying a discussion means replying to the assessment's questions.
      if (!input.note?.trim()) {
        throw new InvalidStateError(
          t({
            zh: '需求待讨论：请填写回复，回复会交给评估阶段重新评估',
            en: 'The requirement is under discussion: write a reply, and the assessment runs again with it',
          }),
        );
      }
      return this.reply(runId, [input.note], 'dashboard', input.agentId);
    }
    const budgetUsd = input.budgetUsd;
    if (info.kind === 'budget' && budgetUsd === undefined) {
      throw new InvalidStateError(
        t({
          zh: 'Run 因超出预算卡住，重试时需要提供新的预算',
          en: 'The Run is blocked over its budget; a retry needs a new budget',
        }),
      );
    }
    if (budgetUsd !== undefined && !(budgetUsd > run.costUsd)) {
      throw new InvalidStateError(
        t({
          zh: `新的预算 ${formatUsd(budgetUsd)} 必须大于已花费的 ${formatUsd(run.costUsd)}`,
          en: `The new budget ${formatUsd(budgetUsd)} must be more than the ${formatUsd(run.costUsd)} already spent`,
        }),
      );
    }
    let resetTo: string | null = null;
    if (info.kind === 'error' && info.taskId && run.worktreePath) {
      // An internal error may have left the task half done; start it over from its base.
      const task = this.store.getTask(info.taskId);
      if (task.baseCommit) {
        await this.resetWorkdir(run, run.worktreePath, task.baseCommit);
        resetTo = task.baseCommit;
      }
    }
    // The human decided to continue with what is in the worktree now.
    const acceptedHead = info.kind === 'workspace' ? await this.restoreWorkspace(run) : null;
    this.store.tx(() => {
      // While the git operations above ran, the Run may have been cancelled (on the dashboard,
      // or because its issue was closed) or retried by another request; then this retry is stale
      // and must change nothing. A restored worktree can stay: finished Runs keep theirs.
      const current = this.store.getRun(runId);
      if (current.status !== 'blocked' || !sameBlock(current.blocked, info)) {
        throw new InvalidStateError(
          t({
            zh: `Run 的状态已经变了（现在是 ${current.status}），这次重试没有生效`,
            en: `The Run's status has changed (it is now ${current.status}); this retry had no effect`,
          }),
        );
      }
      if (resetTo) this.store.updateRun(runId, { headCommit: resetTo });
      if (acceptedHead) this.store.updateRun(runId, { headCommit: acceptedHead });
      if (info.taskId) {
        const task = this.store.getTask(info.taskId);
        const agentId = input.agentId ?? task.agentId;
        const note = input.note?.trim();
        const noted = note
          ? t({ zh: `人工补充说明：${note}`, en: `Note from a human: ${note}` })
          : '';
        const feedback = [noted, task.pendingFeedback ?? ''].filter(Boolean).join('\n\n');
        this.store.updateTask(task.id, {
          status: 'pending',
          retries: 0,
          agentId,
          // The work was rolled back, so the old session no longer matches the code.
          sessionId: null,
          sessionAgentId: null,
          pendingFeedback: feedback || null,
        });
      }
      if (info.kind === 'max_loops') {
        this.store.updateRun(runId, { extraLoops: current.extraLoops + 1 });
      }
      if (budgetUsd !== undefined) {
        this.store.updateRun(runId, {
          overrides: { ...current.overrides, budget_usd: budgetUsd },
        });
        this.store.event(runId, 'run.budget_changed', {
          from: effectiveBudget(current.template, current.overrides) ?? null,
          to: budgetUsd,
          costUsd: current.costUsd,
        });
      }
      if (info.kind === 'setup_failed') {
        this.store.updateRun(runId, {
          worktreePath: null,
          branch: null,
          baseCommit: null,
          headCommit: null,
        });
      }
      if (info.kind === 'untrusted_issue' && current.issue?.untrusted) {
        // A human read the goal written by someone untrusted and let it go to the agents.
        const untrusted = { ...current.issue.untrusted, confirmedAt: nowIso() };
        this.store.updateRun(runId, { issue: { ...current.issue, untrusted } });
      }
      this.store.event(runId, 'run.retry', { kind: info.kind, ...input, ...origin });
      this.requeueHead(runId, 'run.resumed');
    });
    this.kick();
    return this.store.getRun(runId);
  }

  /**
   * A human's reply to the requirement assessment's questions, from the dashboard (retry with a
   * note) or the issue: added to the discussion, and the assessment runs again with it.
   */
  reply(runId: string, texts: string[], source: ReplyEntry['source'], agentId?: string): Run {
    const run = this.store.getRun(runId);
    if (run.status !== 'blocked' || run.blocked?.kind !== 'discussion') {
      throw new InvalidStateError(
        t({
          zh: `Run 没有在等需求讨论的回复，当前状态是 ${run.status}`,
          en: `The Run is not waiting for a reply to a discussion; it is ${run.status}`,
        }),
      );
    }
    const replies = texts.map((text) => text.trim()).filter(Boolean);
    if (replies.length === 0) {
      throw new InvalidStateError(t({ zh: '回复不能为空', en: 'The reply cannot be empty' }));
    }
    if (agentId && !this.cfg.agents.has(agentId)) {
      throw new InvalidStateError(unknownAgent(agentId));
    }
    const { taskId } = run.blocked;
    const at = nowIso();
    const added: DiscussionEntry[] = replies.map((text) => ({ role: 'human', text, source, at }));
    this.store.tx(() => {
      this.store.updateRun(runId, { discussion: [...run.discussion, ...added] });
      if (taskId) {
        const task = this.store.getTask(taskId);
        this.store.updateTask(task.id, {
          status: 'pending',
          retries: 0,
          agentId: agentId ?? task.agentId,
          sessionId: null,
          sessionAgentId: null,
          // The reply is in the discussion the assessment reads; nothing else to pass on.
          pendingFeedback: null,
        });
      }
      this.store.event(runId, 'discussion.replied', { source, replies: replies.length, agentId });
      this.requeueHead(runId, 'run.resumed');
    });
    this.kick();
    return this.store.getRun(runId);
  }

  /**
   * Discussions nobody replied to within their assess stage's `reply_timeout_hours`: each goes
   * back to the assessment, which then decides on its own. Not while the work switch is off (the
   * Run could not go on anyway, and a human may still reply); switching it on checks again.
   * Schedules itself for the next deadline. Returns the Runs that timed out.
   */
  checkReplyTimeouts(): string[] {
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    if (this.stopping) return [];
    const now = this.now();
    const timedOut: string[] = [];
    let next: number | undefined;
    for (const run of this.store.listRuns({ status: 'blocked' })) {
      const wait = this.replyWait(run);
      if (!wait) continue;
      if (wait.deadline > now) next = Math.min(next ?? wait.deadline, wait.deadline);
      else if (this.store.working && this.timeOutDiscussion(run.id, now)) timedOut.push(run.id);
    }
    if (next !== undefined) {
      const timer = setTimeout(() => this.checkReplyTimeouts(), Math.min(next - now, MAX_TIMER_MS));
      timer.unref();
      this.replyTimer = timer;
    }
    if (timedOut.length > 0) this.kick();
    return timedOut;
  }

  /** When a Run blocked on a discussion stops waiting for a reply; null = it waits for one. */
  private replyWait(run: Run): { deadline: number; hours: number } | null {
    return discussionReplyWait(run, (id) => this.store.getStageRun(id).stageId);
  }

  /**
   * Nobody replied in time: record it in the discussion and run the assessment again, in one
   * transaction. Nothing changes when the Run was replied to, retried or cancelled meanwhile.
   */
  private timeOutDiscussion(runId: string, now: number): boolean {
    return this.store.tx(() => {
      const run = this.store.getRun(runId);
      const wait = this.replyWait(run);
      if (!wait || wait.deadline > now) return false;
      this.resumeAlone(run, wait.hours, run.blocked?.taskId);
      this.requeueHead(runId, 'run.resumed');
      return true;
    });
  }

  /**
   * Add a timeout to the discussion and make the assessment task run again: the next round
   * decides on its own. Part of the caller's transaction.
   */
  private resumeAlone(run: Run, hours: number, taskId: string | undefined): void {
    const entry: ReplyTimeoutEntry = { role: 'timeout', hours, at: nowIso() };
    this.store.updateRun(run.id, { discussion: [...run.discussion, entry] });
    if (taskId) {
      this.store.updateTask(taskId, {
        status: 'pending',
        retries: 0,
        sessionId: null,
        sessionAgentId: null,
        pendingFeedback: null,
      });
    }
    this.store.event(run.id, 'discussion.timed_out', { hours });
  }

  /**
   * Runs blocked because their target branch is checked out with uncommitted changes
   * (`target_dirty`) need no decision from a human, only the changes gone: once they are
   * committed or discarded, each such Run goes back to the head of the queue, and its merge stage
   * syncs, checks and fast-forwards again. Runs whose changes are still there are left as they
   * are. Not while the work switch is off; switching it on checks again. While such Runs are
   * left, it checks again every `DIRTY_TARGET_CHECK_MS`. One check at a time: a call during a
   * check runs after it, as it may come from a change that check did not see. Returns the Runs
   * that went on.
   */
  checkDirtyTargets(): Promise<string[]> {
    const check = this.dirtyCheck.then(() => this.recheckDirtyTargets());
    this.dirtyCheck = check;
    return check;
  }

  /** `checkDirtyTargets` itself; never rejects, so that a timer can start it. */
  private async recheckDirtyTargets(): Promise<string[]> {
    clearTimeout(this.dirtyTimer);
    this.dirtyTimer = undefined;
    const resumed: string[] = [];
    try {
      // Several Runs of one repo share its target branch: look at it once.
      const dirtyByRepo = new Map<string, Promise<boolean>>();
      for (const run of this.dirtyTargetRuns()) {
        if (this.stopping || !this.store.working) break;
        const repo = this.store.findRepo(run.repoId);
        if (!repo) continue;
        let dirty = dirtyByRepo.get(repo.id);
        if (!dirty) {
          // The same check as the merge stage's fast-forward. When git fails, the Run stays
          // blocked until the next check.
          dirty = targetCheckoutDirty(repo.path, repo.targetBranch).then(
            (found) => found !== undefined,
            () => true,
          );
          dirtyByRepo.set(repo.id, dirty);
        }
        if (await dirty) continue;
        if (this.stopping) break;
        if (this.resumeCleanTarget(run, repo.targetBranch)) resumed.push(run.id);
      }
      if (resumed.length > 0) this.kick();
      this.scheduleDirtyCheck();
    } catch {
      // The store failed (e.g. the Master is shutting down): the Runs stay blocked, and a human
      // can still retry them.
    }
    return resumed;
  }

  /** Runs waiting for uncommitted changes on their target branch to go away. */
  private dirtyTargetRuns(): Run[] {
    return this.store
      .listRuns({ status: 'blocked' })
      .filter((r) => r.blocked?.kind === 'target_dirty');
  }

  /** Check again in `DIRTY_TARGET_CHECK_MS` while some Run waits for its target branch. */
  private scheduleDirtyCheck(): void {
    if (this.stopping || this.dirtyTimer || this.dirtyTargetRuns().length === 0) return;
    const timer = setTimeout(
      () => void this.checkDirtyTargets(),
      this.deps.dirtyTargetCheckMs ?? DIRTY_TARGET_CHECK_MS,
    );
    timer.unref();
    this.dirtyTimer = timer;
  }

  /**
   * The target branch's changes are gone: put the Run back at the head of the queue, in one
   * transaction. Nothing changes when it was retried, cancelled or blocked on something else
   * while git looked, or the work switch was turned off meanwhile.
   */
  private resumeCleanTarget(run: Run, target: string): boolean {
    const before = run.blocked;
    if (!before) return false;
    return this.store.tx(() => {
      const current = this.store.getRun(run.id);
      if (current.status !== 'blocked' || !sameBlock(current.blocked, before)) return false;
      if (!this.store.working) return false;
      this.store.event(run.id, 'merge.target_clean', { target });
      this.requeueHead(run.id, 'run.resumed');
      return true;
    });
  }

  /**
   * Retry after a failed consistency check: bring back a deleted worktree from the Run's branch
   * and return the commit to continue from (whatever the worktree has now). Such a check now
   * restores the worktree or ends the Run by itself (`checkWorkspace`); Runs blocked on it by an
   * older Master can still be retried.
   */
  private async restoreWorkspace(run: Run): Promise<string> {
    const { worktreePath: path, branch } = run;
    if (!path || !branch) {
      throw new InvalidStateError(
        t({
          zh: '这个 Run 没有工作目录，无法继续',
          en: 'This Run has no working directory and cannot continue',
        }),
      );
    }
    const repo = this.store.getRepo(run.repoId);
    if (!existsSync(path)) {
      if (!(await branchExists(repo.path, branch))) {
        throw new InvalidStateError(
          t({
            zh: `工作目录和分支 ${branch} 都不存在了，无法继续，只能终止这个 Run`,
            en: `Both the working directory and branch ${branch} are gone; the Run cannot continue and can only be cancelled`,
          }),
        );
      }
      await addExistingWorktree(repo.path, path, branch);
      await this.writeSecretFiles(run, path);
    }
    const current = await currentBranch(path).catch(() => null);
    if (current !== branch) {
      throw new InvalidStateError(
        t({
          zh: `工作目录 ${path} 当前不在分支 ${branch} 上，请先切回这个分支再重试`,
          en: `The working directory ${path} is not on branch ${branch}; switch back to it and retry`,
        }),
      );
    }
    return revParse(path, 'HEAD');
  }

  /**
   * Why a Run cannot continue in its worktree, or null when it can: the worktree
   * is gone, is on another branch, or no longer contains the last accepted commit (e.g. reset
   * by hand). Commits added on top are fine; the next checks cover them.
   */
  private async workspaceProblem(run: Run): Promise<WorkspaceProblem | null> {
    const { worktreePath: path, headCommit } = run;
    if (!path || !headCommit) return null;
    if (!existsSync(path)) {
      return {
        reason: 'missing',
        message: t({
          zh: `工作目录 ${path} 不存在了`,
          en: `The working directory ${path} is gone`,
        }),
      };
    }
    const branch = await currentBranch(path).catch(() => null);
    if (branch !== run.branch) {
      return {
        reason: 'wrong_branch',
        message: t({
          zh: `工作目录当前不在 Run 的分支 ${run.branch} 上（现在是 ${branch ?? '游离的 HEAD'}）`,
          en: `The working directory is not on the Run's branch ${run.branch} (it is on ${branch ?? 'a detached HEAD'})`,
        }),
      };
    }
    const head = await revParse(path, 'HEAD').catch(() => null);
    if (!head || !(await isAncestor(path, headCommit, head))) {
      return {
        reason: 'diverged',
        message: t({
          zh: `工作目录的提交历史和记录不一致：Master 记录的最新提交 ${headCommit.slice(0, 8)} 已不在当前分支上（可能被手动重置或改写过）`,
          en: `The working directory's history does not match the records: the latest commit the Master recorded, ${headCommit.slice(0, 8)}, is no longer on the branch (it may have been reset or rewritten by hand)`,
        }),
      };
    }
    return null;
  }

  /**
   * Every time a Run starts executing (also after a Master restart), make sure its worktree is
   * still what the Master left there; returns whether the Run goes on. A worktree that was only
   * deleted (cleaning up the disk, say) comes back from the Run's branch, as a human's retry
   * would bring it back. Otherwise the worktree can no longer be trusted (history rewritten,
   * another branch checked out, the branch gone too): the Run ends as failed instead of waiting
   * for a human, and a Run from an issue is redone in a fresh worktree. A Run in a review or an
   * acceptance first has its worktree put back where the stage started
   * (`redoStoppedCheckDiscard`), as the stage would before its agent runs again; when that fails,
   * the reason goes with the error. Putting the work back and restoring the worktree hold the
   * repo's merge lock (`withMergeLock`); only looking needs none.
   */
  private async checkWorkspace(runId: string, signal: AbortSignal): Promise<boolean> {
    const run = this.store.getRun(runId);
    const undiscarded = await this.redoStoppedCheckDiscard(run, signal);
    const problem = await this.workspaceProblem(run);
    this.checkAbort(signal);
    if (!problem) return true;
    const why =
      problem.reason === 'missing'
        ? await this.withMergeLock(run, signal, () =>
            this.restoreMissingWorkspace(run, problem, signal),
          )
        : undiscarded === null
          ? problem.message
          : undiscarded.kind === 'review'
            ? t({
                zh: `没能把工作目录放回 Run 的分支 ${run.branch} 上评审开始时的提交：${undiscarded.error}\n${problem.message}`,
                en: `The working directory could not be put back on the Run's branch ${run.branch} at the commit the review started on: ${undiscarded.error}\n${problem.message}`,
              })
            : t({
                zh: `没能把工作目录放回 Run 的分支 ${run.branch} 上验收开始时的提交：${undiscarded.error}\n${problem.message}`,
                en: `The working directory could not be put back on the Run's branch ${run.branch} at the commit the acceptance started on: ${undiscarded.error}\n${problem.message}`,
              });
    if (why === null) return true;
    const state = await this.inspectWorkspace(run);
    this.checkAbort(signal);
    const kept =
      state.worktreeExists && state.branchExists
        ? t({
            zh: 'Run 结束，工作目录和分支已保留。',
            en: 'The Run ended; the working directory and branch are kept.',
          })
        : state.branchExists
          ? t({
              zh: `Run 结束，分支 ${state.workspace.branch} 已保留。`,
              en: `The Run ended; branch ${state.workspace.branch} is kept.`,
            })
          : state.worktreeExists
            ? t({
                zh: 'Run 结束，工作目录已保留。',
                en: 'The Run ended; the working directory is kept.',
              })
            : t({ zh: 'Run 结束。', en: 'The Run ended.' });
    this.failRun(runId, `${why}\n${kept}`);
    return false;
  }

  /**
   * Check the Run's branch out again where its deleted worktree was. Returns null when the
   * worktree is back and consistent with the records (which stay as they are: the branch holds
   * every commit the Master accepted), else why the Run cannot go on.
   */
  private async restoreMissingWorkspace(
    run: Run,
    problem: WorkspaceProblem,
    signal: AbortSignal,
  ): Promise<string | null> {
    const { worktreePath: path, branch } = run;
    if (!path || !branch) return problem.message;
    const repo = this.store.getRepo(run.repoId);
    const exists = await branchExists(repo.path, branch);
    this.checkAbort(signal);
    if (!exists) {
      return t({
        zh: `${problem.message}，Run 的分支 ${branch} 也不在了，无法恢复`,
        en: `${problem.message}, and so is the Run's branch ${branch}; it cannot be restored`,
      });
    }
    try {
      await addExistingWorktree(repo.path, path, branch);
    } catch (err) {
      // E.g. the branch is checked out somewhere else.
      this.checkAbort(signal);
      const reason = errorMessage(err).trim();
      return t({
        zh: `${problem.message}，从分支 ${branch} 恢复失败：${reason}`,
        en: `${problem.message}, and restoring it from branch ${branch} failed: ${reason}`,
      });
    }
    await this.writeSecretFiles(run, path);
    this.checkAbort(signal);
    const again = await this.workspaceProblem(run);
    this.checkAbort(signal);
    if (again) {
      return t({
        zh: `${problem.message}，从分支 ${branch} 恢复后仍和记录不一致：${again.message}`,
        en: `${problem.message}, and once restored from branch ${branch} it still does not match the records: ${again.message}`,
      });
    }
    this.store.tx(() => {
      this.store.event(run.id, 'run.workspace_restored', { path, branch });
    });
    return null;
  }

  /** Manual pause: stop the agent now, drop uncommitted changes, redo the task on resume. */
  async pause(runId: string): Promise<Run> {
    const run = this.store.getRun(runId);
    if (!['running', 'queued', 'waiting_approval'].includes(run.status)) {
      throw new InvalidStateError(
        t({
          zh: `状态为 ${run.status} 的 Run 不能暂停`,
          en: `A Run that is ${run.status} cannot be paused`,
        }),
      );
    }
    const active = this.activeOf(runId);
    if (active) {
      await this.interrupt(active);
      this.assertNotFinished(runId);
      await this.discardInFlight(this.store.getRun(runId));
    }
    this.setStatus(runId, 'paused', { queuePos: null });
    // Resuming runs it again at once, also when it was waiting for a quota.
    this.limitWaits.delete(runId);
    return this.store.getRun(runId);
  }

  /** The Run may have finished while its last step was being stopped; it stays finished then. */
  private assertNotFinished(runId: string): void {
    const { status } = this.store.getRun(runId);
    if (FINISHED_RUN_STATUSES.includes(status)) {
      throw new InvalidStateError(alreadyFinished(status));
    }
  }

  resume(runId: string, origin?: DecisionOrigin): Run {
    const run = this.store.getRun(runId);
    if (run.status !== 'paused')
      throw new InvalidStateError(
        t({
          zh: `Run 当前状态是 ${run.status}，不是暂停`,
          en: `The Run is ${run.status}, not paused`,
        }),
      );
    this.requeueHead(runId, 'run.resumed', origin);
    this.kick();
    return this.store.getRun(runId);
  }

  /**
   * Terminate a Run. Its worktree and branch are kept for inspection. `origin`: where a human
   * cancelled it, recorded with its `run.status` event; left out when the Master ends it for a
   * reason it records itself (its issue closed or changed, its iteration ended). `why`: the
   * event of that reason, when it is recorded on the Run in the same transaction as the
   * cancellation, so that nothing reads the Run cancelled without it. A cancellation of a Run
   * that another one is under way for (a human's, and the Master's as its issue closed or its
   * target branch was fixed) waits for it rather than stopping the agent and resetting the
   * worktree alongside it, and is then refused as for any Run that ended.
   */
  cancel(
    runId: string,
    origin?: DecisionOrigin,
    why?: { type: string; data: Record<string, unknown> },
  ): Promise<Run> {
    const under = this.cancelling.get(runId);
    const cancelled = under
      ? under.catch(() => undefined).then(() => this.cancelNow(runId, origin, why))
      : this.cancelNow(runId, origin, why);
    this.cancelling.set(runId, cancelled);
    const forget = () => {
      if (this.cancelling.get(runId) === cancelled) this.cancelling.delete(runId);
    };
    cancelled.then(forget, forget);
    return cancelled;
  }

  /** `cancel` itself, once no other cancellation of the Run is under way. */
  private async cancelNow(
    runId: string,
    origin?: DecisionOrigin,
    why?: { type: string; data: Record<string, unknown> },
  ): Promise<Run> {
    const run = this.store.getRun(runId);
    if (FINISHED_RUN_STATUSES.includes(run.status)) {
      throw new InvalidStateError(alreadyFinished(run.status));
    }
    const active = this.activeOf(runId);
    if (active) {
      await this.interrupt(active);
      this.assertNotFinished(runId);
      await this.discardInFlight(this.store.getRun(runId));
    }
    this.store.tx(() => {
      // Ended meanwhile, as by another cancellation while this one waited for the agent to stop:
      // recorded once.
      this.assertNotFinished(runId);
      for (const task of this.store.listRunTasks(runId)) {
        if (task.status !== 'passed' && task.status !== 'failed') {
          this.store.updateTask(task.id, { status: 'cancelled' });
        }
      }
      this.setStatus(runId, 'cancelled', { queuePos: null, finishedAt: nowIso() }, origin);
      if (why) this.store.event(runId, why.type, why.data);
    });
    this.limitWaits.delete(runId);
    // Runs that overlap it wait for it no longer (`conflictWith`), also when it was not executing
    // but waiting for its pull request.
    if (run.blocked?.kind === 'pr_open') this.kick();
    // Executing or not (queued, paused, blocked, waiting for an approval), no agent of it reads
    // its related repos' snapshots any more.
    await this.removeRelatedSnapshots(runId);
    return this.store.getRun(runId);
  }

  /**
   * Remove the worktree and branch a failed / cancelled Run kept for inspection, on a
   * human's request. The Run's records, logs and artifacts stay. Nothing left to remove is fine.
   */
  cleanupWorkspace(runId: string): Promise<Run> {
    return this.removeKeptWorkspace(runId, { manual: true });
  }

  /**
   * Once an issue used up its attempts and was closed, only its last attempt (`keptRunId`) keeps
   * its worktree and branch: that one is there for a human to look at, and the earlier attempts'
   * reasons are in their error and on the issue. Without this every issue closed as failed would
   * keep one worktree per attempt (dependencies included) for good while nobody is around.
   * Removes the worktrees and branches of `earlierRunIds` that are still failed and come from the
   * same issue; cancelled Runs stay, a human ended them and may still want to look. A removal that
   * fails is recorded on that Run and passed by. Nothing left to remove is fine, so calling it
   * again does no harm.
   *
   * Unlike the removal of superseded attempts this does not hold the repo's merge lock
   * (`withMergeLock`): it is called from the GitHub bridge while other Runs may execute and
   * merge, and is as safe as a removal by hand (`cleanupWorkspace`). It only touches each failed
   * Run's own worktree and branch, never an executing Run's, and git's own locks keep concurrent
   * commands from corrupting the repo; a removal that loses a race for a lock only ends up
   * recorded as `workspace.cleanup_failed`.
   */
  async removeExhaustedAttempts(keptRunId: string, earlierRunIds: string[]): Promise<void> {
    const issue = this.store.getRun(keptRunId).issue;
    if (!issue) return;
    const why = { reason: 'retries_exhausted', keptRun: keptRunId } as const;
    const failed = this.store.issueRunsWithStatus(issue, 'failed');
    const wanted = new Set(earlierRunIds);
    for (const { id: runId } of failed) {
      if (runId === keptRunId || !wanted.has(runId)) continue;
      // Started again by a human while earlier removals ran: no longer a kept failure.
      if (this.store.getRun(runId).status !== 'failed') continue;
      await this.removeKeptWorkspaceOrRecord(runId, why);
    }
  }

  /**
   * What the removals of superseded and exhausted attempts do for an issue, for a local proposal
   * (whose Runs come from no issue), called by the local backlog: once a Run of the proposal
   * completed, the worktrees and branches its failed attempts before it kept are removed
   * (`superseded`); once it used up its attempts, those of every failed attempt but the last
   * (`retries_exhausted`), the attempts before a human started it over included. Which ones is
   * `leftoverWorkspaces`, the rule the sweep goes by too. Cancelled Runs stay: a human ended them
   * and may still want to look. A removal that fails is recorded on that Run and passed by.
   * Nothing left to remove is fine, so calling it again does no harm. Like
   * `removeExhaustedAttempts` it does not hold the merge lock, and is as safe.
   */
  async removeProposalAttempts(proposalId: string): Promise<void> {
    const proposal = this.store.getProposal(proposalId);
    const runs = this.store.proposalRuns(proposalId);
    for (const { runId, why } of leftoverWorkspaces(runs, [], [proposal])) {
      // Started again by a human while earlier removals ran: no longer a kept failure.
      if (this.store.getRun(runId).status !== 'failed') continue;
      await this.removeKeptWorkspaceOrRecord(runId, why);
    }
  }

  /**
   * A human changed the title or body of the issue of `runId` before it merged, so the GitHub
   * bridge terminated it and `newRunId` does the changed requirement from the start: nothing on
   * the old worktree and branch is of use any more, and a human did not end it to look at it.
   * A removal that fails is recorded on the old Run; the new Run is not affected. Called from the
   * bridge while another Run may execute, as safe as `removeExhaustedAttempts`.
   */
  removeGoalChangedWorkspace(runId: string, newRunId: string): Promise<void> {
    return this.removeKeptWorkspaceOrRecord(runId, { reason: 'goal_changed', newRun: newRunId });
  }

  /**
   * Removes again what the removals above leave behind when the Master stopped before them
   * (crashed, restarted for an upgrade, shutting down) or a removal failed: the worktrees and
   * branches `leftoverWorkspaces` names that are still there, each with the reason it would have
   * been removed for. Called after the Runs are recovered at start and then daily, since nothing
   * else would remove them while nobody is around. A Run that already recorded
   * `workspace.cleanup_failed` is tried again; a removal that fails again is recorded again and
   * passed by. Nothing left is fine, so calling it again records nothing more.
   *
   * Like `removeExhaustedAttempts` it does not hold the merge lock: it only touches failed
   * and cancelled Runs' own worktrees and branches, never an executing Run's. Ends after the
   * removal in progress when the engine stops. A call while one is in progress joins it.
   */
  sweepLeftoverWorkspaces(): Promise<void> {
    this.sweeping ??= this.sweepLeftoverWorkspacesNow().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async sweepLeftoverWorkspacesNow(): Promise<void> {
    if (this.stopping) return;
    const events = LEFTOVER_WORKSPACE_EVENTS.flatMap((type) =>
      this.store.listEventsOfType(type, ''),
    );
    // The groups of issues' Runs and of proposals' Runs do not overlap: a proposal's have no issue.
    const runs = [...this.store.issueRuns(), ...this.store.proposalRuns()];
    const leftovers = leftoverWorkspaces(runs, events, this.store.listProposals());
    if (leftovers.length === 0) return;
    // One git call per repo tells which are still there, rather than one per Run.
    const states = await this.inspectWorkspaces(leftovers.map((l) => this.store.getRun(l.runId)));
    for (const { runId, why } of leftovers) {
      if (this.stopping) return;
      const state = states.get(runId);
      if (!state?.worktreeExists && !state?.branchExists) continue;
      // Read right before: the removal would record any other status as a failure.
      const status = this.store.getRun(runId).status;
      if (status !== 'failed' && status !== 'cancelled') continue;
      await this.removeKeptWorkspaceOrRecord(runId, why);
    }
  }

  /**
   * Removes the temporary directories under tmp/ of the Runs not executing now
   * (`leftoverRunTmpDirs`): those a Master stopped before it removed them with their worktrees
   * (crashed, restarted), or could not remove then, and those of the Runs that ended or stopped
   * keeping their worktrees (failed, cancelled, paused, waiting), which would otherwise keep them
   * for good. A Run makes its directory again before it next runs anything in it. The trials'
   * there are theirs to remove. Called with the leftover worktrees: once the Runs are recovered
   * at start, and then daily. Ends early when the engine stops. A directory that cannot be removed
   * does not stop the others: once each has been tried, the call rejects naming those left, which
   * the next sweep tries again. A call while one is in progress joins it.
   */
  sweepLeftoverRunTmpDirs(): Promise<void> {
    this.sweepingTmpDirs ??= this.sweepLeftoverRunTmpDirsNow().finally(() => {
      this.sweepingTmpDirs = undefined;
    });
    return this.sweepingTmpDirs;
  }

  private async sweepLeftoverRunTmpDirsNow(): Promise<void> {
    const root = this.deps.paths.tmpDir;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return; // no Run has made one yet
    }
    const failed: string[] = [];
    for (const name of leftoverRunTmpDirs(names, new Set(this.active.keys()))) {
      // One at a time, so that the Master goes on meanwhile and a stop ends the sweep early.
      await new Promise((resolve) => setImmediate(resolve));
      if (this.stopping) return;
      // Looked at again right before, with nothing in between: a Run that started executing
      // since may be using its directory.
      if (this.active.has(name)) continue;
      const dir = join(root, name);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        failed.push(`${dir}: ${errorMessage(err)}`);
      }
    }
    if (failed.length > 0) throw notRemovedError(failed);
  }

  /**
   * Removes the directories of related repo snapshots under the data directory's related/ that
   * are left over (`leftoverRelatedSnapshots`): those of Runs that ended, which a Master stopped
   * before it removed them (crashed, restarted) or could not remove then, and those of Runs the
   * store does not have. Never one of a Run executing now, nor of one that may go on (queued,
   * paused, blocked, waiting for an approval): its next round reuses them. Called once the Runs
   * are recovered at start, and then daily with the leftover worktrees. Ends early when the engine
   * stops. A directory that cannot be removed does not stop the others: once each has been tried,
   * the call rejects naming those left, which the next sweep tries again. A call while one is in
   * progress joins it.
   */
  sweepLeftoverRelatedSnapshots(): Promise<void> {
    this.sweepingSnapshots ??= this.sweepLeftoverRelatedSnapshotsNow().finally(() => {
      this.sweepingSnapshots = undefined;
    });
    return this.sweepingSnapshots;
  }

  private async sweepLeftoverRelatedSnapshotsNow(): Promise<void> {
    const root = this.deps.paths.relatedDir;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return; // no Run has had a related repo yet
    }
    const statusOf = (runId: string): RunStatus | undefined => {
      try {
        return this.store.getRun(runId).status;
      } catch (err) {
        if (err instanceof NotFoundError) return undefined;
        throw err;
      }
    };
    const failed: string[] = [];
    for (const name of leftoverRelatedSnapshots(names, statusOf)) {
      // One at a time, so that the Master goes on meanwhile and a stop ends the sweep early.
      await new Promise((resolve) => setImmediate(resolve));
      if (this.stopping) return;
      // An ended Run still leaving its drive loop removes its own.
      if (this.active.has(name)) continue;
      const dir = join(root, name);
      try {
        await removeSnapshotDir(dir);
      } catch (err) {
        failed.push(`${dir}: ${errorMessage(err)}`);
      }
    }
    if (failed.length > 0) throw notRemovedError(failed);
  }

  /**
   * Ends the process groups of the services (`serve: true` stages) a Master left running on this
   * machine, having stopped without stopping them (crashed, killed, the machine losing power), by
   * their records in the Runs' directories (`sweepLeftoverServiceGroups`): those of the Runs not
   * executing now, never a group whose id went to other processes since. Each group ended gets a
   * `service.leftover_killed` event ({ runId, stageRunId, pgid, command }) on its Run, or among
   * the Master's events when the Run is no longer there. Called as the engine starts, before any
   * Run executes again, so that a recovered Run's stage round starting its service anew finds
   * none of the old one; then with the leftover worktrees: once the Runs are recovered, and daily.
   * A service in a container is the container sweep's (`Master.sweepServiceContainers`). Ends after
   * the group in progress when the engine stops. A call while one is in progress joins it.
   * Rejects naming the groups still there after the SIGKILL, which the next sweep tries again, or
   * when ps cannot list the processes.
   */
  sweepLeftoverServiceGroups(): Promise<ServiceGroupRecord[]> {
    this.sweepingGroups ??= sweepLeftoverServiceGroups({
      logsDir: this.deps.paths.logsDir,
      executing: (runId) => this.active.has(runId),
      killed: (record) => this.recordLeftoverServiceKilled(record),
      stopped: () => this.stopping,
    }).finally(() => {
      this.sweepingGroups = undefined;
    });
    return this.sweepingGroups;
  }

  /** `service.leftover_killed` for a leftover service's group a sweep ended. */
  private recordLeftoverServiceKilled(record: ServiceGroupRecord): void {
    let runId: string | null = record.runId;
    try {
      this.store.getRun(runId);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
      runId = null;
    }
    this.store.tx(() => {
      this.store.event(runId, 'service.leftover_killed', {
        runId: record.runId,
        stageRunId: record.stageRunId,
        pgid: record.pgid,
        command: record.command,
      });
    });
  }

  /** `removeKeptWorkspace` done automatically: a failure is recorded on the Run, not thrown. */
  private async removeKeptWorkspaceOrRecord(
    runId: string,
    why: Exclude<KeptWorkspaceRemoval, { manual: true }>,
  ): Promise<void> {
    try {
      await this.removeKeptWorkspace(runId, why);
    } catch (err) {
      this.store.tx(() => {
        this.store.event(runId, 'workspace.cleanup_failed', {
          ...why,
          error: errorMessage(err).trim(),
        });
      });
    }
  }

  /**
   * Remove the worktree and branch a failed / cancelled Run kept, recording why in its
   * `workspace.removed` event. Concurrent removals of the same Run (by hand, or as a superseded
   * attempt) share one removal and one event.
   */
  private removeKeptWorkspace(runId: string, why: KeptWorkspaceRemoval): Promise<Run> {
    let pending = this.cleanups.get(runId);
    if (!pending) {
      pending = this.removeKeptWorkspaceNow(runId, why).finally(() => this.cleanups.delete(runId));
      this.cleanups.set(runId, pending);
    }
    return pending;
  }

  private async removeKeptWorkspaceNow(runId: string, why: KeptWorkspaceRemoval): Promise<Run> {
    const run = this.store.getRun(runId);
    if (run.status !== 'failed' && run.status !== 'cancelled') {
      throw new InvalidStateError(
        t({
          zh: `只有失败或已终止的 Run 可以清理工作目录和分支，当前状态是 ${run.status}`,
          en: `Only a failed or cancelled Run's working directory and branch can be cleaned up; this one is ${run.status}`,
        }),
      );
    }
    // A Run that has just failed (budget abort) may still be leaving its drive loop.
    await this.activeOf(runId)?.done;
    // Of no use without the worktree, and there to remove also when the worktree is gone already;
    // not a Run a human started again meanwhile, now using it.
    if (!this.active.has(runId)) this.removeRunTmpDir(runId);
    const before = await this.inspectWorkspace(run);
    if (!before.worktreeExists && !before.branchExists) return run;
    const { path, branch } = before.workspace;
    await removeWorktree(this.store.getRepo(run.repoId).path, path, branch);
    const after = await this.inspectWorkspace(run);
    const left = [
      after.worktreeExists
        ? t({ zh: `工作目录 ${path}`, en: `the working directory ${path}` })
        : null,
      after.branchExists ? t({ zh: `分支 ${branch}`, en: `branch ${branch}` }) : null,
    ].filter((x) => x !== null);
    if (left.length > 0) {
      throw new Error(
        t({
          zh: `没能删除${left.join('和')}（可能被其他程序占用或在别处检出），请手动处理`,
          en: `Could not remove ${left.join(' and ')} (it may be in use by another program or checked out elsewhere); please handle it by hand`,
        }),
      );
    }
    this.store.tx(() => {
      this.store.event(runId, 'workspace.removed', { path, branch, ...why });
    });
    return this.store.getRun(runId);
  }

  /**
   * Where a Run's worktree and branch are and whether they are still there. Until its setup
   * commands pass they exist without being recorded on the Run (an interrupted or failed setup
   * leaves them behind), hence the fallback to where `prepareWorkspace` creates them.
   */
  async inspectWorkspace(run: Run): Promise<RunWorkspaceState> {
    const workspace = this.workspaceOf(run);
    return {
      workspace,
      worktreeExists: existsSync(workspace.path),
      branchExists: await branchExists(this.store.getRepo(run.repoId).path, workspace.branch),
    };
  }

  /**
   * `inspectWorkspace` for many Runs at once (the dashboard's 「工作区」 page): one git call per
   * repo instead of one per Run. Keyed by Run id.
   */
  async inspectWorkspaces(runs: Run[]): Promise<Map<string, RunWorkspaceState>> {
    const branchesByRepo = new Map<string, Promise<Set<string>>>();
    const branchesOf = (repoId: string) => {
      let branches = branchesByRepo.get(repoId);
      if (!branches) {
        branches = listBranches(this.store.getRepo(repoId).path);
        branchesByRepo.set(repoId, branches);
      }
      return branches;
    };
    const states = new Map<string, RunWorkspaceState>();
    for (const run of runs) {
      const workspace = this.workspaceOf(run);
      states.set(run.id, {
        workspace,
        worktreeExists: existsSync(workspace.path),
        branchExists: (await branchesOf(run.repoId)).has(workspace.branch),
      });
    }
    return states;
  }

  /** The Run's worktree and branch: as recorded, else where `prepareWorkspace` creates them. */
  /**
   * Remove the files at `paths`, secret files of the repo `repoId` a human just deleted, from the
   * worktrees of its Runs where git does not track them (`removeUntrackedRepoFiles`). Left there,
   * they would no longer be kept out of the Runs' commits: the next `git add -A` would commit
   * them. A worktree they cannot be removed from is warned about in the Master's log, by the
   * paths only. Never rejects.
   */
  async removeDeletedRepoFiles(repoId: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    for (const run of this.store.listRuns({ repoId })) {
      const { path } = this.workspaceOf(run);
      if (!existsSync(path)) continue;
      try {
        await removeUntrackedRepoFiles(path, paths);
      } catch (err) {
        console.warn(
          t({
            zh: `[仓库私密文件] 没能从工作目录 ${path} 删掉已经删除登记的 ${joinList(paths)}：${errorMessage(err)}`,
            en: `[repo files] Could not remove ${joinList(paths)}, no longer registered, from the worktree ${path}: ${errorMessage(err)}`,
          }),
        );
      }
    }
  }

  private workspaceOf(run: Run): { path: string; branch: string } {
    const fresh = this.newWorkspace(run.id);
    return { path: run.worktreePath ?? fresh.path, branch: run.branch ?? fresh.branch };
  }

  /** The worktree and branch `prepareWorkspace` creates for a Run. */
  private newWorkspace(runId: string): { path: string; branch: string } {
    return { path: join(this.deps.paths.worktreesDir, runId), branch: `ares1/${runId}` };
  }

  // =========================================================================
  // Drive loop
  // =========================================================================

  private async drive(runId: string, signal: AbortSignal): Promise<void> {
    try {
      if (!(await this.checkWorkspace(runId, signal))) return;
      // What the repo's secret files are now, also for a worktree made before they were
      // registered or changed.
      const started = this.store.getRun(runId);
      if (started.worktreePath && existsSync(started.worktreePath)) {
        await this.writeSecretFiles(started, started.worktreePath);
        this.checkAbort(signal);
      }
      while (!signal.aborted) {
        const run = this.store.getRun(runId);
        if (run.status !== 'running') return;
        await this.step(run, signal);
      }
    } catch (err) {
      if (signal.aborted || err instanceof Aborted) return;
      const current = this.store.getRun(runId);
      if (current.status !== 'running') return;
      // Found before any agent started: nothing to stop, and no retry would find it either.
      if (err instanceof MergeCommitMissing) return this.failRun(runId, err.message);
      await this.internalError(runId, err, signal);
    }
  }

  /**
   * Something failed inside the Master while it drove the Run (a git lock, a command that could
   * not start). That is mostly passing or due to the environment, so the Run ends as failed
   * instead of waiting for a human: a Run from an issue is redone in a fresh worktree, and once its
   * attempts are used up the issue is closed with the reasons. Whatever was executing is ended
   * first, its executions recorded as interrupted, so that no task or attempt is left running; the
   * worktree is kept as it is, for inspection.
   *
   * Unless the error says a disk is full (`fullDiskError`): no fault of the Run's, which a redo
   * would not fix either, so it goes back to the queue instead (`requeueOnFullDisk`, step
   * internal), to wait for room when a disk is low. What was in progress is put back first, as a
   * pause does (`discardInFlight`): the task back to the commit it started on and pending again,
   * its session dropped and no rework counted, a merge stage's unchecked sync given up; going on
   * does that task again. With no worktree recorded yet (making it or the setup failed), nothing
   * is put back: setup removes what it left and starts over. When putting back fails as well (git
   * may, the disk still full), or once the Run went back for a full disk `MAX_ENOSPC_REQUEUES`
   * times in a row, it ends as failed all the same, its error then saying how many times.
   */
  private async internalError(runId: string, err: unknown, signal: AbortSignal): Promise<void> {
    const reason = errorMessage(err).trim();
    const what = t({ zh: `Master 内部错误：${reason}`, en: `Master internal error: ${reason}` });
    const running = this.store.listRunAttempts(runId, 'running');
    for (const attempt of running) {
      // The error may have come while the agent was still running.
      await this.killOrphan(attempt).catch(() => {});
    }
    this.store.tx(() => {
      for (const attempt of running) {
        this.store.updateAttempt(attempt.id, {
          status: 'interrupted',
          error: what,
          endedAt: nowIso(),
        });
      }
    });
    // Paused or cancelled while the agent was being stopped: that takes the Run over.
    if (signal.aborted || this.store.getRun(runId).status !== 'running') return;
    let fullDiskInARow: number | null = null;
    if (fullDiskError(err)) {
      const run = this.store.getRun(runId);
      try {
        const requeue = await this.requeueOnFullDisk(run, 'internal', signal, {
          ...(run.worktreePath ? { undo: () => this.discardInFlight(run) } : {}),
        });
        if (requeue.requeued) return;
        fullDiskInARow = requeue.inARow;
      } catch (undoErr) {
        if (signal.aborted || undoErr instanceof Aborted) return;
        // Putting back what was in progress failed too: the Run ends as it would have.
      }
    }
    this.store.tx(() => {
      const run = this.store.getRun(runId);
      if (signal.aborted || run.status !== 'running') return;
      // Before the setup commands pass, the Run has no worktree recorded to speak of.
      const kept = run.worktreePath
        ? t({
            zh: '\nRun 结束，工作目录和分支已保留。',
            en: '\nThe Run ended; the working directory and branch are kept.',
          })
        : t({ zh: '\nRun 结束。', en: '\nThe Run ended.' });
      const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
      this.failRun(runId, what + kept + limit);
    });
  }

  private checkAbort(signal: AbortSignal): void {
    if (signal.aborted) throw new Aborted();
  }

  private async step(run: Run, signal: AbortSignal): Promise<void> {
    if (!run.worktreePath) return this.prepareWorkspace(run, signal);
    if (!run.currentStageRunId) {
      const first = run.template.stages[0];
      if (!first) throw new Error(t({ zh: '模板没有阶段', en: 'The template has no stages' }));
      this.startStage(run, first.id, null);
      return;
    }
    const sr = this.store.getStageRun(run.currentStageRunId);
    const eff = effectiveStage(run.template, sr.stageId, run.overrides);
    switch (sr.status) {
      case 'pending':
        return this.beginStage(run, sr, eff);
      case 'executing':
        if (eff.def.kind === 'merge') return this.executeMerge(run, sr, eff, signal);
        if (eff.def.kind === 'command') return this.executeCommandStage(run, sr, eff, signal);
        return this.executeTasks(run, sr, eff, signal);
      case 'waiting_approval':
        return this.afterApproval(run, sr, eff);
      case 'passed':
        if (eff.def.kind === 'assess' && this.yieldToConflict(run, sr)) return;
        if (eff.def.kind === 'merge' && this.cfg.master.concurrency.per_repo > 1) {
          // Past its merge, the Run holds back no Run that overlaps it any more (`conflictWith`).
          setImmediate(() => this.kick());
        }
        return this.advance(run, sr, signal);
      case 'failed':
        return this.rollback(run, sr);
    }
  }

  /**
   * Create the Run's worktree + branch from the target branch and run setup commands. A setup
   * command that fails for the environment blocks the Run (`environment`) without recording the
   * worktree, so that going on starts over here. One whose output says a disk is full
   * (`outOfDiskSpace`) sends the Run back to the queue (`requeueOnFullDisk`), its worktree and
   * branch removed and none recorded, so that it starts over here too, once there is room; unless
   * it went back for that `MAX_ENOSPC_REQUEUES` times in a row, when it goes on as any failure,
   * its error saying so. One that fails otherwise is rechecked on the
   * base commit first (`recheckBaseline`): when the target branch fails it by itself, the Run goes
   * back to the queue to wait for the fix (`waitForTargetAfterSetup`), else it fails; a Run that
   * fixes the target branch (`fixesTarget`) fails without a recheck. Creating the
   * worktree holds the repo's merge lock (`withMergeLock`); the setup commands run in the Run's
   * own worktree without it.
   */
  private async prepareWorkspace(run: Run, signal: AbortSignal): Promise<void> {
    // No worktree or setup for a merge of GitHub's commit the target branch has by now.
    if (await this.skipMergedRemote(run, null, signal)) return;
    const repo = this.store.getRepo(run.repoId);
    // A container's commands need no node of this machine's.
    if (repo.setupCommands.length > 0 && !repo.container && this.blockOnMissingNode(run)) return;
    const { path, branch } = this.newWorkspace(run.id);
    const base = await this.withMergeLock(run, signal, async () => {
      await removeWorktree(repo.path, path, branch); // leftovers of an interrupted attempt
      const head = await revParse(repo.path, repo.targetBranch);
      await addWorktree(repo.path, path, branch, head);
      return head;
    });
    this.checkAbort(signal);
    this.store.event(run.id, 'workspace.created', { path, branch, base });
    // Before the setup commands, which may need them.
    await this.writeSecretFiles(run, path);
    this.checkAbort(signal);

    if (repo.setupCommands.length > 0) {
      const runEnv = this.runEnv(run);
      const results = await runCommands(repo.setupCommands, path, {
        timeoutMs: this.commandTimeoutMs(),
        logPath: join(this.runLogDir(run.id), 'setup.log'),
        ...commandOptions(runEnv),
        signal,
      });
      this.checkAbort(signal);
      for (const r of results) {
        this.store.addCheck({
          runId: run.id,
          stageRunId: null,
          attemptId: null,
          kind: 'command',
          name: t({ zh: `准备：${r.command}`, en: `Setup: ${r.command}` }),
          passed: r.passed,
          detail: r.outputTail,
        });
      }
      const failed = results.find((r) => !r.passed);
      const missing = environmentBlock(failed, runEnv.env);
      if (failed && missing) return this.blockOnEnvironment(run, failed.command, missing, 'setup');
      // A full disk is no fault of the code either: back to the queue, the worktree just made
      // removed, to make it again once there is room. At the limit, as any failure.
      let fullDiskInARow: number | null = null;
      if (failed && outOfDiskSpace(failed.outputTail)) {
        const requeue = await this.requeueOnFullDisk(run, 'setup', signal, {
          undo: () =>
            this.withMergeLock(run, signal, () => removeWorktree(repo.path, path, branch)),
          patch: { worktreePath: null, branch: null, baseCommit: null, headCommit: null },
        });
        if (requeue.requeued) return;
        fullDiskInARow = requeue.inARow;
      }
      if (failed) {
        // Whether the target branch fails it by itself. A pause or cancel takes over at once;
        // the recheck goes on and records what it found all the same. Not for a Run that fixes
        // the target branch: it would wait for itself.
        if (!run.fixesTarget) {
          const recheck = this.recheckBaseline(run, 'setup', base, failed.command);
          await untilAborted(recheck, signal);
          this.checkAbort(signal);
          if ((await recheck) === 'broken') {
            const workspace = { path, branch, base };
            return this.waitForTargetAfterSetup(run, repo, workspace, failed.command, signal);
          }
        }
        // Mostly passing or due to the environment (a registry down, a flaky install): end the
        // Run instead of waiting for a human, so that a Run from an issue is redone in a fresh
        // worktree. The workspace is recorded to be kept and shown like any failed Run's.
        const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
        this.store.tx(() => {
          this.store.updateRun(run.id, {
            branch,
            worktreePath: path,
            baseCommit: base,
            headCommit: base,
          });
          this.failRun(
            run.id,
            t({
              zh: `${formatCommandFailure(failed, 'setup')}\nRun 结束，工作目录和分支已保留。${limit}`,
              en: `${formatCommandFailure(failed, 'setup')}\nThe Run ended; the working directory and branch are kept.${limit}`,
            }),
          );
        });
        return;
      }
    }
    this.store.updateRun(run.id, {
      branch,
      worktreePath: path,
      baseCommit: base,
      headCommit: base,
    });
  }

  /**
   * The setup command `command` failed in the Run's new worktree (`workspace`, made from `base`),
   * and the recheck found the target branch failing it by itself: whatever the Run did would
   * fail the same way, so it does not fail, which would spend one of its requirement's attempts
   * and put its issue or proposal in the redo's wait. Its worktree and branch are removed instead
   * and none recorded, as for a retry of a setup that failed (`setup_failed`), and it goes back to
   * the head of the queue, recording that it waits for the branch to be fixed
   * (`run.waiting_target`, `targetWaitFor`), so that `kick` passes it by until the fix and
   * records the wait no second time. When the branch is no longer broken (found fixed on a later
   * commit meanwhile), `kick` finds nothing to wait for, and the Run starts again from the
   * branch's head at once.
   */
  private async waitForTargetAfterSetup(
    run: Run,
    repo: Repo,
    workspace: { path: string; branch: string; base: string },
    command: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.withMergeLock(run, signal, () =>
      removeWorktree(repo.path, workspace.path, workspace.branch),
    );
    this.checkAbort(signal);
    this.store.tx(() => {
      this.store.updateRun(run.id, {
        worktreePath: null,
        branch: null,
        baseCommit: null,
        headCommit: null,
      });
      const wait = this.targetWaitFor(repo, 'setup', workspace.base, command);
      // Before the status changes: a listener of its event may kick, which must find the wait
      // recorded already.
      this.store.event(run.id, TARGET_WAIT_EVENT, { ...wait });
      this.setStatus(run.id, 'queued', { queuePos: this.store.queueHead() });
    });
  }

  /**
   * A step of the Run (`step`) failed for a full disk (`outOfDiskSpace`): no fault of its code,
   * which neither rework nor a redo would fix, so the Run neither fails nor is sent back to an
   * agent, which would spend its reworks or one of its requirement's attempts and put its issue or
   * proposal in the redo's wait. It goes back to the head of the queue instead, to do the step
   * again, as a Run blocked on the environment goes on: `undo` first puts back what the step began
   * (its worktree, say), then the disks are looked at now (`checkDisks`), recording one found low.
   * With a disk low, the Run records `run.waiting_disk` with `reason` enospc and the step, before
   * its status changes so that `kick`, which a listener of the status event may run, finds the
   * wait recorded and records it no second time (`waitsForRoom`); it then waits for room like any
   * queued Run (`waitsForDisk`). With none low (a temporary file filled the disk a moment, say),
   * it records `run.requeued_enospc` and starts again at once. `patch` changes the Run with its
   * status. Not once it went back for a full disk `MAX_ENOSPC_REQUEUES` times in a row
   * (`enospcRequeuesInARow`): a failure taken for a full disk by mistake must not keep it going
   * round, so nothing is undone, and the caller goes on as for any failure, its error ending with
   * `enospcLimitNote`. Nor, for a verify command (`fullDiskNeedsLowDisk`), when the look, made
   * before anything is undone, finds no disk low: its output only said a disk was full (a test's
   * name, say), so nothing is undone either, and the caller goes on as for any failure, without
   * that note. A Run paused or cancelled meanwhile is left to that.
   */
  private async requeueOnFullDisk(
    run: Run,
    step: EnospcStep,
    signal: AbortSignal,
    opts: { undo?: () => Promise<unknown>; patch?: Partial<Run> } = {},
  ): Promise<FullDiskRequeue> {
    const inARow = enospcRequeuesInARow(this.store.listEvents(run.id));
    if (inARow >= MAX_ENOSPC_REQUEUES) return { requeued: false, inARow };
    const needsLow = fullDiskNeedsLowDisk(step);
    if (needsLow) {
      await this.deps.checkDisks?.();
      this.checkAbort(signal);
      if (this.lowDisksNow().length === 0) return { requeued: false, inARow: null };
    }
    if (opts.undo) {
      await opts.undo();
      this.checkAbort(signal);
    }
    if (!needsLow) {
      await this.deps.checkDisks?.();
      this.checkAbort(signal);
    }
    this.store.tx(() => {
      if (this.store.getRun(run.id).status !== 'running') return;
      const wait = diskWaitOf(this.lowDisksNow());
      if (wait) {
        const data: DiskWaitEventData = { ...wait, reason: ENOSPC_REASON, step };
        this.store.event(run.id, DISK_WAIT_EVENT, { ...data });
      } else {
        const data: EnospcRequeueEventData = { reason: ENOSPC_REASON, step };
        this.store.event(run.id, ENOSPC_REQUEUE_EVENT, { ...data });
      }
      this.setStatus(run.id, 'queued', {
        ...opts.patch,
        queuePos: this.store.queueHead(),
        blocked: null,
      });
    });
    this.limitWaits.delete(run.id);
    return { requeued: true };
  }

  /**
   * What a Run that goes back to the queue to wait for `repo`'s target branch to be fixed records
   * (`run.waiting_target`), its `phase` command `command` having failed on the target commit
   * `commit` as on the branch by itself: what the branch is broken by, as `targetBranchHealth`
   * says now. When the branch is no longer broken (found fixed on a later commit than `commit`
   * meanwhile, `fixedSince`), that commit and command without a time: `kick` finds nothing to
   * wait for then, and the Run goes on at once, with the fix.
   */
  private targetWaitFor(
    repo: Pick<Repo, 'name'>,
    phase: RecheckPhase,
    commit: string,
    command: string,
  ): Omit<TargetWaitEventData, 'since'> & { since?: string } {
    const health = this.targetHealth(repo.name);
    if (health.status !== 'broken') return { repo: repo.name, commit, phase, command };
    return {
      repo: repo.name,
      commit: health.commit,
      phase: health.phase,
      command: health.command,
      since: health.since,
    };
  }

  /**
   * Whether the target branch of the repo named `repoName` is broken by itself now: by its
   * `repo.target_broken` and `repo.target_fixed` (`targetBranchHealth`), read from the store.
   */
  private targetHealth(repoName: string, events = this.targetHealthEvents()): TargetHealth {
    return targetBranchHealth(events, repoName);
  }

  /** Every repo's `repo.target_broken` and `repo.target_fixed` (`TARGET_HEALTH_EVENTS`). */
  private targetHealthEvents(): EventRow[] {
    return TARGET_HEALTH_EVENTS.flatMap((type) => this.store.listEventsOfType(type, ''));
  }

  /**
   * Whether the target branch of `repo` was found fixed (`repo.target_fixed`, the latest of its
   * health events) on a later commit than `commit`, one still on the branch: a Run that started
   * from `commit` before that failed on what was fixed since, and its recheck says nothing of the
   * branch now. False when git cannot tell.
   */
  private async fixedSince(repo: Repo, commit: string): Promise<boolean> {
    const events = this.targetHealthEvents();
    if (this.targetHealth(repo.name, events).status !== 'ok') return false;
    let fixedOn: string | undefined;
    let latest = -1;
    for (const e of events) {
      if (e.type !== 'repo.target_fixed' || e.id <= latest || e.data.repo !== repo.name) continue;
      if (typeof e.data.commit !== 'string') continue;
      fixedOn = e.data.commit;
      latest = e.id;
    }
    if (!fixedOn || fixedOn === commit) return false;
    try {
      const head = await revParse(repo.path, repo.targetBranch);
      return (
        (await isAncestor(repo.path, commit, fixedOn)) &&
        (await isAncestor(repo.path, fixedOn, head))
      );
    } catch {
      return false;
    }
  }

  /**
   * `command`, which failed in `run` for its code and not for the environment (a setup command,
   * `phase` 'setup', or a task's verify command, 'verify'), runs again on `commit`, the commit of
   * the target branch the Run's work is based on (`targetBaseline`), in a clean worktree of it
   * (`rechecks`), to tell whether the target branch is broken by itself. Resolves to what it
   * concluded (`BaselineVerdict`); the recheck goes on and records what it found however long the
   * Run waits for it, so that a Run paused meanwhile leaves it to finish.
   *
   * broken: it fails there as well, and `repo.target_broken` is recorded (`recordTargetBroken`);
   * also when the repo is known broken on that commit by that command already
   * (`targetBranchHealth`), which is not rechecked then, so that a Master that restarted does not
   * recheck it; and when the branch was found fixed on a later commit while the Run went on from
   * the broken one (`fixedSince`), which records nothing: the Run waits, and finding the branch
   * fixed, starts again from its head at once. passed: it passed there (the rechecks keep that),
   * nothing recorded. undecided: the recheck cannot tell (`BaselineRecheckUndecided`, warned of
   * unless the Master stopped it), something else went wrong (warned of), or the Master stops;
   * nothing recorded. Never rejects. Always undecided when rechecks are turned off
   * (`recheckBaseline` of the deps).
   */
  private recheckBaseline(
    run: Pick<Run, 'id' | 'repoId'>,
    phase: RecheckPhase,
    commit: string,
    command: string,
  ): Promise<BaselineVerdict> {
    if (this.deps.recheckBaseline === false) return Promise.resolve('undecided');
    const check = this.recheckBaselineNow(run.repoId, phase, commit, command)
      .catch((err: unknown): BaselineVerdict => {
        console.warn(
          t({
            zh: `[复核] Run ${run.id} 失败的命令 \`${command}\` 没能在基线提交 ${commit} 上复核：${errorMessage(err)}`,
            en: `[recheck] The command \`${command}\` that failed in Run ${run.id} could not be rechecked on its base commit ${commit}: ${errorMessage(err)}`,
          }),
        );
        return 'undecided';
      })
      .finally(() => this.targetChecks.delete(check));
    this.targetChecks.add(check);
    return check;
  }

  private async recheckBaselineNow(
    repoId: string,
    phase: RecheckPhase,
    commit: string,
    command: string,
  ): Promise<BaselineVerdict> {
    if (this.stopping) return 'undecided';
    const repo = this.store.findRepo(repoId);
    if (!repo) return 'undecided';
    const known = this.targetHealth(repo.name);
    if (known.status === 'broken' && known.commit === commit && known.command === command) {
      return 'broken';
    }
    let result: BaselineRecheckResult;
    try {
      result = await this.rechecks.recheck(repo, { commit, phase, command });
    } catch (err) {
      // Cut short by the Master stopping: that tells nothing.
      if (err instanceof BaselineRecheckUndecided && err.reason === 'stopped') return 'undecided';
      throw err;
    }
    if (this.stopping) return 'undecided';
    if (result.passed) return 'passed';
    if (await this.fixedSince(repo, commit)) return 'broken';
    if (this.stopping) return 'undecided';
    this.recordTargetBroken(repoId, commit, result);
    return 'broken';
  }

  /**
   * Records `repo.target_broken`: `result`, the recheck of a Run's failed command on `commit`, the
   * Run's base commit, failed there too. With the phase, the command and the end of the output of
   * the command that failed there, which may be a setup command run before the verify command.
   * The output is masked with what the repo has now, then cut (`targetBrokenTail`). Not recorded
   * when the repo has been removed meanwhile, nor when it is known broken by that command already,
   * whichever commit that was found on. Known broken by another command, it is recorded with
   * `repeated: true`: the same time broken, which a human was told of already
   * (`recordTargetBrokenFound`).
   */
  private recordTargetBroken(repoId: string, commit: string, result: BaselineRecheckResult): void {
    const repo = this.store.findRepo(repoId);
    if (!repo) return;
    // Masked before it is cut, or part of a value would be left.
    const outputTail = targetBrokenTail(
      maskSecrets(result.outputTail, this.runSecrets({ repoId })),
    );
    const { phase, command } = result;
    this.recordTargetBrokenFound({ repo: repo.name, commit, phase, command, outputTail });
  }

  /**
   * Records `repo.target_broken` for the bridge: the CI checks of the target branch of the repo
   * named `repoName` failed on its code host, `data` as `targetCiHealthChange` gave it (phase ci;
   * its output masked and cut already) from the repo's health read then. The repo's health is read
   * again in the transaction that records it, by the same rules (`targetBrokenToRecord`), so that
   * what changed meanwhile is not recorded over: broken by those checks already, by a setup or
   * verify command (only its rerun here ends that time broken), or phase ci recorded on that
   * commit once already, records nothing; broken in phase ci by other checks, `repeated: true`.
   * Then the queue moves, as after a Run's recheck. Returns whether it recorded it; false,
   * recording nothing, for data of another phase or repo, a repo not registered (removed
   * meanwhile), and once the Master stops.
   */
  recordTargetBrokenFromCi(repoName: string, data: TargetBrokenEventData): boolean {
    if (this.stopping || data.phase !== 'ci') return false;
    const repo = this.store.findRepo(repoName);
    if (!repo || repo.name !== data.repo) return false;
    const { commit, phase, command, outputTail } = data;
    return this.recordTargetBrokenFound({
      repo: repo.name,
      commit,
      phase,
      command,
      outputTail,
      ...targetCiDetails(data),
    });
  }

  /**
   * Records `repo.target_broken` of `found` (`targetBrokenToRecord`, the repo's health read in the
   * same transaction), then moves the queue. Returns whether it recorded it.
   */
  private recordTargetBrokenFound(found: Omit<TargetBrokenEventData, 'repeated'>): boolean {
    const recorded = this.store.tx(() => {
      const data = targetBrokenToRecord(this.targetHealthEvents(), found);
      if (data) this.store.event(null, 'repo.target_broken', { ...data });
      return data !== null;
    });
    // From now on, whether the branch moves on to a commit that fixes it (none for phase ci: its
    // CI on the code host tells).
    this.scheduleTargetHealthCheck();
    // The queued Runs of the repo record their wait for the fix now (`waitsForTarget`), not only
    // once something else moves the queue.
    this.kick();
    return recorded;
  }

  /**
   * Whether the target branches broken by themselves have been fixed. For each registered repo
   * whose target branch is broken (`targetBranchHealth`), once the branch has moved on (a Run's
   * merge, a pull, a pull request merged on the platform: whatever moved it), the command that
   * broke it runs again on the branch's new head (`rechecks`: all setup commands, then a verify
   * command when they passed). When it passes there, `repo.target_fixed` is recorded with that
   * head and the time the branch was found broken. When it fails there still, nothing is recorded
   * (the repo stays broken as it was found) and that head is not rechecked for it again. Not
   * rechecked on the commit it was found broken on, nor while the work switch is off; switching
   * it on checks again. A repo broken by the CI on its code host (phase ci) is passed by: nothing
   * runs on this machine for it, its CI passing on a newer commit tells it fixed. While some repo
   * stays broken by a command, it checks again every `TARGET_HEALTH_CHECK_MS`. One check at a
   * time: a call during a check runs after it. Returns the names of the repos found fixed. Never
   * rejects.
   */
  checkTargetHealth(): Promise<string[]> {
    const check = this.healthCheck.then(() => this.recheckTargetHealth());
    this.healthCheck = check;
    return check;
  }

  /** `checkTargetHealth` itself; never rejects, so that a timer can start it. */
  private async recheckTargetHealth(): Promise<string[]> {
    clearTimeout(this.healthTimer);
    this.healthTimer = undefined;
    const fixed: string[] = [];
    try {
      for (const repo of this.store.listRepos()) {
        if (this.stopping || !this.store.working) break;
        if (await this.recheckTargetOf(repo)) fixed.push(repo.name);
      }
      // Forget the repos removed meanwhile.
      const ids = new Set(this.store.listRepos().map((r) => r.id));
      for (const id of this.healthChecked.keys()) if (!ids.has(id)) this.healthChecked.delete(id);
      this.scheduleTargetHealthCheck();
    } catch {
      // The store failed (e.g. the Master is shutting down): the next Master checks again.
    }
    return fixed;
  }

  /**
   * `checkTargetHealth` of one repo: whether its target branch was found fixed now. A recheck
   * that cannot tell (`BaselineRecheckUndecided`: a program missing, the worktree not made, ...)
   * is warned of once, and runs again at the next check. Throws only when the store fails.
   */
  private async recheckTargetOf(repo: Repo): Promise<boolean> {
    const health = this.targetHealth(repo.name);
    if (health.status !== 'broken') {
      this.healthChecked.delete(repo.id);
      return false;
    }
    // Broken by the code host's CI: whether it is fixed is for that CI to say on a newer commit,
    // which the bridge follows; nothing runs here. A time broken with a setup or verify command in
    // it is never in phase ci (`targetBrokenToRecord`), so its command is rerun here to its end.
    if (health.phase === 'ci') return false;
    // When git cannot read the branch (gone, or the repo moved), the next check tries again.
    const head = await revParse(repo.path, repo.targetBranch).catch(() => null);
    if (this.stopping || !head || head === health.commit) return false;
    const { phase, command } = health;
    // What was found broken, and on which head it is rechecked: the repo found broken otherwise
    // since is rechecked anew, on the same head too.
    const key = JSON.stringify([health.since, health.commit, phase, command, head]);
    const last = this.healthChecked.get(repo.id);
    if (last?.key === key && last.told) return false;
    let result: BaselineRecheckResult;
    try {
      result = await this.rechecks.recheck(repo, { commit: head, phase, command });
    } catch (err) {
      if (this.stopping) return false;
      if (last?.key !== key) {
        console.warn(
          t({
            zh: `[复核] 仓库 ${repo.name} 的目标分支 ${repo.targetBranch} 坏着，没能在它新的头提交 ${head} 上复跑 \`${command}\`，之后的检查会再试：${errorMessage(err)}`,
            en: `[recheck] Repo ${repo.name}'s target branch ${repo.targetBranch} is broken, and \`${command}\` could not run again on its new head ${head}; the next checks will try again: ${errorMessage(err)}`,
          }),
        );
      }
      this.healthChecked.set(repo.id, { key, told: false });
      return false;
    }
    if (this.stopping) return false;
    this.healthChecked.set(repo.id, { key, told: true });
    // Still broken on the new head: as it was found, nothing more to record.
    if (!result.passed) return false;
    return this.endTargetBroken(repo, head, health);
  }

  /**
   * Records `repo.target_fixed` for the bridge: the CI of the target branch of the repo named
   * `repoName` passed on its code host on `commit`, a newer head than the one it was found broken
   * on, ending the time broken in phase ci that `broken` says (`targetCiHealthChange`, the repo's
   * health read then). As a fix found on this machine (`endTargetBroken`): not recorded when the
   * repo's health changed meanwhile, the fixing Runs no longer needed are cancelled, then the queue
   * moves. Resolves to whether it recorded it; false, recording nothing, when `broken` is not of
   * phase ci or was found on `commit` itself, for a repo not registered (removed meanwhile), and
   * once the Master stops. Rejects only when the store fails.
   */
  async recordTargetFixedFromCi(
    repoName: string,
    commit: string,
    broken: Extract<TargetHealth, { status: 'broken' }>,
  ): Promise<boolean> {
    if (this.stopping || broken.phase !== 'ci' || broken.commit === commit) return false;
    const repo = this.store.findRepo(repoName);
    if (!repo) return false;
    return this.endTargetBroken(repo, commit, broken);
  }

  /**
   * Ends the time broken `broken` says with `repo.target_fixed` on `commit` (`recordTargetFixed`,
   * nothing when the repo's health changed meanwhile), cancels the fixing Runs no longer needed
   * (`cancelTargetRepairs`) and moves the queue. Returns whether it recorded it.
   */
  private async endTargetBroken(
    repo: Repo,
    commit: string,
    broken: Extract<TargetHealth, { status: 'broken' }>,
  ): Promise<boolean> {
    const fixed = this.recordTargetFixed(repo, commit, broken);
    if (!fixed) return false;
    try {
      // Before the queue moves: a fixing Run no longer needed does not start for nothing.
      await this.cancelTargetRepairs(fixed.data, fixed.fixing);
    } finally {
      // Outside the transaction: the Runs that start see the fix committed.
      this.kick();
    }
    return true;
  }

  /**
   * Records `repo.target_fixed`: the command that broke `repo`'s target branch, as `broken` says
   * (read by `checkTargetHealth` before it rechecked, or by the bridge before it read the CI on
   * the code host), passed on `commit`, the branch's new head (for phase ci, its CI passed there),
   * with when it was first found broken (`targetBrokenStart`), whatever other commands were found
   * failing since, the phase it was broken in (`broken.phase`, which its notification goes by),
   * and how many queued Runs of the repo were waiting for it (`targetWaiting`: those waiting for
   * room on the disks too).
   * Not recorded when the repo's health changed meanwhile: found fixed already, or broken
   * otherwise since (a Run's recheck recorded another `repo.target_broken`), of which the recheck
   * says nothing. Returns what it recorded and the repo's unfinished Runs that fix its target
   * branch then (`Run.fixesTarget`), all of them for the time broken it ends or an earlier one;
   * null when nothing was recorded. Once it is, the caller cancels those no longer needed
   * (`cancelTargetRepairs`) and moves the queue: the Runs of the repo that waited for the fix
   * (`waitsForTarget`) go on.
   */
  private recordTargetFixed(
    repo: Repo,
    commit: string,
    broken: Extract<TargetHealth, { status: 'broken' }>,
  ): { data: TargetFixedEventData; fixing: string[] } | null {
    return this.store.tx(() => {
      const events = this.targetHealthEvents();
      const now = this.targetHealth(repo.name, events);
      if (
        now.status !== 'broken' ||
        now.since !== broken.since ||
        now.commit !== broken.commit ||
        now.phase !== broken.phase ||
        now.command !== broken.command
      ) {
        return null;
      }
      // Since it was first found broken, through the other commands found failing meanwhile.
      const brokenAt = targetBrokenStart(events, repo.name) ?? broken.since;
      // The Runs that go on with the fix: those waiting for it, as the dashboard says they do.
      const waiting = this.store
        .queuedRuns()
        .filter((r) => r.repoId === repo.id && this.targetWaiting(r) !== null).length;
      const data: TargetFixedEventData = {
        repo: repo.name,
        commit,
        brokenAt,
        phase: broken.phase,
        // Broken by the CI on a code host, the one its notification names as passing.
        ...(broken.platform === undefined ? {} : { platform: broken.platform }),
        waiting,
      };
      this.store.event(null, 'repo.target_fixed', { ...data });
      const fixing = this.store
        .listRuns({ repoId: repo.id })
        .filter((r) => r.fixesTarget && !FINISHED_RUN_STATUSES.includes(r.status))
        // The queued first: cancelling an executing one frees its room, which a queued one would
        // take only to be cancelled next.
        .sort((a, b) => Number(a.status !== 'queued') - Number(b.status !== 'queued'))
        .map((r) => r.id);
      return { data, fixing };
    });
  }

  /**
   * Once the target branch was found fixed (`fixed`, the `repo.target_fixed` just recorded),
   * cancel the Runs among `runIds`, those of the repo that fixed it when it was recorded, that are
   * no longer needed (`cancelTargetRepair`): something else fixed it. Those waiting for their pull
   * request (deliver: pr) are left to the bridge, which tells whether it was merged on the code
   * host; their issues and proposals, to their source of requirements, which closes them. A Run
   * that cannot be cancelled is passed by (warned of): its source looks at it again.
   */
  private async cancelTargetRepairs(fixed: TargetFixedEventData, runIds: string[]): Promise<void> {
    for (const runId of runIds) {
      if (this.stopping) return;
      try {
        await this.cancelTargetRepair(runId, fixed);
      } catch (err) {
        console.warn(
          t({
            zh: `[复核] 目标分支已修好，但没能取消不再需要的修复 Run ${runId}：${errorMessage(err)}`,
            en: `[recheck] The target branch is fixed, but the fixing Run ${runId}, no longer needed, could not be cancelled: ${errorMessage(err)}`,
          }),
        );
      }
    }
  }

  /**
   * How far `run`, a Run that fixes its repo's target branch, got (`TargetRepairRunState`), for
   * whether it is still needed (`targetRepairObsolete`): its status, whether it is past its merge
   * stage or merging now, and whether its own commits (its head, being past its base) are in
   * `fixedOn`, the commit the target branch was found fixed on (null when that is not known: they
   * are not). False when git cannot tell.
   */
  async targetRepairRunState(run: Run, fixedOn: string | null): Promise<TargetRepairRunState> {
    const repo = this.store.findRepo(run.repoId);
    const head = run.headCommit;
    const inFix =
      repo !== undefined &&
      fixedOn !== null &&
      head !== null &&
      head !== run.baseCommit &&
      (await isAncestor(repo.path, head, fixedOn).catch(() => false));
    return { ...this.targetRepairStage(this.store.getRun(run.id)), inFix };
  }

  /** `targetRepairRunState` but `inFix`, read from the store as the Run is now. */
  private targetRepairStage(run: Run): Omit<TargetRepairRunState, 'inFix'> {
    return { status: run.status, merged: this.pastMerge(run), merging: this.mergingNow(run) };
  }

  /**
   * Whether the Run is merging into its target branch this moment: it runs, and its current stage
   * is its merge stage, executing.
   */
  private mergingNow(run: Run): boolean {
    if (run.status !== 'running' || !run.currentStageRunId) return false;
    const sr = this.store.getStageRun(run.currentStageRunId);
    return sr.stageId === mergeStageId(run) && sr.status === 'executing';
  }

  /**
   * Cancel `runId`, a Run that fixes its repo's target branch (`Run.fixesTarget`), as no longer
   * needed: the time broken it was for, `fixed.brokenAt`, ended with `fixed` (the
   * `repo.target_fixed` that recorded the branch fixed on `fixed.commit`) and is still over, and
   * the Run did not fix it (`targetRepairObsolete`, by `targetRepairRunState`). Through the usual
   * termination (`cancel`), with `run.target_repair_cancelled` (`TARGET_REPAIR_CANCELLED_EVENT`,
   * `reason: 'target_fixed'`) recorded on the Run in the same transaction, which tells its page,
   * the scout and its issue why. A Run waiting for its pull request (deliver: pr) only with
   * `prNotMerged`: the bridge saw that it was not merged on the code host, which the engine cannot
   * tell. Returns whether it cancelled the Run; false for a Run that fixes nothing, ended, is past
   * its merge stage or merging, or has its commits in the fix.
   */
  async cancelTargetRepair(
    runId: string,
    fixed: Pick<TargetFixedEventData, 'repo' | 'brokenAt' | 'commit'>,
    opts: { prNotMerged?: boolean } = {},
  ): Promise<boolean> {
    const run = this.store.getRun(runId);
    if (!run.fixesTarget || FINISHED_RUN_STATUSES.includes(run.status)) return false;
    if (run.blocked?.kind === 'pr_open' && !opts.prNotMerged) return false;
    const state = await this.targetRepairRunState(run, fixed.commit);
    if (this.stopping) return false;
    // Read again right before cancelling it, with nothing awaited in between: it may have moved on
    // to its merge while git answered.
    const now = this.store.getRun(runId);
    if (now.blocked?.kind === 'pr_open' && !opts.prNotMerged) return false;
    const brokenSince = targetBrokenStart(this.targetHealthEvents(), fixed.repo);
    const current = { ...state, ...this.targetRepairStage(now) };
    if (FINISHED_RUN_STATUSES.includes(now.status)) return false;
    if (!targetRepairObsolete(fixed.brokenAt, brokenSince, current)) return false;
    const data: TargetRepairCancelledEventData = {
      repo: fixed.repo,
      reason: 'target_fixed',
      brokenAt: fixed.brokenAt,
      commit: fixed.commit,
    };
    try {
      await this.cancel(runId, undefined, {
        type: TARGET_REPAIR_CANCELLED_EVENT,
        data: { ...data },
      });
    } catch (err) {
      // It finished meanwhile.
      if (err instanceof InvalidStateError) return false;
      throw err;
    }
    return true;
  }

  /**
   * Check again in `TARGET_HEALTH_CHECK_MS` while some repo's target branch is broken by a command
   * the engine reruns; one broken by its CI on the code host (phase ci) is the bridge's to follow.
   */
  private scheduleTargetHealthCheck(): void {
    if (this.stopping || this.healthTimer) return;
    const events = this.targetHealthEvents();
    const broken = this.store.listRepos().some((r) => {
      const health = this.targetHealth(r.name, events);
      return health.status === 'broken' && health.phase !== 'ci';
    });
    if (!broken) return;
    const timer = setTimeout(
      () => void this.checkTargetHealth(),
      this.deps.targetHealthCheckMs ?? TARGET_HEALTH_CHECK_MS,
    );
    timer.unref();
    this.healthTimer = timer;
  }

  private startStage(run: Run, stageId: string, feedback: string | null): StageRun {
    return this.store.tx(() => {
      const sr = this.store.createStageRun(run.id, stageId, feedback);
      this.store.updateRun(run.id, { currentStageRunId: sr.id });
      this.store.event(run.id, 'stage.started', { stageId, round: sr.round, stageRunId: sr.id });
      return sr;
    });
  }

  private beginStage(run: Run, sr: StageRun, eff: EffectiveStage): void {
    if (eff.def.kind === 'placeholder') {
      // Not implemented yet: part of the flow, but passes without doing anything.
      this.store.event(run.id, 'stage.placeholder', { stageId: sr.stageId });
      if (eff.gate) this.requestApproval(run, sr);
      else this.passStage(run, sr);
      return;
    }
    if (eff.def.kind === 'merge') {
      // The merge gate is the approval *before* merging.
      if (eff.gate) this.requestApproval(run, sr);
      else this.store.updateStageRun(sr.id, { status: 'executing' });
      return;
    }
    if (eff.def.kind === 'command') {
      // Its gate is the approval after the commands pass (`executeCommandStage`).
      this.store.updateStageRun(sr.id, { status: 'executing' });
      return;
    }
    // planning: auto goes by the size the Run's assessment gave, decided anew every round.
    const planned = plansStage(eff.def, assessedSize(run.discussion));
    const { agentId, selection } = this.stageAgent(run, eff, planned);
    this.store.tx(() => {
      const task = planned
        ? // planning: llm (or auto for a requirement sized L) — the stage's agent first splits
          // it into tasks (`runPlanTask`). Every round plans anew, with the reason the previous
          // one was sent back and that round's plan and results (`previousPlan`), listing only
          // the steps that change something.
          this.store.createTask({
            runId: run.id,
            stageRunId: sr.id,
            kind: 'plan',
            title: t({ zh: '拆分任务', en: 'Plan the tasks' }),
            instructions: eff.def.instructions ?? '',
            agentId,
          })
        : // planning: single (or auto for any other size) — the whole stage is one task.
          this.store.createTask({
            runId: run.id,
            stageRunId: sr.id,
            title: eff.def.name ?? eff.def.id,
            instructions: eff.def.instructions ?? '',
            agentId,
          });
      if (selection) {
        const data: AgentSelection = {
          stageId: sr.stageId,
          round: sr.round,
          taskId: task.id,
          agentId,
          ...selection,
        };
        this.store.event(run.id, 'agent.selected', data);
      }
      this.store.updateStageRun(sr.id, { status: 'executing' });
    });
  }

  /**
   * Who starts a round of an agent stage. A stage with one `agent` always gets it. A stage with
   * `agent_candidates` gets the one `chooseStageAgent` picks by the Run's assessed difficulty,
   * among the candidates that have an adapter and, when the round runs read-only (an assessment,
   * or a round that is planned first), can run so, passing over those out of quota (`quotas`)
   * unless all of them are; `selection` is then what `agent.selected` records. When no candidate
   * can run it, the first one, so that its task goes the way of any agent that cannot run
   * (`agentUnavailable`, by `on_agent_error`). The choice holds for the round: reworks keep the
   * task's agent, and a planned round's steps go to it too.
   */
  private stageAgent(
    run: Run,
    eff: EffectiveStage,
    planned: boolean,
  ): {
    agentId: string;
    selection?: Pick<AgentSelection, 'difficulty' | 'reason' | 'candidates' | 'outOfQuota'>;
  } {
    const candidates = stageAgentIds(eff.def);
    const [first] = candidates;
    if (!first) {
      throw new Error(
        t({
          zh: `阶段 ${eff.def.id} 没有指定 agent`,
          en: `Stage ${eff.def.id} names no agent`,
        }),
      );
    }
    if (!eff.def.agent_candidates) return { agentId: first };
    const difficulty = assessedDifficulty(run.discussion);
    const readOnly = eff.def.kind === 'assess' || planned;
    const usable = (id: string) => {
      const cli = this.cfg.agents.get(id)?.cli;
      const adapter = cli === undefined ? undefined : this.deps.adapters.get(cli);
      return adapter !== undefined && (!readOnly || adapter.supportsReadOnly === true);
    };
    const outOfQuota = candidates.filter(
      (id) => this.cfg.agents.has(id) && usable(id) && this.quotas.limit(id) !== null,
    );
    const chosen = chooseStageAgent(candidates, this.cfg.agents, difficulty, usable, (id) =>
      outOfQuota.includes(id),
    );
    return {
      agentId: chosen?.id ?? first,
      selection: {
        difficulty: difficulty ?? null,
        reason: chosen?.reason ?? 'unavailable',
        candidates,
        ...(outOfQuota.length > 0 ? { outOfQuota } : {}),
      },
    };
  }

  private async executeTasks(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    signal: AbortSignal,
  ): Promise<void> {
    const task = this.store.listTasks(sr.id).find((t) => t.status !== 'passed');
    if (!task) {
      if (eff.gate) this.requestApproval(run, sr);
      else this.passStage(run, sr);
      return;
    }
    // Before any agent of the round starts (and before checks left over from one): a merge of
    // GitHub's commit that the target branch has by now is not worth an agent.
    if (await this.skipMergedRemote(run, sr, signal)) return;
    if (task.status === 'failed' || task.status === 'cancelled') {
      this.block(run.id, {
        kind: 'task_failed',
        message: t({
          zh: `Task「${task.title}」已失败，需要人工处理`,
          en: `Task "${task.title}" has failed and needs a human`,
        }),
        taskId: task.id,
      });
      return;
    }
    // Its agent finished before the Run was blocked on the environment or went back to the queue
    // for a full disk: only the checks are left, and they need no agent or budget.
    if (task.status === 'verifying' && eff.def.kind === 'agent' && task.kind === 'work') {
      return this.resumeVerify(run, sr, eff, task, signal);
    }
    const agent = this.cfg.agents.get(task.agentId);
    const adapter = agent && this.deps.adapters.get(agent.cli);
    if (!agent || !adapter) return this.agentUnavailable(run, eff, task, 'missing');
    // Soft budget: checked before each new agent execution, so the one that crossed the
    // budget still gets its checks and commit.
    const budget = effectiveBudget(run.template, run.overrides);
    if (budget !== undefined && run.costUsd >= budget) {
      return this.budgetExceeded(run, sr, eff, budget);
    }
    // A stage's plan and an assessment run read-only.
    if ((task.kind === 'plan' || eff.def.kind === 'assess') && !adapter.supportsReadOnly) {
      return this.agentUnavailable(run, eff, task, 'read_only_unsupported');
    }
    if (this.heldByQuota(run, eff, task)) return;
    if (task.kind === 'plan') return this.runPlanTask(run, sr, eff, task, agent, adapter, signal);
    if (eff.def.kind === 'review')
      return this.runReviewTask(run, sr, eff, task, agent, adapter, signal);
    if (eff.def.kind === 'acceptance')
      return this.runAcceptanceTask(run, sr, eff, task, agent, adapter, signal);
    if (eff.def.kind === 'assess')
      return this.runAssessTask(run, sr, eff, task, agent, adapter, signal);
    return this.runAgentTask(run, sr, eff, task, agent, adapter, signal);
  }

  /**
   * The task's agent is known to be out of quota (`quotas`) as the task is about to start. Unless
   * a human paused and resumed the Run while it waited for the quota (`humanAskedToTry`: then the
   * agent starts once, as it would have), its CLI is not started only to hit the limit again:
   * by `on_rate_limit`, `switch_agent` hands the task to another agent that can run the stage and
   * whose quota is there, as after an attempt that hit the limit (`waitForAgent`); otherwise, or
   * when there is none, the Run waits for the agent's quota in place, back in the queue until the
   * quota is expected back, using up nothing. The wait's `task.rate_limited` (`knownQuotaWait`)
   * keeps it across a Master restart (`recordedLimitWait`). True when the task does not start now.
   */
  private heldByQuota(run: Run, eff: EffectiveStage, task: Task): boolean {
    const limit = this.quotas.limit(task.agentId);
    if (!limit || humanAskedToTry(this.store.listEvents(run.id))) return false;
    const next =
      eff.escalate.on_rate_limit === 'switch_agent'
        ? this.switchTarget(eff, task, this.triedAgents(task), 'only')
        : undefined;
    if (next) {
      this.store.tx(() =>
        this.switchForQuota(run, task, task.agentId, next, {
          retryAt: limit.until,
          since: limit.since,
          quotaKnown: true,
        }),
      );
      return true;
    }
    const wait = this.store.tx((): RunLimitWait => {
      this.store.updateTask(task.id, { status: 'pending' });
      this.store.event(
        run.id,
        agentWaitEvent('rate_limited'),
        knownQuotaWait(task.id, task.agentId, limit),
      );
      this.setStatus(run.id, 'queued', { queuePos: this.store.queueHead() });
      return {
        kind: 'rate_limited',
        agentId: task.agentId,
        until: Date.parse(limit.until),
        since: limit.since,
        error: null,
        // This Run waits from now on, however long the agent has been out of quota.
        began: this.now(),
      };
    });
    this.limitWaits.set(run.id, wait);
    // One more Run waits for the quota: told once the agent has been out of it long enough.
    this.checkQuotas();
    return true;
  }

  /**
   * Hand the task, whose agent `from` is out of quota, to `next` (`on_rate_limit: switch_agent`):
   * it goes on from where it is, the worktree's changes and the feedback for a rework kept, in a
   * new session (another agent cannot resume this one's). Nothing is used up: neither a retry,
   * nor an attempt of the requirement. `limit`: when `from` is expected back (`retryAt`) and what
   * told so, for the event (`task.agent_switched` with `reason: 'rate_limited'`); after an
   * attempt that hit the limit, `from`'s quota is read from it (`attemptLimitEvent`). Inside a
   * transaction.
   */
  private switchForQuota(
    run: Run,
    task: Task,
    from: string,
    next: AgentConfig,
    limit: Record<string, unknown> & { retryAt: string },
  ): void {
    this.store.updateTask(task.id, {
      status: 'pending',
      agentId: next.id,
      sessionId: null,
      sessionAgentId: null,
    });
    this.store.event(run.id, 'task.agent_switched', {
      taskId: task.id,
      from,
      to: next.id,
      reason: 'rate_limited',
      ...limit,
    });
  }

  /**
   * The task's agent cannot run at all: it is not in agents.yaml (any more), is disabled or
   * invalid, has no adapter (`missing`), or cannot run read-only as an assessment or a stage's
   * plan needs (`read_only_unsupported`). Nothing was executed, so no retry is used up and the
   * worktree is left as it is. By `on_agent_error`: `switch_agent` hands the task to another agent
   * that can run the stage; `human` blocks the Run for a human; otherwise the Run ends as failed
   * instead of waiting, so a Run from an issue is redone: nobody is left to switch to, or `retry`,
   * where retrying the same agent could never succeed.
   */
  private agentUnavailable(
    run: Run,
    eff: EffectiveStage,
    task: Task,
    reason: 'missing' | 'read_only_unsupported',
  ): void {
    const cli = this.cfg.agents.get(task.agentId)?.cli;
    const why =
      reason === 'missing' || cli === undefined
        ? t({
            zh: `Agent ${task.agentId} 不存在、未启用或没有对应的 Adapter`,
            en: `Agent ${task.agentId} does not exist, is disabled or has no adapter`,
          })
        : task.kind === 'plan'
          ? t({
              zh: `拆分任务要以只读方式运行，Agent ${task.agentId} 的 CLI ${cli} 不支持`,
              en: `Planning the tasks runs read-only, which the CLI ${cli} of agent ${task.agentId} does not support`,
            })
          : t({
              zh: `需求评估要以只读方式运行，Agent ${task.agentId} 的 CLI ${cli} 不支持`,
              en: `The requirement assessment runs read-only, which the CLI ${cli} of agent ${task.agentId} does not support`,
            });
    const mode = eff.escalate.on_agent_error;
    if (mode === 'human') {
      const readOnly = joinList(readOnlyClis(this.deps.adapters.values()));
      const advice =
        reason !== 'read_only_unsupported'
          ? ''
          : readOnly
            ? t({
                zh: `，请换用支持只读的 Agent（${readOnly} 的 Agent）`,
                en: `; use an agent that supports read-only (an agent of ${readOnly})`,
              })
            : t({ zh: '，请换用支持只读的 Agent', en: '; use an agent that supports read-only' });
      this.block(run.id, { kind: 'agent_unavailable', message: why + advice, taskId: task.id });
      return;
    }
    if (mode === 'switch_agent') {
      const next = this.switchTarget(eff, task, this.triedAgents(task));
      if (next) {
        this.store.tx(() => {
          this.store.updateTask(task.id, {
            status: 'pending',
            agentId: next.id,
            // Another agent cannot resume this one's session.
            sessionId: null,
            sessionAgentId: null,
          });
          this.store.event(run.id, 'task.agent_switched', {
            taskId: task.id,
            from: task.agentId,
            to: next.id,
            reason: 'unavailable',
            unavailable: reason,
            error: why,
          });
        });
        return;
      }
    }
    this.failRun(
      run.id,
      mode === 'switch_agent'
        ? t({
            zh: `Task「${task.title}」无法执行：${why}。没有别的可用 Agent 能接手，Run 结束（on_agent_error: switch_agent），工作目录和分支已保留。`,
            en: `Task "${task.title}" cannot run. ${why}. No other agent can take over, so the Run ended (on_agent_error: switch_agent); the working directory and branch are kept.`,
          })
        : t({
            zh: `Task「${task.title}」无法执行：${why}。用同一个 Agent 重试也不会成功，Run 结束（on_agent_error: retry），工作目录和分支已保留。`,
            en: `Task "${task.title}" cannot run. ${why}. Retrying the same agent cannot succeed, so the Run ended (on_agent_error: retry); the working directory and branch are kept.`,
          }),
    );
  }

  /**
   * The Run has spent its budget: end it as failed (`on_budget_exceeded: abort`, the default; an
   * issue's Run is then redone), or wait for a human to raise the budget (`pause`).
   */
  private budgetExceeded(run: Run, sr: StageRun, eff: EffectiveStage, budget: number): void {
    const over = run.costUsd > budget;
    const spent = t({
      zh: `已花费 ${formatUsd(run.costUsd)}，${over ? '超过' : '达到'}预算 ${formatUsd(budget)}`,
      en: `Spent ${formatUsd(run.costUsd)}, ${over ? 'over' : 'reaching'} the budget of ${formatUsd(budget)}`,
    });
    const action = eff.escalate.on_budget_exceeded;
    this.store.tx(() => {
      this.store.event(run.id, 'run.budget_exceeded', {
        costUsd: run.costUsd,
        budgetUsd: budget,
        action,
      });
      if (action === 'pause') {
        this.block(run.id, {
          kind: 'budget',
          message: t({
            zh: `${spent}。调高预算后重试会接着执行；也可以终止这个 Run。`,
            en: `${spent}. Raise the budget and retry to continue; or cancel the Run.`,
          }),
          stageRunId: sr.id,
        });
        return;
      }
      this.failRun(
        run.id,
        t({
          zh: `${spent}，Run 结束（on_budget_exceeded: abort），工作目录和分支已保留。`,
          en: `${spent}, so the Run ended (on_budget_exceeded: abort); the working directory and branch are kept.`,
        }),
      );
    });
  }

  /**
   * End the Run as failed, without waiting for a human: like a cancel, unfinished tasks are
   * cancelled and the worktree and branch are kept for inspection. The issue it came from is
   * released (marked failed), so the system moves on.
   */
  private failRun(runId: string, error: string): void {
    this.store.tx(() => {
      for (const task of this.store.listRunTasks(runId)) {
        if (task.status !== 'passed' && task.status !== 'failed') {
          this.store.updateTask(task.id, { status: 'cancelled' });
        }
      }
      this.setStatus(runId, 'failed', { queuePos: null, error, finishedAt: nowIso() });
    });
  }

  // =========================================================================
  // Tasks
  // =========================================================================

  private promptContext(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    verify: string[],
  ): PromptContext {
    const inputs: PromptContext['inputs'] = [];
    for (const name of eff.def.inputs) {
      if (name === 'diff') continue; // the agent reads the diff from git itself
      const artifact = this.store.latestArtifact(run.id, name);
      if (artifact) inputs.push({ name, content: artifactText(artifact) });
    }
    return {
      goal: run.goal,
      stage: eff.def,
      inputs,
      stageFeedback: sr.feedback,
      verifyCommands: verify,
      earlierAttempts: run.issue?.earlier ?? [],
    };
  }

  /**
   * The read-only snapshots of the related repos of the Run's repo (`Repo.related`) for the agent
   * of `sr` about to start, in the order the repo lists them: what each one's local target branch
   * has committed now, read with `rev-parse` and never fetched here (the Master keeps it in step),
   * exported into the Run's own directory of snapshots (`relatedSnapshotsDir`, outside every
   * worktree, so nothing of them goes into a commit). A snapshot already there of the same commit
   * is reused, one of a commit the branch moved on from is replaced (`syncRelatedSnapshots`).
   * Only committed files: none of a related repo's secret files, nor its environment variables.
   *
   * A related repo whose target branch cannot be read, or whose export fails, gets no snapshot
   * this round, and the Run goes on without it; the event says why. The round's snapshots are
   * recorded (`run.related_snapshots`) when it first uses them and again only when they change
   * (`relatedSnapshotsDue`). A repo without related repos gets [] and nothing else: no directory,
   * no event; the snapshots of related repos it dropped while the Run went on are removed.
   */
  private async prepareRelatedSnapshots(
    run: Run,
    sr: StageRun,
    signal: AbortSignal,
  ): Promise<RelatedSnapshot[]> {
    const dir = relatedSnapshotsDir(this.deps.paths, run.id);
    const repo = this.store.getRepo(run.repoId);
    // Still registered: removing a repo takes it out of every repo's related repos anyway.
    const related = repo.related.flatMap((id) => {
      const rel = this.store.findRepo(id);
      return rel && rel.id === id ? [rel] : [];
    });
    if (related.length === 0) {
      if (existsSync(dir)) {
        // Related repos dropped while the Run went on: nothing reads their snapshots any more.
        // What cannot go now goes when the Run ends.
        await removeSnapshotDir(dir).catch(() => {});
        this.checkAbort(signal);
      }
      return [];
    }
    const wanted: WantedSnapshot[] = [];
    const skipped: RelatedSnapshotSkipped[] = [];
    for (const rel of related) {
      try {
        const commit = await revParse(rel.path, rel.targetBranch);
        wanted.push({ repoId: rel.id, name: rel.name, repoPath: rel.path, commit });
      } catch (err) {
        skipped.push({ repoId: rel.id, name: rel.name, error: errorMessage(err) });
      }
      this.checkAbort(signal);
    }
    // Only the related repos' git objects are read, without their merge locks: a commit's objects
    // never change, and a target branch's ref is replaced whole when it moves, so a merge into
    // one meanwhile leaves this round the commit before it, which the next round replaces. Their
    // locks would hold this round up behind another repo's merges, and two repos related to each
    // other behind each other's.
    let synced: SyncedSnapshot[];
    try {
      synced = await syncRelatedSnapshots(dir, wanted, { signal });
    } catch (err) {
      this.checkAbort(signal);
      // The Run's directory of snapshots itself could not be made or read: none this round.
      const error = errorMessage(err);
      synced = wanted.map((w) => ({ repoId: w.repoId, name: w.name, commit: w.commit, error }));
    }
    this.checkAbort(signal);
    const repos: RelatedSnapshotRecord[] = [];
    for (const s of synced) {
      if (s.error !== undefined) {
        skipped.push({ repoId: s.repoId, name: s.name, error: s.error });
      } else {
        repos.push({
          repoId: s.repoId,
          name: s.name,
          commit: s.commit,
          path: s.path,
          reused: s.reused,
        });
      }
    }
    // In the order the repo lists them, as the snapshots are.
    skipped.sort((a, b) => repo.related.indexOf(a.repoId) - repo.related.indexOf(b.repoId));
    const data: RelatedSnapshotsEventData = {
      stageRunId: sr.id,
      stageId: sr.stageId,
      repos,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
    const latest = this.store.listEventsFromLast(run.id, RELATED_SNAPSHOTS_EVENT)[0];
    if (relatedSnapshotsDue(latest ? relatedSnapshotsData(latest.data) : null, data)) {
      this.store.event(run.id, RELATED_SNAPSHOTS_EVENT, { ...data });
    }
    return repos.map(({ name, commit, path }) => ({ name, commit, path }));
  }

  /**
   * Where a work task stands in the plan of its stage round (`planning: llm`), with the summaries
   * of the steps before it; undefined when the round was not split into several steps
   * (`planSteps`): a plan of a single step is the whole stage, prompted as without a plan.
   */
  private plannedStep(sr: StageRun, task: Task): PlannedStep | undefined {
    const tasks = this.store.listTasks(sr.id);
    const steps = planSteps(tasks);
    const step = steps.get(task.id);
    if (!step) return undefined;
    // Each step's position comes from planSteps alone, so the order and which steps come before
    // this one cannot drift from the rule there.
    const planned = tasks
      .flatMap((t) => {
        const s = steps.get(t.id);
        return s ? [{ task: t, index: s.index }] : [];
      })
      .sort((a, b) => a.index - b.index);
    return {
      index: step.index,
      total: step.total,
      steps: planned.map(({ task: t, index }) => ({
        title: t.title,
        summary: index < step.index ? this.passedSummary(t) : null,
      })),
      instructions: task.instructions,
    };
  }

  /**
   * From round 2 on, for the plan of a stage with `planning: llm`: the stage's previous round step
   * by step, with whether each passed and its summary, so that the new plan only lists what has
   * to change. A previous round that was not planned is its one task, whose instructions are the
   * stage's own.
   */
  private previousPlan(run: Run, sr: StageRun): PreviousPlan | undefined {
    if (sr.round <= 1) return undefined;
    const previous = this.store
      .listStageRuns(run.id)
      .findLast((s) => s.stageId === sr.stageId && s.round < sr.round);
    if (!previous) return undefined;
    const tasks = this.store.listTasks(previous.id);
    const planned = tasks.some((t) => t.kind === 'plan');
    const steps = tasks
      .filter((t) => t.kind === 'work')
      .map((t) => ({
        title: t.title,
        instructions: planned ? t.instructions : null,
        passed: t.status === 'passed',
        summary: this.passedSummary(t),
      }));
    return steps.length > 0 ? { round: previous.round, steps } : undefined;
  }

  /** The summary of a task's last passing attempt; null when none passed or it is empty. */
  private passedSummary(task: Task): string | null {
    const attempt = this.store.listAttempts(task.id).findLast((a) => a.outcome === 'passed');
    if (!attempt) return null;
    const report = parseReport(TaskReportSchema, attempt.structured, attempt.finalMessage ?? '');
    return report.ok && report.value.summary.trim() ? report.value.summary.trim() : null;
  }

  private async runAgentTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    initial: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    const repo = this.store.getRepo(run.repoId);
    let task = initial;
    // Before any merge below: rolling the task back to its base gives that merge up too.
    if (!task.baseCommit) {
      task = this.store.updateTask(task.id, { baseCommit: await revParse(workdir, 'HEAD') });
      this.checkAbort(signal);
    }
    // Back from a wait for the target branch to be fixed: the fix first.
    task = await this.syncTargetBeforeTask(run, task, workdir, signal);
    const merge = await this.conflictMerge(run, sr, task, workdir, signal);
    const verify = stageVerifyCommands(eff.def, repo.verifyCommands);
    const related = await this.prepareRelatedSnapshots(run, sr, signal);
    const ctx: PromptContext = {
      ...this.promptContext(run, sr, eff, verify),
      repoEnvironment: await this.repoEnvironment(run, workdir),
      relatedRepos: related,
    };
    this.checkAbort(signal);
    // A merge started just now reset the worktree: no earlier session matches it.
    const resume =
      !merge?.started && task.pendingFeedback && task.sessionId && task.sessionAgentId === agent.id
        ? task.sessionId
        : undefined;
    const prompt = resume
      ? reworkPrompt(task.pendingFeedback ?? '', {
          repoEnvironment: ctx.repoEnvironment,
          permission: agent.permission,
          // Again in full: the session's first prompt may have named other commits and paths.
          relatedRepos: related,
        })
      : taskPrompt(
          ctx,
          task.pendingFeedback,
          agent.permission,
          merge ?? undefined,
          this.plannedStep(sr, task),
        );

    const { attempt, result } = await this.execute(run, task, agent, adapter, {
      prompt,
      resume,
      outputSchema: TASK_REPORT_JSON_SCHEMA,
      timeoutMs: this.agentTimeoutMs(eff, agent),
      repoEnv: true,
      addDirs: related.map((r) => r.path),
      signal,
    });

    // Layer 1: did the agent run properly and report completion?
    if (result.status !== 'completed') {
      return this.agentError(run, eff, task, attempt, result, signal);
    }
    const report = parseReport(TaskReportSchema, result.structured, result.finalMessage);
    const problem = resultProblem(report, result.permissionDenials);
    this.store.addCheck({
      runId: run.id,
      stageRunId: sr.id,
      attemptId: attempt.id,
      kind: 'result',
      name: t({ zh: '执行结果', en: 'Result' }),
      passed: problem === null,
      detail: problem?.message ?? (report.ok ? report.value.summary : ''),
    });
    if (problem !== null || !report.ok) {
      if (
        problem?.kind === 'incomplete' &&
        (await this.blockIncompleteOnEnvironment(run, sr, task, verify, signal))
      ) {
        return;
      }
      return this.rework(run, eff, task, attempt, problem?.message ?? '');
    }

    // A merge to resolve: still in progress, and no conflict marker left behind.
    if (merge) {
      const unresolved = await this.unresolvedMerge(workdir, merge);
      this.checkAbort(signal);
      const resolved =
        merge.files.length > 0
          ? t({
              zh: `冲突已解决：${joinList(merge.files)}`,
              en: `Conflicts resolved: ${joinList(merge.files)}`,
            })
          : t({ zh: '合并没有冲突', en: 'The merge had no conflicts' });
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'merge',
        name: t({ zh: `合并${zhAfter(mergeSubject(merge))}`, en: `Merge ${mergeSubject(merge)}` }),
        passed: unresolved === null,
        detail: unresolved ?? resolved,
      });
      if (unresolved !== null) return this.rework(run, eff, task, attempt, unresolved);
    }

    this.store.updateTask(task.id, { status: 'verifying' });
    return this.verifyTask(run, sr, eff, task, attempt, {
      summary: report.value.summary,
      finalMessage: result.finalMessage,
      merge,
      verify,
      agent,
      signal,
    });
  }

  /**
   * The agent reported its task incomplete: before sending it back, whether its verify commands
   * could run at all. When the node the Master runs on is gone, or the program a verify command
   * starts first is not found in the commands' environment (`firstMissingCommand`), the agent most
   * likely gave up for the same reason, which no rework can fix: the Run blocks on the environment
   * instead, and no rework is used up. The attempt's changes are undone and the task goes back to
   * `pending`, so that once the Run goes on its agent starts over from the task's base commit; left
   * `verifying`, only the checks would run again (`resumeVerify`) and could pass unfinished work.
   * What the agent wrote is not read: it can say anything, in any language. Returns whether the Run
   * was blocked. For a repo whose commands run in a container (`RepoCommandEnv.container`), neither this
   * machine's node nor its PATH has anything to do with them: only the docker executable is
   * looked for.
   */
  private async blockIncompleteOnEnvironment(
    run: Run,
    sr: StageRun,
    task: Task,
    verify: string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (verify.length === 0) return false;
    const { env, container } = this.runEnv(run);
    const nodeGone = !container && this.deps.nodeMissing?.() === true;
    const missing = nodeGone ? null : firstMissingCommand(verify, env, container);
    if (!nodeGone && !missing) return false;
    if (task.baseCommit) await this.resetWorkdir(run, this.workdir(run), task.baseCommit);
    this.checkAbort(signal);
    this.store.tx(() => {
      this.store.updateTask(task.id, {
        status: 'pending',
        sessionId: null,
        sessionAgentId: null,
        pendingFeedback: null,
      });
      this.store.event(run.id, 'task.discarded', { taskId: task.id });
      if (missing) {
        const block: EnvironmentBlock =
          missing.environment && container
            ? {
                missing: missing.missing,
                container: missing.environment.kind,
                image: container.image,
              }
            : { missing: missing.missing };
        this.blockOnEnvironment(run, missing.command, block, 'incomplete', sr.id);
      } else {
        this.blockOnMissingNode(run, sr.id, 'incomplete');
      }
    });
    return true;
  }

  /**
   * Layer 2 of an agent task whose agent has finished (status `verifying`): the verify commands,
   * then the task's commit. A command that fails for the environment (`environmentProblem`), or a
   * node gone from under the Master, blocks the Run instead of sending the task back: the agent's
   * work stays in the worktree and the task stays `verifying`, so that once the Run goes on only
   * these checks run again (`resumeVerify`). So it is when the command's output says a disk is
   * full (`outOfDiskSpace`) and a look finds a disk low (`fullDiskNeedsLowDisk`), except that the
   * Run goes back to the queue instead (`requeueOnFullDisk`), to wait for room; unless it went
   * back for that `MAX_ENOSPC_REQUEUES` times in a row, when it goes on as below, the feedback
   * saying so. With no disk low, the output only said a disk was full: it goes on as below. One
   * that fails otherwise is rechecked first on the
   * target commit the work is based on (`recheckBaseline`, `targetBaseline`): when the target
   * branch fails it by itself, the Run waits for the fix before this task
   * (`waitForTargetBeforeTask`) rather than spend a rework; else the task is sent back. A Run
   * that fixes the target branch (`fixesTarget`) has the task sent back without a recheck.
   */
  private async verifyTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    task: Task,
    attempt: Attempt,
    done: {
      summary: string;
      finalMessage: string;
      merge: ConflictMerge | null;
      verify: string[];
      agent: Pick<AgentConfig, 'id' | 'cli'>;
      signal: AbortSignal;
    },
  ): Promise<void> {
    const { merge, signal } = done;
    const workdir = this.workdir(run);
    const runEnv = this.runEnv(run);
    const { env, secrets } = runEnv;
    // A container's commands need no node of this machine's.
    if (done.verify.length > 0 && !runEnv.container && this.blockOnMissingNode(run, sr.id)) return;
    const results = await runCommands(done.verify, workdir, {
      timeoutMs: this.commandTimeoutMs(),
      logPath: attempt.logPath.replace(/\.jsonl$/, '.verify.log'),
      ...commandOptions(runEnv),
      signal,
    });
    this.checkAbort(signal);
    for (const r of results) {
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'command',
        name: r.command,
        passed: r.passed,
        detail: r.outputTail,
      });
    }
    const failed = results.find((r) => !r.passed);
    if (failed) {
      const missing = environmentBlock(failed, env);
      if (missing) return this.blockOnEnvironment(run, failed.command, missing, 'verify', sr.id);
      // A full disk is no fault of the work either, when a disk is found low: back to the queue as
      // it is, the attempt's outcome open and the task `verifying` with the agent's work in the
      // worktree, so that going on only runs these checks again (`resumeVerify`). At the limit, as
      // any failure, the agent told why; with no disk low, as any failure.
      let fullDiskInARow: number | null = null;
      if (outOfDiskSpace(failed.outputTail)) {
        const requeue = await this.requeueOnFullDisk(run, 'check', signal);
        if (requeue.requeued) return;
        this.checkAbort(signal);
        fullDiskInARow = requeue.inARow;
      }
      const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
      // Whether the target branch fails it by itself, on the target commit the work is based on
      // now. A pause or cancel takes over at once; the recheck goes on and records what it found
      // all the same. Not for a Run that fixes the target branch: making the command pass is its
      // work, and waiting for the fix it would wait for itself.
      const baseline = run.fixesTarget ? null : this.targetBaseline(run, merge);
      if (baseline) {
        const recheck = this.recheckBaseline(run, 'verify', baseline, failed.command);
        await untilAborted(recheck, signal);
        this.checkAbort(signal);
        if (
          (await recheck) === 'broken' &&
          (await this.waitForTargetBeforeTask(
            run,
            sr,
            task,
            merge,
            baseline,
            failed.command,
            signal,
          ))
        ) {
          return;
        }
      }
      return this.rework(run, eff, task, attempt, `${formatCommandFailure(failed)}${limit}`);
    }

    // Passed: one commit per task, the merge commit when resolving a merge. A plan of a single
    // step is the whole stage, committed as without a plan.
    const step = planSteps(this.store.listTasks(sr.id)).get(task.id);
    // The repo's secret files stay out, also when the agent staged them itself.
    const keptOut = await this.keptOutPaths(run, workdir);
    const sha = await commitAll(
      workdir,
      commitMessage({
        stageName: eff.def.name ?? eff.def.id,
        round: sr.round,
        goal: run.goal,
        summary: done.summary,
        runId: run.id,
        agent: done.agent,
        attempt: this.store.getAttempt(attempt.id),
        ...(step ? { step: { index: step.index, total: step.total, title: task.title } } : {}),
        secrets,
      }),
      keptOut,
    );
    this.checkAbort(signal);
    this.store.tx(() => {
      this.store.updateAttempt(attempt.id, { outcome: 'passed' });
      this.store.updateTask(task.id, { status: 'passed', commitSha: sha, pendingFeedback: null });
      if (sha) this.store.updateRun(run.id, { headCommit: sha });
      for (const name of eff.def.outputs) {
        this.saveArtifact(run, sr, name, 'output', done.finalMessage);
      }
      if (merge?.source === 'target') {
        // Like a merge stage's sync: the Run's changes are counted from this target commit on.
        // Not for a commit from GitHub: that is part of the Run's changes, not where they start.
        this.store.event(run.id, 'merge.synced', {
          target: merge.target,
          targetHead: merge.targetHead,
          taskId: task.id,
        });
      }
      this.store.event(run.id, 'task.passed', { taskId: task.id, commit: sha });
    });
  }

  /**
   * The target branch's commit the Run's work is based on now, on which a failed verify command
   * is rechecked (`recheckBaseline`): the one a merge of the target branch in progress brings in
   * (`merge`, which the agent resolved), else the latest the Run synced with (`merge.synced`: the
   * merge stage's, or a task's), else its base commit. So a Run that merged in the fixed branch
   * is not found broken again by the commit it started from. Null when it has none.
   */
  private targetBaseline(run: Run, merge: ConflictMerge | null): string | null {
    if (merge?.source === 'target') return merge.targetHead;
    const synced = this.store
      .listEvents(run.id)
      .findLast((e) => e.type === 'merge.synced' && typeof e.data.targetHead === 'string');
    return typeof synced?.data.targetHead === 'string' ? synced.data.targetHead : run.baseCommit;
  }

  /**
   * The verify command `command` of the task failed, and the recheck on `baseline`, the target
   * commit the work is based on (`targetBaseline`), found the target branch failing it by itself:
   * no rework would help, so none is spent and no feedback given. The attempt's changes are
   * undone (back to the task's base commit) and the task goes back to `pending` without its
   * session, as when its Run blocks on the environment (`blockIncompleteOnEnvironment`); the Run
   * goes back to the head of the queue, recording that it waits for the branch to be fixed
   * before this task (`run.waiting_target` with the task and its stage round, `targetWaitFor`).
   * Once the branch is fixed the task starts over, on the branch's latest commit
   * (`syncTargetBeforeTask`).
   *
   * Returns whether the Run waits. It does not when the branch is found fixed already (on a later
   * commit than `baseline`, `fixedSince`) and the task, back from a wait, has not synced with the
   * branch yet, as a commit from the code host merged first leaves it (`targetSyncPending`):
   * waiting again would bring it back the same, again and again. The task is sent back then.
   */
  private async waitForTargetBeforeTask(
    run: Run,
    sr: StageRun,
    task: Task,
    merge: ConflictMerge | null,
    baseline: string,
    command: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const repo = this.store.getRepo(run.repoId);
    if (
      this.targetHealth(repo.name).status !== 'broken' &&
      merge?.source !== 'target' &&
      this.targetSyncPending(run, task.id)
    ) {
      return false;
    }
    if (task.baseCommit) await this.resetWorkdir(run, this.workdir(run), task.baseCommit);
    this.checkAbort(signal);
    this.store.tx(() => {
      this.store.updateTask(task.id, {
        status: 'pending',
        sessionId: null,
        sessionAgentId: null,
        pendingFeedback: null,
      });
      this.store.event(run.id, 'task.discarded', { taskId: task.id });
      const wait = this.targetWaitFor(repo, 'verify', baseline, command);
      // Before the status changes: a listener of its event may kick, which must find the wait
      // recorded already.
      this.store.event(run.id, TARGET_WAIT_EVENT, {
        ...wait,
        taskId: task.id,
        stageRunId: sr.id,
      });
      this.setStatus(run.id, 'queued', { queuePos: this.store.queueHead() });
    });
    return true;
  }

  /**
   * Whether the task is to start on the target branch's latest commit: its Run stopped before it
   * to wait for the branch to be fixed (the latest `run.waiting_target` naming a task names this
   * one; `kick` records those of queued Runs without one), and since then the task has neither
   * synced with the branch (`merge.synced` of the task) nor passed. Read from the store, so it
   * holds across a restart.
   */
  private targetSyncPending(run: Pick<Run, 'id'>, taskId: string): boolean {
    const events = this.store.listEvents(run.id);
    const waited = events.findLastIndex(
      (e) => e.type === TARGET_WAIT_EVENT && typeof e.data.taskId === 'string',
    );
    if (waited < 0 || events[waited]?.data.taskId !== taskId) return false;
    return !events
      .slice(waited + 1)
      .some(
        (e) => (e.type === 'task.passed' || e.type === 'merge.synced') && e.data.taskId === taskId,
      );
  }

  /**
   * Before the agent of a task its Run stopped before to wait for the target branch to be fixed
   * starts again (`targetSyncPending`), the branch's latest commit, which has the fix, is merged
   * into the worktree as the merge stage syncs (`mergeOrAbort`), holding the repo's merge lock.
   * Merged cleanly, the task starts from the merge commit: its base commit and the Run's head
   * commit move there, and `merge.synced` is recorded with the task; so it is when the worktree
   * has that commit already, merging nothing. On a conflict nothing is merged: the merge is left
   * to the task's agent as one of the target branch (`mergeToResolve`, `conflictMerge`), and
   * `merge.synced` recorded once the task passes. Nothing is done while a merge is in progress:
   * the agent's, on a rework. Returns the task as it is now.
   */
  private async syncTargetBeforeTask(
    run: Run,
    task: Task,
    workdir: string,
    signal: AbortSignal,
  ): Promise<Task> {
    if (!this.targetSyncPending(run, task.id)) return task;
    const merging = await isMerging(workdir);
    this.checkAbort(signal);
    if (merging) return task;
    const repo = this.store.getRepo(run.repoId);
    const target = repo.targetBranch;
    const synced = await this.withMergeLock(run, signal, async () => {
      const targetHead = await revParse(repo.path, target);
      if (!(await isAncestor(workdir, targetHead, 'HEAD'))) {
        this.checkAbort(signal);
        // Only changes an agent left without committing can be in the way; the task starts over
        // without them all the same.
        if (await this.workdirChanged(run, workdir)) await this.resetWorkdir(run, workdir, 'HEAD');
        const message = redactForGitHub(
          `Merge ${target} into ${run.branch}`,
          undefined,
          this.runSecrets(run),
        );
        const merged = await this.mergeInto(run, workdir, () =>
          mergeOrAbort(workdir, targetHead, message),
        );
        if (!merged.ok) return null;
      }
      return { targetHead, head: await revParse(workdir, 'HEAD') };
    });
    this.checkAbort(signal);
    if (!synced) return task;
    return this.store.tx(() => {
      this.store.updateRun(run.id, { headCommit: synced.head });
      this.store.event(run.id, 'merge.synced', {
        target,
        targetHead: synced.targetHead,
        taskId: task.id,
      });
      return this.store.updateTask(task.id, { baseCommit: synced.head });
    });
  }

  /**
   * An agent task left `verifying` because its Run was blocked on the environment, or went back
   * to the queue for a full disk (`requeueOnFullDisk`): the agent's
   * work is still in the worktree, so only the verify commands run again, with the report of the
   * agent's last attempt. When that cannot be done (no finished attempt with a valid report, or
   * the merge it resolved is no longer in progress), the task starts over from its base commit as
   * after a pause, which uses up no rework.
   */
  private async resumeVerify(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    task: Task,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    const attempt = this.store.listAttempts(task.id).at(-1);
    const finished = attempt?.status === 'completed' && attempt.outcome === null;
    const report = finished
      ? parseReport(TaskReportSchema, attempt.structured, attempt.finalMessage ?? '')
      : null;
    let merge: ConflictMerge | null = null;
    let usable = report?.ok === true;
    if (usable) {
      // A merge the agent resolved has to be in progress still. When a reset gave it up, only an
      // agent can resolve it again: the task starts over.
      const wanted = await this.mergeToResolve(run, sr, workdir, task);
      this.checkAbort(signal);
      if (wanted?.merging) merge = await this.conflictMerge(run, sr, task, workdir, signal);
      else if (wanted) usable = false;
    }
    if (!attempt || !report?.ok || !usable) {
      if (task.baseCommit) await this.resetWorkdir(run, workdir, task.baseCommit);
      this.checkAbort(signal);
      this.store.tx(() => {
        this.store.updateTask(task.id, {
          status: 'pending',
          sessionId: null,
          sessionAgentId: null,
          pendingFeedback: null,
        });
        this.store.event(run.id, 'task.discarded', { taskId: task.id });
      });
      return;
    }
    this.store.event(run.id, 'task.verify_resumed', { taskId: task.id, attemptId: attempt.id });
    const repo = this.store.getRepo(run.repoId);
    return this.verifyTask(run, sr, eff, task, attempt, {
      summary: report.value.summary,
      finalMessage: attempt.finalMessage ?? '',
      merge,
      verify: stageVerifyCommands(eff.def, repo.verifyCommands),
      // The agent may be gone from agents.yaml since; it only names the commit's author line.
      agent: this.cfg.agents.get(attempt.agentId) ?? { id: attempt.agentId, cli: 'unknown' },
      signal,
    });
  }

  /**
   * The merge a task of an agent stage's round resolves (`mergeToResolve`); null when there is
   * none. Every attempt needs the merge in progress in the worktree. A rework goes on with the one
   * there. Otherwise (the first attempt, or after a pause, a restart or a failed task reset the
   * worktree, which gives the merge up) the Master starts merging the commit without committing,
   * leaving the conflicts in the files for the agent; the task's commit is then the merge commit.
   */
  private async conflictMerge(
    run: Run,
    sr: StageRun,
    task: Task,
    workdir: string,
    signal: AbortSignal,
  ): Promise<ConflictMerge | null> {
    const wanted = await this.mergeToResolve(run, sr, workdir, task);
    this.checkAbort(signal);
    if (!wanted) return null;
    const { source, targetHead } = wanted;
    const target = this.store.getRepo(run.repoId).targetBranch;
    // Where a commit the Run merges comes from, for the texts that name it.
    const host = this.mergeRemoteHost(run);
    if (wanted.merging) {
      // The files that conflicted when it started; the agent may have staged some since.
      const recorded = this.store
        .listEvents(run.id)
        .findLast(
          (e) =>
            e.type === 'merge.started' &&
            e.data.taskId === task.id &&
            e.data.targetHead === targetHead,
        )?.data.files;
      const files = Array.isArray(recorded)
        ? recorded.filter((f): f is string => typeof f === 'string')
        : await conflictedFiles(workdir);
      this.checkAbort(signal);
      return { source, target, targetHead, files, host, started: false };
    }
    // Only an agent that gave up the merge itself leaves changes without one: start over.
    if (await this.workdirChanged(run, workdir)) await this.resetWorkdir(run, workdir, 'HEAD');
    const files = await this.mergeInto(run, workdir, () => startMerge(workdir, targetHead));
    this.checkAbort(signal);
    this.store.event(run.id, 'merge.started', {
      taskId: task.id,
      source,
      target,
      targetHead,
      files,
    });
    return { source, target, targetHead, files, host, started: true };
  }

  /**
   * Whether a task of an agent stage's round has a merge to resolve, and of which commit. A round
   * a merge conflict rolled back to (`resolvesConflict`) merges the target branch's latest commit.
   * Otherwise a Run the Master created to merge a commit from GitHub (`mergeRemote`) merges that
   * commit, from its first agent task on: once a task committed the merge, that commit is in HEAD
   * and later tasks, reworks, rounds and stages have nothing to merge. And a task back from a wait
   * for the target branch to be fixed, whose merge of the branch's latest commit conflicted
   * (`syncTargetBeforeTask`), merges that branch until it passes (`targetSyncPending`); after the
   * commit from GitHub, when its Run merges one. Null when there is nothing, or once the commit is
   * in HEAD. A merge in progress in the worktree is the one to go on with. Throws
   * `MergeCommitMissing` when the commit from GitHub is not in the repo.
   */
  private async mergeToResolve(
    run: Run,
    sr: StageRun,
    workdir: string,
    task: Pick<Task, 'id'>,
  ): Promise<MergeToResolve | null> {
    if (this.resolvesConflict(run, sr)) return this.pendingMerge(run, 'target', workdir);
    const syncs = this.targetSyncPending(run, task.id);
    if (run.mergeRemote) {
      const remote = await this.pendingMerge(run, 'remote', workdir);
      if (!remote) return syncs ? this.pendingMerge(run, 'target', workdir) : null;
      if (!syncs || !remote.merging) return remote;
      // Either may be in progress then: the target branch's, once the commit is in HEAD.
      const commit = await revParse(workdir, run.mergeRemote).catch(() => null);
      return remote.targetHead === commit ? remote : { ...remote, source: 'target' };
    }
    return syncs ? this.pendingMerge(run, 'target', workdir) : null;
  }

  /**
   * The merge of `source`'s commit (`mergeToResolve`): the one in progress in the worktree, else
   * the commit when HEAD does not have it yet, else null. Throws `MergeCommitMissing` when the
   * commit from GitHub is not in the repo.
   */
  private async pendingMerge(
    run: Run,
    source: MergeToResolve['source'],
    workdir: string,
  ): Promise<MergeToResolve | null> {
    if (await isMerging(workdir)) {
      return { source, targetHead: await revParse(workdir, 'MERGE_HEAD'), merging: true };
    }
    const repo = this.store.getRepo(run.repoId);
    const targetHead =
      source === 'target'
        ? await revParse(repo.path, repo.targetBranch)
        : await this.remoteCommit(run, workdir);
    if (await isAncestor(workdir, targetHead, 'HEAD')) return null;
    return { source, targetHead, merging: false };
  }

  /**
   * The commit from the code host or git remote the Run merges, as a full hash; throws
   * `MergeCommitMissing`.
   */
  private async remoteCommit(run: Run, workdir: string): Promise<string> {
    const commit = run.mergeRemote ?? '';
    const sha = await revParse(workdir, commit).catch(() => null);
    if (sha) return sha;
    const target = this.store.getRepo(run.repoId).targetBranch;
    const host = this.mergeRemoteHost(run);
    throw new MergeCommitMissing(
      t({
        zh: `要合并的${zhAfter(host)} 上 ${target} 的提交 ${commit} 在仓库里找不到（可能被垃圾回收了），没法开始合并。Run 结束，工作目录和分支已保留；需要的话请手动合并${zhAfter(host)} 上的 ${target}。`,
        en: `Commit ${commit} from ${target} on ${host}, which this Run merges, is not in the repo (it may have been garbage-collected), so the merge cannot start. The Run ended; the working directory and branch are kept. Merge ${target} from ${host} by hand if it is still needed.`,
      }),
    );
  }

  /** Whether a stage round exists because merging the target branch conflicted. */
  private resolvesConflict(run: Run, sr: StageRun): boolean {
    // `rollback` starts the round right after the one that failed.
    const rounds = this.store.listStageRuns(run.id);
    const before = rounds[rounds.findIndex((s) => s.id === sr.id) - 1];
    return before?.failReason === 'conflict';
  }

  /** What is wrong with a merge an agent was to resolve; null when it is ready to commit. */
  private async unresolvedMerge(workdir: string, merge: ConflictMerge): Promise<string | null> {
    if (!(await isMerging(workdir))) {
      // Committed by the agent itself: against the rules, but merged all the same.
      if (await isAncestor(workdir, merge.targetHead, 'HEAD')) return null;
      const subject = mergeSubject(merge);
      return t({
        zh: `工作目录里合并${zhAfter(subject)} 的操作被中止了。不要执行 git merge --abort、git reset 或 git commit；下一次尝试前 Master 会重新开始合并。`,
        en: `The merge of ${subject} in the working directory was given up. Do not run git merge --abort, git reset or git commit; the Master starts the merge again before the next attempt.`,
      });
    }
    const left = await filesWithConflictMarkers(workdir, merge.files);
    if (left.length === 0) return null;
    const markers = t({
      zh: `这些文件里还有冲突标记（<<<<<<<、=======、>>>>>>>）：${joinList(left)}。`,
      en: `These files still have conflict markers (<<<<<<<, =======, >>>>>>>): ${joinList(left)}.`,
    });
    if (merge.source === 'remote') {
      return t({
        zh: `${markers}请解决这些冲突，删掉所有冲突标记，同时保留本地 ${merge.target} 的改动和${zhAfter(mergeSubject(merge))} 带来的改动。`,
        en: `${markers} Resolve those conflicts and remove every conflict marker, keeping both the changes of the local ${merge.target} and those ${mergeSubject(merge)} brings.`,
      });
    }
    return t({
      zh: `${markers}请解决这些冲突，删掉所有冲突标记，同时保留 ${merge.target} 的改动和本需求的改动。`,
      en: `${markers} Resolve those conflicts and remove every conflict marker, keeping both the changes of ${merge.target} and those of this requirement.`,
    });
  }

  private async runReviewTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    initial: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    let task = initial;
    // The commit the review started on, which the work goes back to after it.
    let head = task.baseCommit;
    if (head) {
      // Started before: a stop in the middle of the review normally put the work back there
      // (`discardInFlight`), or starting to execute again did (`checkWorkspace`); when
      // neither could (the worktree was gone, say), what that reviewer left goes now, before this
      // one looks.
      await this.discardCheckerWork(run, task, head, 'review');
    } else {
      // Recorded before the reviewer runs, so that what it leaves behind can be dropped also when
      // the Master stops in the middle (a pause, an upgrade, a crash).
      head = await revParse(workdir, 'HEAD');
      task = this.store.updateTask(task.id, { baseCommit: head });
    }
    this.checkAbort(signal);
    const base = await this.reviewBase(run, head);
    const stat = await diffStat(workdir, base);
    const related = await this.prepareRelatedSnapshots(run, sr, signal);
    const ctx: PromptContext = {
      ...this.promptContext(run, sr, eff, []),
      repoEnvironment: await this.repoEnvironment(run, workdir),
      relatedRepos: related,
    };
    this.checkAbort(signal);
    let prompt = reviewPrompt(
      ctx,
      base,
      stat,
      this.passedCommandsAt(run, head),
      this.previousReview(run, sr),
    );
    // Not the previous round's review: what went wrong with this round's last attempt (e.g. the
    // output format), or a human's note when retrying.
    if (task.pendingFeedback) {
      prompt += t({
        zh: `\n## 上一次评审没有完成\n\n下面是上一次评审输出的问题，或人工重试时的补充说明：\n\n${task.pendingFeedback}\n`,
        en: `\n## The previous review did not complete\n\nBelow are the problems with the previous review's output, or a human's note from the retry:\n\n${task.pendingFeedback}\n`,
      });
    }

    const { attempt, result } = await this.execute(run, task, agent, adapter, {
      prompt,
      outputSchema: REVIEW_REPORT_JSON_SCHEMA,
      timeoutMs: this.agentTimeoutMs(eff, agent),
      // A reviewer runs the work's tests and tools as the coding agent does.
      repoEnv: true,
      addDirs: related.map((r) => r.path),
      signal,
    });

    // A reviewer must not change code; drop anything it left behind, its commits too, which
    // would otherwise be merged unreviewed.
    await this.discardCheckerWork(run, task, head, 'review');
    this.checkAbort(signal);

    if (result.status !== 'completed')
      return this.agentError(run, eff, task, attempt, result, signal);
    const report = parseReport(ReviewReportSchema, result.structured, result.finalMessage);
    if (!report.ok) {
      return this.rework(run, eff, task, attempt, formatFeedback(report.error));
    }
    const text = formatReviewIssues(report.value);
    const mustFix = report.value.issues.filter((i) => i.severity === 'must');
    this.store.tx(() => {
      this.saveArtifact(run, sr, 'review', 'review', text);
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'review',
        name: t({ zh: '代码评审', en: 'Code review' }),
        passed: mustFix.length === 0,
        detail: text,
      });
      this.store.updateAttempt(attempt.id, { outcome: 'passed' });
      this.store.updateTask(task.id, { status: 'passed', pendingFeedback: null });
      if (mustFix.length > 0) {
        this.store.updateStageRun(sr.id, {
          status: 'failed',
          failReason: 'review',
          failFeedback: text,
          endedAt: nowIso(),
        });
        this.store.event(run.id, 'stage.failed', { stageId: sr.stageId, reason: 'review' });
      }
    });
  }

  /**
   * Acceptance: an agent uses what the work built and checks the goal's acceptance criteria one by
   * one, with evidence (`acceptancePrompt`). It runs with its own permission, as checking means
   * running commands, yet changes nothing: as after a review, the worktree goes back to the commit
   * the acceptance started on, whether its agent finished or not (`discardCheckerWork`), and a
   * stop halfway does the same (`discardInFlight`). Its report is saved as the round's
   * `acceptance` artifact (the report as JSON) and as a check. A fail verdict fails the stage with
   * the failed criteria and their evidence, which `rollback` hands to `failTarget` (`on_fail` or
   * the nearest earlier agent stage), counted toward max_loops; a pass passes the stage, or with a
   * gate waits for its approval (`executeTasks`).
   *
   * With `serve: true`, the agent checks against the repo's service (`withStageService`): its
   * environment gets the service's `PORT` and `ARES1_SERVICE_URL` over the agents' own, and its
   * prompt the address. However the agent ends, the service is stopped before the worktree goes
   * back. A service that does not become ready fails the stage as in a command stage, without
   * running the agent (`serviceNotReady`). A repo that registers no start command gets
   * `stage.no_service`, and the agent checks without a service, as its prompt says.
   */
  private async runAcceptanceTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    initial: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    let task = initial;
    // The commit the acceptance started on, which the work goes back to after it.
    let head = task.baseCommit;
    if (head) {
      // Started before (a rework, a retry, a stop halfway): what the previous agent left goes
      // before this one looks, when nothing put it back yet.
      await this.discardCheckerWork(run, task, head, 'acceptance');
    } else {
      // Recorded before the agent runs, so that what it leaves behind can be dropped also when the
      // Master stops in the middle (a pause, an upgrade, a crash).
      head = await revParse(workdir, 'HEAD');
      task = this.store.updateTask(task.id, { baseCommit: head });
    }
    this.checkAbort(signal);
    const base = await this.reviewBase(run, head);
    const stat = await diffStat(workdir, base);
    // Before the service starts, which waits for nothing of them.
    const related = await this.prepareRelatedSnapshots(run, sr, signal);
    const ctx: PromptContext = {
      ...this.promptContext(run, sr, eff, []),
      repoEnvironment: await this.repoEnvironment(run, workdir),
      relatedRepos: related,
    };
    this.checkAbort(signal);
    const previous = this.previousAcceptance(run, sr);
    const runEnv = this.runEnv(run);
    let served: Served<{ attempt: Attempt; result: AgentResult }>;
    try {
      served = await this.withStageService(run, sr, eff, runEnv, signal, (service) => {
        let prompt = acceptancePrompt(ctx, base, stat, service, previous);
        // Not the previous round's result: what went wrong with this round's last attempt (e.g.
        // the output format), or a human's note when retrying.
        if (task.pendingFeedback) {
          prompt += t({
            zh: `\n## 上一次验收没有完成\n\n下面是上一次验收输出的问题，或人工重试时的补充说明：\n\n${task.pendingFeedback}\n`,
            en: `\n## The previous acceptance did not complete\n\nBelow are the problems with the previous acceptance's output, or a human's note from the retry:\n\n${task.pendingFeedback}\n`,
          });
        }
        return this.execute(run, task, agent, adapter, {
          prompt,
          outputSchema: ACCEPTANCE_REPORT_JSON_SCHEMA,
          timeoutMs: this.agentTimeoutMs(eff, agent),
          // Uses what the work built, as its commands and service do.
          repoEnv: true,
          // Over the agents' own environment: the service's address, and still no credentials.
          ...(service ? { env: service.env } : {}),
          // `ares1-run`'s containers on the network of the service's, to reach it at the same
          // address. A service on this machine (the repo registered its image only after the
          // service started) is reached from this machine alone, as the prompt says.
          ...(service?.container ? { serviceContainer: service.container } : {}),
          addDirs: related.map((r) => r.path),
          signal,
        });
      });
    } finally {
      // Checking must not change the work: drop whatever the agent left, its commits too, which
      // would otherwise be merged unreviewed. Also when it errs or is stopped halfway (a pause
      // puts it back again, `discardInFlight`, finding nothing left), and only once the service
      // is gone (`withStageService`), so that nothing writes to the worktree after.
      await this.discardCheckerWork(run, task, head, 'acceptance');
    }
    this.checkAbort(signal);

    if (served.kind === 'not_ready') {
      // Its agent never ran: like a command stage's, back to on_fail with the service's output.
      return this.serviceNotReady(run, sr, served.command, served.failure, runEnv.env, task);
    }
    // Never the case: stopped before the agent started, `checkAbort` has thrown.
    if (served.kind === 'aborted') return;
    const { attempt, result } = served.value;
    if (result.status !== 'completed')
      return this.agentError(run, eff, task, attempt, result, signal);
    const report = parseReport(AcceptanceReportSchema, result.structured, result.finalMessage);
    if (!report.ok) {
      return this.rework(run, eff, task, attempt, formatFeedback(report.error));
    }
    const passed = report.value.verdict === 'pass';
    this.store.tx(() => {
      this.saveArtifact(
        run,
        sr,
        'acceptance',
        'acceptance',
        `${JSON.stringify(report.value, null, 2)}\n`,
        'json',
      );
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'acceptance',
        name: t({ zh: '验收', en: 'Acceptance' }),
        passed,
        detail: formatAcceptanceReport(report.value),
      });
      this.store.updateAttempt(attempt.id, { outcome: 'passed' });
      this.store.updateTask(task.id, { status: 'passed', pendingFeedback: null });
      if (!passed) {
        this.store.updateStageRun(sr.id, {
          status: 'failed',
          failReason: 'acceptance',
          failFeedback: formatAcceptanceFailures(report.value),
          endedAt: nowIso(),
        });
        this.store.event(run.id, 'stage.failed', { stageId: sr.stageId, reason: 'acceptance' });
      }
    });
  }

  /**
   * Requirement assessment: a read-only agent judges the goal and answers go / ask / drop.
   * go: the task passes, the stage passes (or waits for its approval). ask: the Run blocks until a
   * human replies (`reply`), then the task runs again with the discussion; when nobody replies
   * within the stage's `reply_timeout_hours` (`checkReplyTimeouts`; right away for 0) the task
   * runs again to decide on its own, go or drop. drop (only after a human reply or a timeout):
   * the Run ends as dropped.
   */
  private async runAssessTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    task: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    const related = await this.prepareRelatedSnapshots(run, sr, signal);
    const ctx: PromptContext = {
      ...this.promptContext(run, sr, eff, []),
      relatedRepos: related,
    };
    const { attempt, result } = await this.execute(run, task, agent, adapter, {
      prompt: assessPrompt(ctx, run.discussion, task.pendingFeedback),
      outputSchema: ASSESS_REPORT_JSON_SCHEMA,
      timeoutMs: this.agentTimeoutMs(eff, agent),
      readOnly: true,
      // Read-only agents read them too: an assessment judges the goal against their code.
      addDirs: related.map((r) => r.path),
      signal,
    });

    // Read-only by the CLI; still, nothing an assessment leaves behind is kept.
    if (await this.workdirChanged(run, workdir)) {
      await this.resetWorkdir(run, workdir, 'HEAD');
      this.store.event(run.id, 'assess.changes_discarded', { attemptId: attempt.id });
    }
    this.checkAbort(signal);

    if (result.status !== 'completed')
      return this.agentError(run, eff, task, attempt, result, signal);
    const report = parseReport(AssessReportSchema, result.structured, result.finalMessage);
    if (!report.ok) {
      return this.rework(run, eff, task, attempt, formatFeedback(report.error));
    }
    const problem = assessmentProblem(report.value, run.discussion);
    if (problem) return this.rework(run, eff, task, attempt, problem);
    const entry = takeAssessment(report.value, run.discussion, { stageRunId: sr.id, at: nowIso() });
    const detail = formatAssessment(entry);
    const waitHours = replyTimeoutHours(eff.def);
    this.store.tx(() => {
      this.saveArtifact(
        run,
        sr,
        'assessment',
        'assessment',
        assessmentArtifact(entry, run.discussion),
      );
      this.store.updateRun(run.id, { discussion: [...run.discussion, entry] });
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'assess',
        name: t({ zh: '需求评估', en: 'Requirement assessment' }),
        passed: entry.verdict !== 'ask',
        detail,
      });
      this.store.updateAttempt(attempt.id, { outcome: 'passed' });
      this.store.event(run.id, 'assess.result', {
        verdict: entry.verdict,
        proposedDrop: entry.proposedDrop,
        revised: entry.revisedGoal !== null,
        ...(entry.decidedAlone ? { decidedAlone: true } : {}),
      });
      if (entry.verdict === 'ask' && waitHours === 0) {
        // The stage does not wait for replies: the next round decides on its own right away,
        // without blocking (nobody is asked to reply).
        this.resumeAlone(this.store.getRun(run.id), 0, task.id);
        return;
      }
      if (entry.verdict === 'ask') {
        // Runs again once a human replied, or nobody did in time; the discussion carries
        // everything it needs.
        this.store.updateTask(task.id, {
          status: 'pending',
          retries: 0,
          sessionId: null,
          sessionAgentId: null,
          pendingFeedback: null,
        });
        const timeout =
          waitHours === null
            ? ''
            : t({
                zh: `\n\n${waitText(waitHours)}内没有人回复的话，评估会自己决定：写明做了哪些假设后开工，或者给出不做的结论。`,
                en: `\n\nIf nobody replies within ${waitText(waitHours)}, the assessment decides on its own: it goes ahead with its assumptions written down, or concludes not to do it.`,
              });
        const message = entry.proposedDrop
          ? t({
              zh: `需求评估认为不该做，请确认：\n\n${detail}\n\n回复后 Master 会带着讨论重新评估；同意不做也请回复说明。${timeout}`,
              en: `The requirement assessment thinks this should not be done; please confirm:\n\n${detail}\n\nAfter your reply the Master assesses again with the discussion; if you agree to drop it, reply saying so as well.${timeout}`,
            })
          : t({
              zh: `需求评估有疑问，等你回复：\n\n${detail}\n\n回复后 Master 会带着讨论重新评估；同意不做也请回复说明。${timeout}`,
              en: `The requirement assessment has questions and waits for your reply:\n\n${detail}\n\nAfter your reply the Master assesses again with the discussion; if you agree to drop it, reply saying so as well.${timeout}`,
            });
        this.block(run.id, {
          kind: 'discussion',
          message,
          taskId: task.id,
          stageRunId: sr.id,
        });
        return;
      }
      this.store.updateTask(task.id, { status: 'passed', pendingFeedback: null });
      // go: the next step passes the stage or asks for its approval.
      if (entry.verdict === 'drop') {
        // A human agreed not to do it, or nobody replied in time and the assessment decided so:
        // no approval of this stage, the Run ends here, in the same transaction, so nothing can
        // resume it into the next stage.
        this.passStage(run, sr);
        this.setStatus(run.id, 'dropped', { queuePos: null, finishedAt: nowIso() });
      }
    });
    // Wake up at the new discussion's deadline.
    if (entry.verdict === 'ask' && waitHours) this.checkReplyTimeouts();
    // Nothing was done in the workspace. The Run has ended, so nothing stops the wait for the
    // repo's merge lock; a shutdown stops the Run holding it.
    if (entry.verdict === 'drop') {
      await this.withMergeLock(run, undefined, () => this.removeMergedWorkspace(run));
    }
  }

  /**
   * The plan of an agent stage with `planning: llm`, its first task in every round: the stage's
   * agent, read-only, splits the stage into ordered work tasks (`PlanReportSchema`), which then
   * run one after another, each checked and committed on its own, with the stage's agent. The
   * work tasks are created in the transaction that passes the plan, so a round has either its
   * plan still to do or all its work tasks: a plan stopped halfway (a pause, a restart) runs
   * again and leaves no task behind. A plan that errors, or whose output does not match the
   * format, is handled by `on_agent_error` (`agentError`), and no work task is created; the
   * format's problems go to the next attempt. Nothing is checked or committed. From round 2 on,
   * every attempt reads the previous round's plan and results (`previousPlan`).
   */
  private async runPlanTask(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    task: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    signal: AbortSignal,
  ): Promise<void> {
    const workdir = this.workdir(run);
    const repo = this.store.getRepo(run.repoId);
    const related = await this.prepareRelatedSnapshots(run, sr, signal);
    const ctx: PromptContext = {
      ...this.promptContext(run, sr, eff, stageVerifyCommands(eff.def, repo.verifyCommands)),
      relatedRepos: related,
    };
    const { attempt, result } = await this.execute(run, task, agent, adapter, {
      prompt: planPrompt(ctx, task.pendingFeedback, this.previousPlan(run, sr)),
      outputSchema: PLAN_REPORT_JSON_SCHEMA,
      timeoutMs: this.agentTimeoutMs(eff, agent),
      readOnly: true,
      addDirs: related.map((r) => r.path),
      signal,
    });

    // Read-only by the CLI; still, nothing a plan leaves behind is kept.
    if (await this.workdirChanged(run, workdir)) {
      await this.resetWorkdir(run, workdir, 'HEAD');
      this.store.event(run.id, 'plan.changes_discarded', { attemptId: attempt.id });
    }
    this.checkAbort(signal);

    if (result.status !== 'completed')
      return this.agentError(run, eff, task, attempt, result, signal);
    const name = t({ zh: '拆分任务', en: 'Plan' });
    const report = parseReport(PlanReportSchema, result.structured, result.finalMessage);
    if (!report.ok) {
      const feedback = formatFeedback(report.error);
      const current = this.store.tx(() => {
        this.store.addCheck({
          runId: run.id,
          stageRunId: sr.id,
          attemptId: attempt.id,
          kind: 'plan',
          name,
          passed: false,
          detail: feedback,
        });
        return this.store.updateTask(task.id, { pendingFeedback: feedback });
      });
      return this.agentError(
        run,
        eff,
        current,
        attempt,
        { ...result, status: 'failed', error: report.error },
        signal,
      );
    }
    const planned = report.value.tasks;
    // The stage's agent does the work, also when another one made the plan: its one `agent`, or
    // the candidate chosen when the round started (`agent.selected`), whom the plan ran with first.
    const agentId = eff.def.agent ?? this.triedAgents(task)[0] ?? task.agentId;
    this.store.tx(() => {
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: attempt.id,
        kind: 'plan',
        name,
        passed: true,
        detail: formatPlan(report.value),
      });
      this.store.updateAttempt(attempt.id, { outcome: 'passed' });
      this.store.updateTask(task.id, { status: 'passed', pendingFeedback: null });
      for (const step of planned) {
        this.store.createTask({
          runId: run.id,
          stageRunId: sr.id,
          title: step.title,
          instructions: step.instructions,
          agentId,
        });
      }
      this.store.event(run.id, 'stage.planned', {
        stageId: sr.stageId,
        round: sr.round,
        taskId: task.id,
        tasks: planned.map((step) => step.title),
      });
    });
  }

  /**
   * What a review compares the Run's work against: where its branch and the target branch last
   * met. That is the Run's base until the Run merges the target branch in (resolving a conflict),
   * and the target's commit merged from then on, so that the target's own changes are not
   * reviewed as the Run's. The Run's base when the target branch went somewhere stranger.
   */
  private async reviewBase(run: Run, head: string): Promise<string> {
    const repo = this.store.getRepo(run.repoId);
    const met = await mergeBase(repo.path, repo.targetBranch, head).catch(() => null);
    if (!run.baseCommit) return met ?? head;
    if (met && (await isAncestor(repo.path, run.baseCommit, met))) return met;
    return run.baseCommit;
  }

  /** From round 2 on: the latest review saved by an earlier round of this review stage. */
  private previousReview(run: Run, sr: StageRun): PreviousReview | undefined {
    return this.previousRound(run, sr, 'review');
  }

  /** From round 2 on: the latest result saved by an earlier round of this acceptance stage. */
  private previousAcceptance(run: Run, sr: StageRun): PreviousAcceptance | undefined {
    return this.previousRound(run, sr, 'acceptance');
  }

  /**
   * From round 2 on: the latest artifact `name` saved by an earlier round of the stage, as text
   * (`artifactText`), with that round.
   */
  private previousRound(
    run: Run,
    sr: StageRun,
    name: string,
  ): { round: number; text: string } | undefined {
    if (sr.round <= 1) return undefined;
    const rounds = new Map(
      this.store
        .listStageRuns(run.id)
        .filter((s) => s.stageId === sr.stageId && s.id !== sr.id)
        .map((s) => [s.id, s.round]),
    );
    const artifact = this.store
      .listArtifacts(run.id)
      .findLast((a) => a.name === name && a.stageRunId !== null && rounds.has(a.stageRunId));
    if (!artifact?.stageRunId) return undefined;
    return {
      round: rounds.get(artifact.stageRunId) ?? sr.round - 1,
      text: artifactText(artifact),
    };
  }

  /**
   * Start the agent, stream its events, and persist the attempt (`runAgent`). An agent given the
   * repo's environment (`repoEnv`) of a repo that registered an image gets `ares1-run` first in
   * its PATH (`writeAgentRunScript`), which is gone again once the agent is, every container it
   * started too, before this returns: nothing of it writes in the worktree after.
   */
  private async execute(
    run: Run,
    task: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    opts: ExecuteOptions,
  ): Promise<{ attempt: Attempt; result: AgentResult }> {
    this.checkAbort(opts.signal);
    // Before the attempt is recorded, so that a failure here leaves no attempt running.
    const script = opts.repoEnv
      ? this.writeAgentRunScript(run, opts.env !== undefined, opts.serviceContainer)
      : null;
    try {
      return await this.runAgent(run, task, agent, adapter, opts, script?.binDir);
    } finally {
      if (script) await this.removeAgentRunScript(run, script);
    }
  }

  /**
   * `ares1-run` for an agent of the Run that works on its code or checks it, when its repo
   * registered an image (`writeRunScript`), in the Run's directory under the data directory, with
   * the image and the docker executable config.yaml names now, the names of the repo's variables
   * and, with a service (`service`), its `PORT` and `ARES1_SERVICE_URL`; with the service in a
   * container (`serviceContainer`), on that container's network. Its containers mount the Run's
   * temporary directory (`runTmpDir`, made here) and get it as TMPDIR, as the agent and the Run's
   * commands do. null for a repo without an image, whose agents get nothing of it.
   */
  private writeAgentRunScript(
    run: Run,
    service: boolean,
    serviceContainer: string | undefined,
  ): RunScript | null {
    const image = this.store.getRepo(run.repoId).container?.image;
    if (!image) return null;
    return writeRunScript({
      dir: runScriptDir(this.deps.paths.agentRunDir, run.id),
      runId: run.id,
      workdir: this.workdir(run),
      image,
      bin: dockerBin(this.cfg.master.bins),
      // Silent: what is wrong with the file is warned about by `agentEnv` right after.
      names: Object.keys(readRepoEnv(this.deps.paths, run.repoId, () => {})),
      tokenVars: hostTokenEnvNames(this.cfg.master),
      service,
      ...(serviceContainer ? { network: serviceContainer } : {}),
      tmpDir: this.runTmpDir(run),
      env: process.env,
    });
  }

  /**
   * Removes `ares1-run` once its agent ended, and then every container it started (by its name,
   * `RunScript.prefix`) that is still there: one the agent left running in the background, or
   * whose docker CLI was killed. Only when the script left its mark (`RunScript.marker`), which it
   * does before it starts any container, or the last Master left the Run's with one
   * (`leftRunContainers`): an agent that never ran it waits for no docker. Through the same docker
   * executable, with the environment of the docker CLI of the Run's commands (`dockerCliEnv`):
   * none of the repo's variables.
   */
  private async removeAgentRunScript(run: Run, script: RunScript): Promise<void> {
    const left = this.leftRunContainers.delete(run.id);
    const used = runScriptUsed(script.dir);
    removeRunScript(script.dir);
    if (!used && !left) return;
    await removeContainersNamed(
      script.bin,
      script.prefix,
      dockerCliEnv(this.deps.paths.agentGhConfigDir, hostTokenEnvNames(this.cfg.master)),
    );
  }

  /** `execute` with the agent's `ares1-run` directory (`binDir`) when it has one. */
  private async runAgent(
    run: Run,
    task: Task,
    agent: AgentConfig,
    adapter: AgentAdapter,
    opts: ExecuteOptions,
    binDir: string | undefined,
  ): Promise<{ attempt: Attempt; result: AgentResult }> {
    // Before the attempt is recorded, so that a failure here leaves no attempt running.
    const env = { ...this.agentEnv(opts.repoEnv ? run : undefined, binDir), ...opts.env };
    // What the agent may quote of its repo's variables and secret files: masked in its raw log,
    // its events and its result before any of them is kept or used. Whatever its environment:
    // the secret files are in the worktree, which read-only agents read too.
    const secrets = this.runSecrets(run);
    const mask = secretMasker(secrets);
    const stderr = secretStream(secrets);
    const attemptId = newId('att');
    const logPath = join(this.runLogDir(run.id), `${attemptId}.jsonl`);
    const effort = agentEffort(agent) ?? null;
    this.store.tx(() => {
      this.store.createAttempt({
        id: attemptId,
        taskId: task.id,
        runId: run.id,
        agentId: agent.id,
        model: agent.model,
        effort,
        prompt: opts.prompt,
        logPath,
        sessionId: opts.resume ?? null,
      });
      this.store.updateTask(task.id, { status: 'running' });
      this.store.event(run.id, 'attempt.started', {
        attemptId,
        taskId: task.id,
        agentId: agent.id,
        model: agent.model,
        effort,
        resume: Boolean(opts.resume),
      });
    });

    // Keep the normalized events so the dashboard can show history before live output.
    const eventsPath = attemptEventsPath(logPath);
    mkdirSync(this.runLogDir(run.id), { recursive: true });
    let seq = 0;
    const record = (event: AgentEvent) => {
      const row: AgentEventRecord = { seq: ++seq, ts: nowIso(), event };
      try {
        appendFileSync(eventsPath, `${JSON.stringify(row)}\n`);
      } catch {
        // the live view still gets it; the raw log has everything anyway
      }
      this.live.emit('agent', { runId: run.id, attemptId, ...row });
    };
    const execution = adapter.start({
      workdir: this.workdir(run),
      prompt: opts.prompt,
      model: agent.model,
      effort: agent.effort,
      resumeSessionId: opts.resume,
      permission: opts.readOnly ? 'safe' : agent.permission,
      readOnly: opts.readOnly,
      ...(opts.addDirs?.length ? { addDirs: opts.addDirs } : {}),
      outputSchema: opts.outputSchema,
      timeoutMs: opts.timeoutMs,
      extraArgs: agent.args,
      env,
      logPath,
      secrets,
      onEvent: (event) => {
        if (event.type === 'session')
          this.store.updateAttempt(attemptId, { sessionId: event.sessionId });
        if (event.type === 'model') {
          this.store.tx(() => {
            this.store.updateAttempt(attemptId, { actualModel: event.model });
            this.store.event(run.id, 'attempt.model', { attemptId, model: event.model });
          });
        }
        if (event.type === 'stderr') {
          // Pieces of a stream, which may cut a value in two: held back until it is whole.
          const text = stderr.write(event.text);
          if (text) record({ type: 'stderr', text });
        } else if (event.type === 'message') {
          record({ type: 'message', text: mask(event.text) });
        } else if (event.type === 'tool') {
          record({ ...event, summary: mask(event.summary) });
        } else {
          record(event);
        }
      },
    });
    const onAbort = () => void execution.stop();
    opts.signal.addEventListener('abort', onAbort, { once: true });
    this.store.updateAttempt(attemptId, { pid: execution.pid ?? null, command: execution.command });

    let result: AgentResult;
    try {
      result = maskAgentResult(await execution.result, secrets, opts.outputSchema);
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
    }
    const rest = stderr.flush();
    if (rest) record({ type: 'stderr', text: rest });

    const cost = result.costUsd ?? estimateCost(agent, result.usage);
    const attempt = this.store.tx(() => {
      const a = this.store.updateAttempt(attemptId, {
        status: opts.signal.aborted ? 'stopped' : result.status,
        sessionId: result.sessionId ?? null,
        finalMessage: result.finalMessage,
        structured: result.structured ?? null,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cachedTokens: result.usage.cachedTokens,
        costUsd: cost ?? null,
        error: result.error ?? null,
        endedAt: nowIso(),
      });
      this.store.updateTask(task.id, {
        sessionId: result.sessionId ?? null,
        sessionAgentId: agent.id,
      });
      if (cost) {
        const current = this.store.getRun(run.id);
        this.store.updateRun(run.id, { costUsd: current.costUsd + cost });
      }
      this.store.event(run.id, 'attempt.finished', {
        attemptId,
        status: a.status,
        costUsd: cost,
        error: result.error,
      });
      // The API answered: the end of an outage of the agent a human was told of. One that hit a
      // limit or could not reach the API is told in waitForAgent, once its outcome says so.
      if (attemptApiContact(a) === 'answered') this.outages.answered(agent.id, 'run');
      // Ran to the end: the quota is back, the end of a time out of quota a human was told of.
      if (a.status === 'completed') this.quotas.answered(agent.id);
      return a;
    });
    this.checkAbort(opts.signal);
    return { attempt, result };
  }

  /**
   * The attempt did not pass: rework with feedback. After max_retries reworks, by
   * `on_exhausted`: `fail` ends the Run as failed, with the last feedback in its error (a Run from
   * an issue is redone with it); `human` blocks the Run for a human.
   */
  private async rework(
    run: Run,
    eff: EffectiveStage,
    task: Task,
    attempt: Attempt,
    feedback: string,
  ): Promise<void> {
    const retries = task.retries + 1;
    this.store.updateAttempt(attempt.id, { outcome: 'rework' });
    const { max_retries: maxRetries, on_exhausted: mode } = eff.escalate;
    if (retries > maxRetries) {
      // Like an agent error with nothing left to try: no checkAbort before failing the Run, which
      // ends either way; a pause or cancel meanwhile finds it finished.
      await this.failTask(run, task, retries, feedback);
      const notPassed =
        maxRetries > 0
          ? t({
              zh: `Task「${task.title}」返工 ${maxRetries} 次后仍未通过验收`,
              en: `Task "${task.title}" still does not pass after ${reworkTimes(maxRetries)}`,
            })
          : t({
              zh: `Task「${task.title}」未通过验收（max_retries: 0，不返工）`,
              en: `Task "${task.title}" does not pass (max_retries: 0, no rework)`,
            });
      if (mode === 'human') {
        this.block(run.id, {
          kind: 'task_failed',
          message: t({
            zh: `${notPassed}。最后一次的问题：\n${feedback}`,
            en: `${notPassed}. The last problems:\n${feedback}`,
          }),
          taskId: task.id,
        });
        return;
      }
      this.failRun(
        run.id,
        t({
          zh: `${notPassed}，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次的问题：\n${feedback}`,
          en: `${notPassed}, so the Run ended (on_exhausted: fail); the working directory and branch are kept. The last problems:\n${feedback}`,
        }),
      );
      return;
    }
    this.store.updateTask(task.id, { status: 'pending', retries, pendingFeedback: feedback });
    this.store.event(run.id, 'task.rework', { taskId: task.id, retries, feedback });
  }

  /**
   * The agent errored (failed, timed out): retry it after a backoff, up to `max_retries` times in
   * a row (counted apart from reworks). Then, by `on_agent_error`: `switch_agent` hands the task
   * to another agent, which gets as many retries; `human` blocks the Run for a human; when
   * nothing is left to try (`retry` and `switch_agent`), the Run ends as failed instead of
   * waiting for a human. An agent out of quota or rate-limited, or that could not reach its API,
   * is none of these: see `waitForAgent`.
   */
  private async agentError(
    run: Run,
    eff: EffectiveStage,
    task: Task,
    attempt: Attempt,
    result: AgentResult,
    signal: AbortSignal,
  ): Promise<void> {
    if (result.errorKind === 'rate_limited' || result.errorKind === 'unreachable') {
      return this.waitForAgent(run, eff, task, attempt, result, result.errorKind);
    }
    const error =
      result.error ?? t({ zh: `执行状态：${result.status}`, en: `Status: ${result.status}` });
    this.store.updateAttempt(attempt.id, { outcome: 'agent_error' });
    const { max_retries: maxRetries, on_agent_error: mode } = eff.escalate;

    const errors = this.errorsInARow(run, task);
    if (errors <= maxRetries) {
      const delayMs = backoffMs(this.backoff, errors);
      this.store.tx(() => {
        this.store.updateTask(task.id, { status: 'pending' });
        this.store.event(run.id, 'task.retry_after_error', {
          taskId: task.id,
          agentId: task.agentId,
          error,
          attempt: errors,
          delayMs,
        });
      });
      // Still counts as executing meanwhile, one of its repo's `concurrency.per_repo` Runs and of
      // the `concurrency.max_runs` in all; a pause, cancel or shutdown ends the wait at once.
      if (delayMs > 0) await delay(delayMs, undefined, { signal }).catch(() => {});
      this.checkAbort(signal);
      return;
    }

    const tried = this.triedAgents(task);
    if (mode === 'switch_agent') {
      const next = this.switchTarget(eff, task, tried);
      if (next) {
        this.store.tx(() => {
          this.store.updateTask(task.id, {
            status: 'pending',
            agentId: next.id,
            // Another agent cannot resume this one's session.
            sessionId: null,
            sessionAgentId: null,
          });
          this.store.event(run.id, 'task.agent_switched', {
            taskId: task.id,
            from: task.agentId,
            to: next.id,
            error,
          });
        });
        return;
      }
    }

    await this.failTask(run, task, task.retries, task.pendingFeedback);
    const failed = t({
      zh: `Agent ${task.agentId} 运行出错：${error}`,
      en: `Agent ${task.agentId} failed: ${error}`,
    });
    if (mode === 'human') {
      const note =
        maxRetries > 0
          ? t({
              zh: `\n\n已自动重试 ${maxRetries} 次，仍然出错。`,
              en: `\n\nIt still failed after ${retryTimes(maxRetries)}.`,
            })
          : '';
      this.block(run.id, {
        kind: 'agent_error',
        message: `${failed}${note}`,
        taskId: task.id,
      });
      return;
    }
    const retried = maxRetries > 0;
    const ended =
      mode === 'switch_agent'
        ? t({
            zh: `Task「${task.title}」执行出错：试过的 Agent（${joinList(tried)}）都出错了${retried ? `，每个都自动重试了 ${maxRetries} 次` : ''}，没有别的可用 Agent 了，Run 结束（on_agent_error: switch_agent）。`,
            en: `Task "${task.title}" kept failing: every agent tried (${joinList(tried)}) failed${retried ? `, each after ${retryTimes(maxRetries)}` : ''}, and no other agent can take over, so the Run ended (on_agent_error: switch_agent).`,
          })
        : t({
            zh: `Task「${task.title}」执行出错${retried ? `，自动重试 ${maxRetries} 次后仍然出错` : ''}，Run 结束（on_agent_error: retry）。`,
            en: `Task "${task.title}" failed${retried ? ` again after ${retryTimes(maxRetries)}` : ''}, so the Run ended (on_agent_error: retry).`,
          });
    this.failRun(
      run.id,
      t({
        zh: `${ended}\n最后一次：${failed}\n工作目录和分支已保留。`,
        en: `${ended}\nThe last one: ${failed}\nThe working directory and branch are kept.`,
      }),
    );
  }

  /**
   * The agent is out of quota or rate-limited (`rate_limited`), or could not reach its API
   * (`unreachable`: the network refused or dropped the request, or the API was overloaded). Both
   * pass on their own and say nothing about the requirement or the code: no retry is used up,
   * nobody is asked, and the Run does not fail, so its issue or proposal keeps its attempts.
   * A limit with `on_rate_limit: switch_agent` hands the task to another agent that can run the
   * stage, has not run the task yet and whose quota is there (`switchTarget` with `only`), which
   * goes on with it at once (`switchForQuota`); its event records when the agent left is expected
   * back. Otherwise, or when there is none, no other agent takes over: the task goes back to
   * pending with the same agent and feedback (a rework resumes the session of the attempt that
   * stopped, which knows what it did so far; the worktree keeps its changes, as after an agent
   * error), and the Run goes back to the head of the queue, no longer counting as executing until
   * it is tried again; other Runs go on meanwhile. A limit waits until the quota is expected back
   * (`rateLimitDelayMs`); an unreachable API by the backoff of `UNREACHABLE_WAIT` over the times
   * in a row the task's agent could not reach it, as long as it takes. The wait is in
   * `limitWaits`, and its `task.rate_limited` or `task.unreachable` event keeps it across a
   * Master restart (`restoreLimitWaits`), with when the series of waits began (`since`) and the
   * CLI's error. An outage of the agent that lasts, across its Runs and scouts, is told to a
   * human once, and once more when it is over (`outages`); so is a time out of quota that lasts
   * with work waiting for it (`quotas`, `checkQuotas`).
   */
  private waitForAgent(
    run: Run,
    eff: EffectiveStage,
    task: Task,
    attempt: Attempt,
    result: AgentResult,
    kind: AgentWaitKind,
  ): void {
    const now = this.now();
    const error = result.error ?? null;
    const next =
      kind === 'rate_limited' && eff.escalate.on_rate_limit === 'switch_agent'
        ? this.switchTarget(eff, task, this.triedAgents(task), 'only')
        : undefined;
    const wait = this.store.tx((): RunLimitWait | null => {
      this.store.updateAttempt(attempt.id, { outcome: kind });
      // An outage of the agent told once it lasts; a limit is an answer of its API, ending one.
      if (kind === 'unreachable') this.outages.unreachable(attempt.agentId, 'run');
      else this.outages.answered(attempt.agentId, 'run');
      // The attempts of the task in a row that hit the same, this one included.
      const series = outcomesInARow(this.store.listAttempts(task.id), kind);
      const since = series.since ?? attempt.startedAt;
      let delayMs: number;
      let resetAt: { resetAt: string | null } | undefined;
      if (kind === 'rate_limited') {
        const reset = result.retryAt ? Date.parse(result.retryAt) : Number.NaN;
        delayMs = rateLimitDelayMs(
          this.limitWait,
          now,
          Number.isNaN(reset) ? undefined : reset,
          series.count,
        );
        // The CLI's own reset time, when it gave one.
        resetAt = { resetAt: result.retryAt ?? null };
      } else {
        delayMs = backoffMs(this.unreachableWait, series.count);
      }
      const until = now + delayMs;
      if (next) {
        // When the agent left is expected back, as the Run would have waited for it.
        this.switchForQuota(run, task, attempt.agentId, next, {
          retryAt: new Date(until).toISOString(),
          delayMs,
          ...resetAt,
          error,
        });
        return null;
      }
      this.store.updateTask(task.id, { status: 'pending' });
      this.store.event(run.id, agentWaitEvent(kind), {
        taskId: task.id,
        agentId: attempt.agentId,
        // When the Run goes on.
        retryAt: new Date(until).toISOString(),
        delayMs,
        ...resetAt,
        since,
        error,
      });
      this.setStatus(run.id, 'queued', { queuePos: this.store.queueHead() });
      return { kind, agentId: attempt.agentId, until, since, error, began: Date.parse(since) };
    });
    if (wait) this.limitWaits.set(run.id, wait);
    // One more Run may wait for the quota (none when another agent took the task over): told
    // once the agent has been out of it long enough.
    if (kind === 'rate_limited') this.checkQuotas();
  }

  /**
   * How many times in a row the task's agent has errored, counting the attempt just made: its
   * attempts from the latest back while they are errors of this agent since a human last retried
   * the Run. An attempt that ran to the end (passed or sent back for rework), was stopped, or was
   * made by another agent starts the count again. Attempts that hit a quota or rate limit, or
   * could not reach the agent's API, are passed over: they neither count nor start the count
   * again.
   */
  private errorsInARow(run: Run, task: Task): number {
    const events = this.store.listEvents(run.id);
    const retried = events.findLast((e) => e.type === 'run.retry')?.id ?? 0;
    const since = new Set(
      events
        .filter((e) => e.id > retried && e.type === 'attempt.started')
        .map((e) => e.data.attemptId),
    );
    let errors = 0;
    for (const a of this.store.listAttempts(task.id).reverse()) {
      if (a.outcome === 'rate_limited' || a.outcome === 'unreachable') continue;
      if (a.outcome !== 'agent_error' || a.agentId !== task.agentId || !since.has(a.id)) break;
      errors++;
    }
    return errors;
  }

  /** The agents a task has run with, in the order it first did, its current one included. */
  private triedAgents(task: Task): string[] {
    return [...new Set([...this.store.listAttempts(task.id).map((a) => a.agentId), task.agentId])];
  }

  /**
   * Who takes over a task whose agent kept erroring or cannot run, or is out of quota; undefined
   * when nobody is left. A stage with `agent_candidates` switches only among them (the enabled
   * ones, in the list's order); one with a single `agent`, among all enabled agents (agents.yaml's
   * order). Agents out of quota (`quotas`) are passed over: `prefer` takes one of them still when
   * all are (an error or an agent that cannot run is no reason to wait); `only` never does (the
   * task left its agent for its quota, and another out of quota would not do better).
   */
  private switchTarget(
    eff: EffectiveStage,
    task: Task,
    tried: readonly string[],
    quota: 'prefer' | 'only' = 'prefer',
  ): AgentConfig | undefined {
    const readOnly = eff.def.kind === 'assess' || task.kind === 'plan';
    const agents = eff.def.agent_candidates
      ? eff.def.agent_candidates.flatMap((id) => this.cfg.agents.get(id) ?? [])
      : this.cfg.agents.values();
    // Each agent's quota is read from the store once.
    const limits = new Map<string, boolean>();
    const limited = (agent: AgentConfig) => {
      let out = limits.get(agent.id);
      if (out === undefined) {
        out = this.quotas.limit(agent.id) !== null;
        limits.set(agent.id, out);
      }
      return out;
    };
    return switchCandidate(
      agents,
      this.cfg.agents.get(task.agentId),
      new Set(tried),
      (agent) => {
        const adapter = this.deps.adapters.get(agent.cli);
        return (
          adapter !== undefined &&
          (!readOnly || adapter.supportsReadOnly === true) &&
          (quota === 'prefer' || !limited(agent))
        );
      },
      limited,
    );
  }

  /** Final failure: roll the worktree back to before the task. */
  private async failTask(run: Run, task: Task, retries: number, feedback: string | null) {
    if (task.baseCommit) {
      await this.resetWorkdir(run, this.workdir(run), task.baseCommit);
      this.store.updateRun(run.id, { headCommit: task.baseCommit });
    }
    this.store.updateTask(task.id, { status: 'failed', retries, pendingFeedback: feedback });
    this.store.event(run.id, 'task.failed', { taskId: task.id });
  }

  // =========================================================================
  // Stage transitions
  // =========================================================================

  private requestApproval(run: Run, sr: StageRun): void {
    this.store.tx(() => {
      const approval = this.store.createApproval(run.id, sr.id);
      this.store.updateStageRun(sr.id, { status: 'waiting_approval' });
      this.store.event(run.id, 'approval.requested', {
        approvalId: approval.id,
        stageId: sr.stageId,
      });
      // The issue has not said yet that the Run waits for this approval, even when it said so
      // of the last one and the Run came back to waiting before the issue was caught up: a
      // new comment says so before a command on the issue is read for it, so that no command
      // written for an earlier approval decides this one.
      if (run.issue) this.store.setIssueSynced(run.id, null);
      // Waiting for a human no longer counts as executing: the next queued Run takes its place.
      this.setStatus(run.id, 'waiting_approval');
    });
  }

  private afterApproval(run: Run, sr: StageRun, eff: EffectiveStage): void {
    const approval = this.store.latestApproval(sr.id);
    if (!approval || approval.status === 'pending') {
      this.setStatus(run.id, 'waiting_approval');
      return;
    }
    if (approval.status === 'approved') {
      if (eff.def.kind === 'merge') this.store.updateStageRun(sr.id, { status: 'executing' });
      else this.passStage(run, sr);
      return;
    }
    this.store.updateStageRun(sr.id, {
      status: 'failed',
      failReason: 'rejected',
      failFeedback: approval.comment,
      endedAt: nowIso(),
    });
    this.store.event(run.id, 'stage.failed', { stageId: sr.stageId, reason: 'rejected' });
  }

  private passStage(run: Run, sr: StageRun): void {
    this.store.updateStageRun(sr.id, { status: 'passed', endedAt: nowIso() });
    this.store.event(run.id, 'stage.passed', { stageId: sr.stageId, round: sr.round });
    if (sr.stageId !== mergeStageId(run)) return;
    // Past its merge: the Runs waiting for it have outlasted it.
    this.outlast(run.id);
    // Its work is in the target branch: a branch broken by itself is rechecked at once rather
    // than at the next check, so that the fix a Run merged lets the Runs waiting for it go on.
    // The check starts once this call is over, after the transaction it may be in.
    const repo = this.store.findRepo(run.repoId);
    if (repo && this.targetHealth(repo.name).status === 'broken') void this.checkTargetHealth();
  }

  private async advance(run: Run, sr: StageRun, signal: AbortSignal): Promise<void> {
    const stages = run.template.stages;
    const idx = stages.findIndex((s) => s.id === sr.stageId);
    const next = stages[idx + 1];
    if (next) {
      this.startStage(run, next.id, null);
      return;
    }
    await this.complete(run, signal);
  }

  /**
   * Go back to on_fail / on_reject, carrying the reason as feedback. Past max_loops rounds, by the
   * template's `on_exhausted` (`loopsExhausted`): `fail` ends the Run as failed, with the last
   * reason in its error; `human` blocks the Run for a human, whose retry grants one more round.
   */
  private rollback(run: Run, sr: StageRun): void {
    const def = run.template.stages.find((s) => s.id === sr.stageId);
    const reason = sr.failReason === 'rejected' ? 'reject' : 'fail';
    // Only review / acceptance / merge / command stages fail their checks or a merge
    // (failTarget); agent stages rework instead and reach here only after a rejected approval.
    // The fallback keeps rollbackTarget's rule.
    const target =
      (reason === 'fail' ? failTarget(run.template, sr.stageId) : null) ??
      rollbackTarget(run.template, sr.stageId, reason);
    const stageName = def?.name ?? sr.stageId;
    const rejected = reason === 'reject';
    const why = sr.failFeedback ?? t({ zh: '（没有说明）', en: '(no explanation)' });
    const maxLoops = effectiveMaxLoops(run.template, run.overrides) + run.extraLoops;
    const rounds = this.store.countStageRounds(run.id, target);
    if (rounds > maxLoops) {
      if (loopsExhausted(run.template) === 'human') {
        this.block(run.id, {
          kind: 'max_loops',
          message: t({
            zh: `阶段 ${target} 已执行 ${rounds} 轮，超过回退上限 ${maxLoops}。最后一次的原因：\n${sr.failFeedback ?? ''}`,
            en: `Stage ${target} has run ${rounds} rounds, over the rollback limit of ${maxLoops}. The last reason:\n${sr.failFeedback ?? ''}`,
          }),
          stageRunId: sr.id,
        });
        return;
      }
      const targetName = run.template.stages.find((s) => s.id === target)?.name ?? target;
      this.failRun(
        run.id,
        t({
          zh: `阶段「${targetName}」已执行 ${rounds} 轮，超过回退上限 ${maxLoops}，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次「${stageName}」${rejected ? '审批被驳回' : '没有通过'}：\n${why}`,
          en: `Stage "${targetName}" has run ${rounds} rounds, over the rollback limit of ${maxLoops}, so the Run ended (on_exhausted: fail); the working directory and branch are kept. The last time, "${stageName}" ${rejected ? 'was rejected at approval' : 'did not pass'}:\n${why}`,
        }),
      );
      return;
    }
    const feedback = t({
      zh: `「${stageName}」${rejected ? '审批被驳回' : '没有通过'}：\n${why}`,
      en: `"${stageName}" ${rejected ? 'was rejected at approval' : 'did not pass'}:\n${why}`,
    });
    this.store.event(run.id, 'stage.rollback', { from: sr.stageId, to: target });
    this.startStage(run, target, feedback);
  }

  /**
   * Command stage: the Master runs the stage's commands (`stageVerifyCommands`: its
   * `verify.commands`, otherwise the repo's verify commands) in the Run's worktree, without an
   * agent and without committing anything. When all pass, the stage passes, or with a gate waits
   * for its approval. When one fails, the stage fails with the command and the end of its output,
   * and `rollback` goes to `failTarget` (`on_fail` or the nearest earlier agent stage) with that as
   * feedback, counted toward max_loops like a review sending the work back. Whatever the commands
   * left in the worktree is discarded, commits they made included (`discardStageWork`), so that
   * an agent going on from here does not commit it with its work and the merge does not take it
   * in. Interrupted (a pause, a restart), the stage runs its commands again. So it does when the
   * failed command's output says a disk is full (`outOfDiskSpace`) and a look finds a disk low
   * (`fullDiskNeedsLowDisk`): no fault of the work, the Run goes back to the queue instead of
   * failing the stage (`requeueOnFullDisk`), the stage still executing, unless it went back for
   * that `MAX_ENOSPC_REQUEUES` times in a row, when the stage fails as above, the feedback saying
   * so. With no disk low, the stage fails as above.
   *
   * With `serve: true`, the commands run against the repo's service (`withStageService`): once it
   * answers, each command gets its `PORT` and `ARES1_SERVICE_URL`, and however the commands end
   * the service is gone before anything else happens to the worktree. When the repo registered an
   * image, the service runs in a container of it, and each command's container joins its network
   * (`commandOptions`), where the same address reaches it. Its container goes as the service ends
   * (`--rm`), so a service that exits by itself while the commands run leaves the next command a
   * network it cannot join, and docker exits 125 for it as for an image it cannot run: when the
   * service has ended by itself, that is the code's failure (`serviceExitedUnder`), and the stage
   * fails like a failed command, with the service's exit and the end of its output as feedback
   * (`formatServiceExited`) and a failed check saying the service exited; with the service still
   * running, the Run blocks on the image as for any 125 its probe could not run past
   * (`runInContainer`). A service that does not become ready
   * fails the stage like a failed command, and its commands do not run (`serviceNotReady`). A
   * repo that registers no start command gets `stage.no_service`, and the commands run without a
   * service. A stage with nothing to run starts none.
   */
  private async executeCommandStage(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    signal: AbortSignal,
  ): Promise<void> {
    const repo = this.store.getRepo(run.repoId);
    const workdir = this.workdir(run);
    const commands = stageVerifyCommands(eff.def, repo.verifyCommands);
    if (commands.length === 0) {
      // Nothing to run (the stage names no commands and the repo has none): it passes, like an
      // agent stage without verify commands.
      this.store.event(run.id, 'stage.no_commands', { stageId: sr.stageId });
      if (eff.gate) this.requestApproval(run, sr);
      else this.passStage(run, sr);
      return;
    }
    // A container's commands, and its service, need no node of this machine's.
    if (!repo.container && this.blockOnMissingNode(run, sr.id)) return;
    const before = await revParse(workdir, 'HEAD');
    this.checkAbort(signal);
    const runEnv = this.runEnv(run);
    const { env } = runEnv;
    // Stopped once the commands end, before their work is discarded below.
    const served = await this.withStageService(run, sr, eff, runEnv, signal, async (service) => {
      const results = await runCommands(commands, workdir, {
        timeoutMs: this.commandTimeoutMs(),
        logPath: join(this.runLogDir(run.id), `command-${sr.id}.log`),
        ...commandOptions(runEnv, service),
        signal,
      });
      // Here, before the service is stopped: after, it never says it ended by itself.
      return serviceExitedUnder(service, results);
    });
    // Also when interrupted: the commands run again later from the same commit.
    const discarded = await this.discardStageWork(run, before);
    if (discarded) {
      this.store.tx(() => {
        this.store.event(run.id, 'command.discarded_changes', {
          stageId: sr.stageId,
          ...discarded,
        });
      });
    }
    this.checkAbort(signal);
    if (served.kind === 'not_ready') {
      return this.serviceNotReady(run, sr, served.command, served.failure, env);
    }
    const { results, serviceExited }: StageCommands =
      served.kind === 'ran' ? served.value : { results: [], serviceExited: null };
    const failed = results.find((r) => !r.passed);
    // Not the code's failure: the stage stays executing and runs its commands again later.
    const missing = environmentBlock(failed, env);
    if (failed && missing) {
      this.recordStageChecks(run, sr, results);
      return this.blockOnEnvironment(run, failed.command, missing, 'verify', sr.id);
    }
    // Nor is a full disk, with a disk found low: back to the queue, to run the commands again once
    // there is room. At the limit, or with no disk low, as any failure.
    let fullDiskInARow: number | null = null;
    let checksRecorded = false;
    if (failed && outOfDiskSpace(failed.outputTail)) {
      this.recordStageChecks(run, sr, results);
      checksRecorded = true;
      const requeue = await this.requeueOnFullDisk(run, 'check', signal);
      if (requeue.requeued) return;
      this.checkAbort(signal);
      fullDiskInARow = requeue.inARow;
    }
    const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
    this.store.tx(() => {
      if (!checksRecorded) this.recordStageChecks(run, sr, results);
      if (failed) {
        const command = repo.serve?.command ?? '';
        const feedback = `${
          serviceExited
            ? formatServiceExited(
                serviceExited.exit,
                command,
                failed.command,
                serviceExited.outputTail,
              )
            : formatCommandFailure(failed)
        }${limit}`;
        if (serviceExited) {
          this.store.addCheck({
            runId: run.id,
            stageRunId: sr.id,
            attemptId: null,
            kind: 'command',
            name: t({ zh: `服务中途退出：${command}`, en: `The service exited: ${command}` }),
            passed: false,
            detail: feedback,
          });
        }
        this.store.updateStageRun(sr.id, {
          status: 'failed',
          failReason: 'check',
          failFeedback: feedback,
          endedAt: nowIso(),
        });
        this.store.event(run.id, 'stage.failed', { stageId: sr.stageId, reason: 'check' });
      }
    });
    if (failed) return;
    if (eff.gate) this.requestApproval(run, sr);
    else this.passStage(run, sr);
  }

  /**
   * Runs `body` for a stage with `serve: true` against the repo's service (`repo.serve`), started
   * in the Run's worktree on a free port of its own (`startService`, its output in
   * `serve-<stage round>.log`), once it answers; `body` gets it to hand its `env` (`PORT`,
   * `ARES1_SERVICE_URL`) on. However `body` ends (it returns, throws, a pause, a cancel, the
   * Master stopping: they abort `signal` and wait for the stage to return), the service's whole
   * process group is stopped, and gone, before this returns, so that it no longer writes to the
   * worktree when the caller puts the work back. A service that does not become ready stops
   * itself and `body` does not run (`not_ready`, for `serviceNotReady`), also when the Master
   * could not start it (no free port, a log it cannot write): `startService` never rejects, so
   * that this fails the stage rather than the Run. A service that answers
   * gets `stage.service_ready` with its address, which the dashboard shows with the round. Without
   * `serve: true` `body` runs without a service; a repo that registers no start command also gets
   * `stage.no_service`. Stopped before `body` could start: `aborted`. The service runs with the
   * environment of the Run's commands (`Engine.runEnv`), its repo's variables in it, whose values
   * and the repo's secret files' contents are masked in its log and output. When the repo
   * registered an image, it runs where the Run's commands do: in a container of it
   * (`serviceContainerName`, labelled as this Master's, `serviceContainerLabels`), its port
   * published on the same port of 127.0.0.1 here, so that `ARES1_SERVICE_URL` reaches it from an
   * agent on this machine as from a command's container, or an acceptance agent's `ares1-run`
   * container, that joins its network; the container is
   * removed as the service stops. A service that ends by itself while `body` runs takes its
   * container with it (`--rm`): `body` asks it whether it did (`RunningService.exited`) before
   * returning, since once stopped it no longer tells (a command stage's `serviceExitedUnder`).
   */
  private async withStageService<T>(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    runEnv: RepoCommandEnv,
    signal: AbortSignal,
    body: (service: RunningService | null) => Promise<T>,
  ): Promise<Served<T>> {
    const serve = eff.def.serve === true ? this.store.getRepo(run.repoId).serve : null;
    if (eff.def.serve === true && !serve) {
      this.store.tx(() => {
        this.store.event(run.id, 'stage.no_service', { stageId: sr.stageId, stageRunId: sr.id });
      });
    }
    if (!serve) {
      return signal.aborted ? { kind: 'aborted' } : { kind: 'ran', value: await body(null) };
    }
    let service: RunningService | null = null;
    // In a container, the docker CLI gets the environment it gets for the commands, without the
    // repo's variables, which go to the service in the container.
    const { container } = runEnv;
    // Before the container may exist: should this Master stop before removing it, the sweep
    // looks for it even once the repo no longer registers an image.
    if (container) this.store.setServiceContainersUsed(true);
    try {
      // Aborted while it starts, it stops itself and says so (`aborted`).
      const started = await startService({
        command: serve.command,
        cwd: this.workdir(run),
        env: runEnv.processEnv,
        ...(container
          ? {
              container: {
                image: container.image,
                bin: container.bin,
                env: container.env,
                tmpDir: container.tmpDir,
                name: serviceContainerName(run.id, sr.id),
                labels: serviceContainerLabels(this.deps.paths.home),
              },
            }
          : {}),
        secrets: runEnv.secrets,
        logPath: this.serveLogPath(run.id, sr.id),
        groupRecord: { logsDir: this.deps.paths.logsDir, runId: run.id, stageRunId: sr.id },
        readyPath: serve.readyPath,
        readyTimeoutMs: serve.readyTimeoutSeconds * 1000,
        signal,
      });
      if (!started.ok) return { kind: 'not_ready', command: serve.command, failure: started };
      service = started;
      const { url } = started;
      this.store.tx(() => {
        this.store.event(run.id, 'stage.service_ready', {
          stageId: sr.stageId,
          stageRunId: sr.id,
          url,
        });
      });
      if (signal.aborted) return { kind: 'aborted' };
      return { kind: 'ran', value: await body(service) };
    } finally {
      await service?.stop();
    }
  }

  /**
   * A stage's service that did not become ready (`withStageService`), recorded as a failed check
   * named after its start command. When it failed for the environment rather than for the code
   * (`serviceEnvironmentBlock`): on this machine, the shell could not find the program the start
   * command runs (in `env`'s PATH); in a container of the repo's image, no docker executable, an
   * image docker could not run, or that program not in the image; the Run blocks on the
   * environment and the stage stays executing, to start the service again later. Otherwise (the
   * Master could not start it, too) the stage fails like a failed command: the rollback goes to
   * `failTarget` with why and the end of the service's output as feedback, counted toward
   * max_loops. `task`: an acceptance's, whose agent did not run; it is cancelled with the stage
   * round, as the round's agent never will. Either way `stage.service_not_ready` records it, so
   * that the dashboard tells which start a round ended with when it started its service more than
   * once.
   */
  private serviceNotReady(
    run: Run,
    sr: StageRun,
    command: string,
    result: ServiceFailure,
    env: NodeJS.ProcessEnv,
    task?: Task,
  ): void {
    const feedback = formatServiceFailure(result, command);
    const block = serviceEnvironmentBlock(result, command, env);
    this.store.tx(() => {
      this.store.event(run.id, 'stage.service_not_ready', {
        stageId: sr.stageId,
        stageRunId: sr.id,
        reason: result.reason,
        exitCode: result.exitCode,
      });
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'command',
        name: t({ zh: `启动服务：${command}`, en: `Start the service: ${command}` }),
        passed: false,
        detail: feedback,
      });
      if (block) {
        this.blockOnEnvironment(run, command, block, 'serve', sr.id);
        return;
      }
      if (task) this.store.updateTask(task.id, { status: 'cancelled' });
      this.store.updateStageRun(sr.id, {
        status: 'failed',
        failReason: 'check',
        failFeedback: feedback,
        endedAt: nowIso(),
      });
      this.store.event(run.id, 'stage.failed', { stageId: sr.stageId, reason: 'check' });
    });
  }

  /**
   * Merge stage: bring in the latest target branch, try loading the repo's own templates when the
   * Run changed them (a broken one goes back to an agent stage to fix, so that it never reaches
   * the target branch), re-run checks if the target moved, then fast-forward the target branch.
   * A conflict goes back to an agent stage to resolve, or ends the Run when no agent stage can
   * (`mergeConflict`). A sync or a check that failed for a full disk (`outOfDiskSpace`; a check
   * only with a disk found low, `fullDiskNeedsLowDisk`) sends the Run back to the queue instead
   * (`requeueOnFullDisk`), a merge just made given up, to do the stage again once there is room.
   * Holds the repo's merge lock throughout (`withMergeLock`), the checks included: the Runs of a
   * repo executing side by side merge one at a time, and each brings in what the ones before it
   * merged.
   */
  private executeMerge(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    signal: AbortSignal,
  ): Promise<void> {
    return this.withMergeLock(run, signal, () => this.mergeHoldingLock(run, sr, eff, signal));
  }

  /** `executeMerge` once it holds the merge lock. */
  private async mergeHoldingLock(
    run: Run,
    sr: StageRun,
    eff: EffectiveStage,
    signal: AbortSignal,
  ): Promise<void> {
    // Nothing to merge, nor a pull request to open (deliver: pr), for GitHub's commit that the
    // target branch has by now.
    const elsewhere = run.mergeRemote ? await this.mergedRemoteElsewhere(run, signal) : null;
    this.checkAbort(signal);
    if (elsewhere) return this.completeMergedRemote(run, sr, elsewhere, true);
    const repo = this.store.getRepo(run.repoId);
    const workdir = this.workdir(run);
    const target = repo.targetBranch;
    if (await this.workdirChanged(run, workdir)) {
      await this.resetWorkdir(run, workdir, 'HEAD');
      this.store.event(run.id, 'merge.discarded_changes', {});
    }
    const targetHead = await revParse(repo.path, target);
    const head = await revParse(workdir, 'HEAD');
    this.checkAbort(signal);

    let synced = false;
    if (!(await isAncestor(workdir, targetHead, head))) {
      const message = redactForGitHub(
        `Merge ${target} into ${run.branch}`,
        undefined,
        this.runSecrets(run),
      );
      const merged = await this.mergeInto(run, workdir, () =>
        mergeOrAbort(workdir, targetHead, message),
      );
      this.checkAbort(signal);
      if (!merged.ok) return this.mergeConflict(run, sr, target, targetHead, merged, signal);
      synced = true;
      this.store.event(run.id, 'merge.synced', { target, targetHead });
    }

    const head2 = await revParse(workdir, 'HEAD');
    this.checkAbort(signal);
    // Keep broken templates out of the target branch: the repo's own templates take effect from
    // there (`RepoWorkflows`), where a broken one leaves the repo's Runs with an older version or
    // none. The work goes back to be fixed instead, as when a check fails. A merge of the target
    // branch just made is kept and taken as checked, like after failed checks: the agent fixing
    // the templates works on top of it.
    const broken = await this.brokenRepoTemplates(repo.name, workdir, targetHead, head2);
    this.checkAbort(signal);
    if (broken.length > 0) {
      this.failOnBrokenTemplates(run, sr, target, head2, broken);
      return;
    }

    // Check what has not been checked yet: the target's new commits just merged in, or commits
    // made outside an agent task (e.g. a conflict resolved by hand). Until the checks finish the
    // merge commit is not accepted, so an interruption resets to before it and syncs again.
    if (synced || (run.headCommit !== null && head2 !== run.headCommit)) {
      const commands = stageVerifyCommands(eff.def, repo.verifyCommands);
      // Blocked on the environment, the merge stage goes on later like after an interruption:
      // a merge of the target branch made just now is given up and done again then.
      const giveUpSync = async () => {
        if (synced && run.headCommit) await this.resetWorkdir(run, workdir, run.headCommit);
      };
      // A container's commands need no node of this machine's.
      if (commands.length > 0 && !repo.container && this.deps.nodeMissing?.()) {
        await giveUpSync();
        this.checkAbort(signal);
        if (this.blockOnMissingNode(run, sr.id)) return;
      }
      const runEnv = this.runEnv(run);
      const results = await runCommands(commands, workdir, {
        timeoutMs: this.commandTimeoutMs(),
        logPath: join(this.runLogDir(run.id), `merge-${sr.id}.log`),
        ...commandOptions(runEnv),
        signal,
      });
      this.checkAbort(signal);
      const failed = results.find((r) => !r.passed);
      const missing = environmentBlock(failed, runEnv.env);
      if (failed && missing) {
        await giveUpSync();
        this.checkAbort(signal);
        this.recordStageChecks(run, sr, results);
        return this.blockOnEnvironment(run, failed.command, missing, 'verify', sr.id);
      }
      // Nor is a full disk, with a disk found low: back to the queue, the merge just made given up
      // likewise, to merge and check again once there is room. At the limit, or with no disk low,
      // as any failure, the merge kept.
      let fullDiskInARow: number | null = null;
      let checksRecorded = false;
      if (failed && outOfDiskSpace(failed.outputTail)) {
        this.recordStageChecks(run, sr, results);
        checksRecorded = true;
        const requeue = await this.requeueOnFullDisk(run, 'check', signal, { undo: giveUpSync });
        if (requeue.requeued) return;
        this.checkAbort(signal);
        fullDiskInARow = requeue.inARow;
      }
      const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
      this.store.tx(() => {
        if (!checksRecorded) this.recordStageChecks(run, sr, results);
        // Checked (passed or not): later work builds on this commit.
        this.store.updateRun(run.id, { headCommit: head2 });
        if (failed) {
          this.store.updateStageRun(sr.id, {
            status: 'failed',
            failReason: 'check',
            failFeedback: synced
              ? t({
                  zh: `合并 ${target} 的最新代码后，${formatCommandFailure(failed)}${limit}`,
                  en: `After merging the latest ${target}: ${formatCommandFailure(failed)}${limit}`,
                })
              : t({
                  zh: `工作目录里有未经检查的提交，${formatCommandFailure(failed)}${limit}`,
                  en: `The working directory has unchecked commits: ${formatCommandFailure(failed)}${limit}`,
                }),
            endedAt: nowIso(),
          });
        }
      });
      if (failed) return;
    }

    const newHead = await revParse(workdir, 'HEAD');
    this.checkAbort(signal);
    if (deliversByPr(this.cfg.master, repo.name)) {
      this.awaitPullRequest(run, sr, target, newHead);
      return;
    }
    const ff = await fastForwardBranch(repo.path, target, newHead);
    this.checkAbort(signal);
    if (!ff.ok) {
      if (ff.reason === 'diverged') return; // target moved meanwhile; the next step syncs again
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: t({ zh: `合并到 ${target}`, en: `Merge into ${target}` }),
        passed: false,
        detail: ff.detail,
      });
      // Nothing for a human to decide: the Run goes on by itself once the changes are gone.
      const message = `${ff.detail}\n\n${t({
        zh: '提交或丢弃这些改动后，Run 会自动继续合并，不用重试。',
        en: 'Once these changes are committed or discarded, the Run goes on merging by itself; no retry needed.',
      })}`;
      this.block(run.id, { kind: 'target_dirty', message, stageRunId: sr.id });
      this.scheduleDirtyCheck();
      return;
    }
    this.store.addCheck({
      runId: run.id,
      stageRunId: sr.id,
      attemptId: null,
      kind: 'merge',
      name: t({ zh: `合并到 ${target}`, en: `Merge into ${target}` }),
      passed: true,
      detail: newHead,
    });
    this.store.event(run.id, 'merge.done', { target, head: newHead });
    this.passStage(run, sr);
  }

  /**
   * deliver: pr (mr on GitLab), once the merge stage's checks passed: the work is ready to merge,
   * but through a pull request (a merge request on GitLab) on the code host instead of into the
   * local target branch. The Run waits blocked (`pr_open`) with the merge stage still executing,
   * `head` accepted as its last commit. The bridge pushes the Run's branch, opens the pull request
   * (`recordPullRequest`) and follows it until it is merged (`pullRequestMerged`) or closed
   * (`pullRequestClosed`); the local target branch moves only when the code host's is pulled.
   */
  private awaitPullRequest(run: Run, sr: StageRun, target: string, head: string): void {
    const { host, short, long, deliver } = this.changeRequestTermsOf(run);
    this.store.tx(() => {
      this.store.updateRun(run.id, { headCommit: head });
      this.store.event(run.id, 'merge.pr_pending', { target, head });
      this.block(run.id, {
        kind: 'pr_open',
        message: t({
          zh: `检查已通过。这个仓库通过 ${short} 交付（deliver: ${deliver}）：Run 的分支会推送到 ${host}，开一个合并到 ${target} 的 ${short}；${short} 在 ${host} 上合并后 Run 完成，没合并就被关掉时 Run 失败。本地的 ${target} 不动。`,
          en: `The checks passed. This repo delivers through ${long}s (deliver: ${deliver}): the Run's branch is pushed to ${host} with a ${long} into ${target}; the Run completes once it is merged on ${host}, and fails if it is closed unmerged. The local ${target} stays as it is.`,
        }),
        stageRunId: sr.id,
      });
    });
  }

  /**
   * The words for the code host the Run delivers to and its change requests: PR #N on GitHub,
   * MR !N on GitLab (`changeRequestTerms`), by the Run's issue, or for a Run of no issue its
   * repo's source of requirements (`runPlatform`).
   */
  private changeRequestTermsOf(run: Pick<Run, 'issue' | 'repoId'>): ChangeRequestTerms {
    return changeRequestTerms(this.platformOf(run));
  }

  /**
   * Where the commit a merge Run (`mergeRemote`) merges comes from, as its texts name it in the
   * language in use: a local backlog repo's git remote (`backlogRemoteOf`), 「远端仓库 origin」 /
   * "the remote origin"; else the code host the Run goes with, GitHub, GitLab or Gitea.
   */
  private mergeRemoteHost(run: Pick<Run, 'issue' | 'repoId'>): string {
    const remoteName = this.backlogRemoteOf(run);
    if (remoteName !== null) return t({ zh: zhRemote(remoteName), en: enRemote(remoteName) });
    return this.changeRequestTermsOf(run).host;
  }

  /**
   * The git remote a Run of no issue pulls from and pushes to, by name, when its repo's
   * requirements come from the local backlog (`requirementSource`): its entry's `remote`. Null
   * for a Run of an issue, or of a repo of another source or of none.
   */
  private backlogRemoteOf(run: Pick<Run, 'issue' | 'repoId'>): string | null {
    if (run.issue) return null;
    const name = this.store.getRepo(run.repoId).name;
    if (requirementSource(this.cfg.master, name) !== 'backlog') return null;
    return this.cfg.master.backlog?.repos[name]?.remote ?? REPO_SOURCE_DEFAULTS.remote;
  }

  /** The Run's pull request as the engine's texts name it: 「PR #12」, 「MR !12」 on GitLab. */
  private pullRequestRef(run: Pick<Run, 'issue' | 'repoId'>, number: number): string {
    const { short, number: numbered } = this.changeRequestTermsOf(run);
    return `${short} ${numbered(number)}`;
  }

  /** The merge stage's check of the Run's pull request: 「通过 PR #12 合并到 main」. */
  private pullRequestCheckName(
    run: Pick<Run, 'issue' | 'repoId'>,
    number: number,
    target: string,
  ): string {
    const named = this.pullRequestRef(run, number);
    return t({ zh: `通过 ${named} 合并到 ${target}`, en: `Merge into ${target} through ${named}` });
  }

  /** The code host the Run goes with (`runPlatform`). */
  private platformOf(run: Pick<Run, 'issue' | 'repoId'>): HostPlatform {
    if (run.issue) return runPlatform(run, null);
    const repo = this.store.getRepo(run.repoId);
    return runPlatform(run, requirementSource(this.cfg.master, repo.name));
  }

  /**
   * The data of a `github.pr_*` event the engine records about the Run's pull request, with
   * `platform: 'gitlab'` (or `'gitea'`) when the Run goes with GitLab (or Gitea), as the bridge
   * records its own events there; GitHub's go without, as before.
   */
  private pullRequestEventData(
    run: Pick<Run, 'issue' | 'repoId'>,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    const platform = this.platformOf(run);
    return platform === 'github' ? data : { ...data, platform };
  }

  /**
   * The merge stage the Run waits in for its pull request, while it is still blocked on the
   * same `pr_open` as `seen` (read by the caller before it asked GitHub); null once anything
   * changed meanwhile: cancelled, or already merged or closed. Call inside a transaction.
   */
  private pullRequestStage(seen: Pick<Run, 'id' | 'blocked'>): { run: Run; sr: StageRun } | null {
    const before = seen.blocked;
    if (before?.kind !== 'pr_open' || !before.stageRunId) return null;
    const run = this.store.getRun(seen.id);
    if (run.status !== 'blocked' || !sameBlock(run.blocked, before)) return null;
    const sr = this.store.getStageRun(before.stageRunId);
    return sr.status === 'executing' ? { run, sr } : null;
  }

  /**
   * The bridge pushed the branch of a Run waiting in `pr_open`, as `run` was when it read it, and
   * opened (or found open) its pull request: record it on the Run.
   * - 'opened': a pull request new to the Run (`github.pr_opened`);
   * - 'updated': the one the Run already has, which now has the commits made since a rework sent
   *   the Run back (`pullRequestPushPending`; `github.pr_updated`, with the commit pushed);
   * - 'unchanged': recorded already, e.g. found again after a restart;
   * - false: the Run no longer waits there; nothing changed.
   */
  recordPullRequest(
    run: Pick<Run, 'id' | 'blocked'>,
    pr: RunPullRequest,
  ): 'opened' | 'updated' | 'unchanged' | false {
    return this.store.tx(() => {
      const found = this.pullRequestStage(run);
      if (!found) return false;
      const current = found.run;
      const ref = { number: pr.number, url: pr.url };
      if (current.pr?.number === pr.number && current.pr.url === pr.url) {
        if (!pullRequestPushPending(this.store.listEvents(current.id))) return 'unchanged';
        this.store.event(
          current.id,
          'github.pr_updated',
          this.pullRequestEventData(current, { ...ref, head: current.headCommit }),
        );
        return 'updated';
      }
      this.store.updateRun(current.id, { pr: ref });
      this.store.event(
        current.id,
        'github.pr_opened',
        this.pullRequestEventData(current, {
          ...ref,
          head: current.branch,
          base: this.store.getRepo(current.repoId).targetBranch,
        }),
      );
      return 'opened';
    });
  }

  /**
   * The pull request of a Run waiting in `pr_open`, as `run` was when the bridge read it, was
   * merged on its code host (by a merge, a squash or a rebase): the merge stage passes as when it
   * merges locally, and the Run goes on, which completes it after the last stage. The bridge
   * pulls the code host's target branch first, so that the work is in the local one too. Changes
   * nothing and returns false when the Run no longer waits there.
   */
  pullRequestMerged(
    run: Pick<Run, 'id' | 'blocked'>,
    pr: RunPullRequest & { mergeCommit: string | null },
  ): boolean {
    const merged = this.store.tx(() => {
      const found = this.pullRequestStage(run);
      if (!found) return false;
      const { run: current, sr } = found;
      const target = this.store.getRepo(current.repoId).targetBranch;
      const ref = { number: pr.number, url: pr.url };
      this.store.updateRun(current.id, { pr: ref });
      this.store.addCheck({
        runId: current.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: this.pullRequestCheckName(current, pr.number, target),
        passed: true,
        detail: pr.mergeCommit ? `${pr.url}\n${pr.mergeCommit}` : pr.url,
      });
      this.store.event(
        current.id,
        'github.pr_merged',
        this.pullRequestEventData(current, { ...ref, mergeCommit: pr.mergeCommit }),
      );
      this.store.event(current.id, 'merge.done', {
        target,
        head: current.headCommit,
        pr: { ...ref, mergeCommit: pr.mergeCommit },
      });
      this.passStage(current, sr);
      this.requeueHead(current.id, 'run.resumed');
      return true;
    });
    if (merged) this.kick();
    return merged;
  }

  /**
   * The pull request of a Run waiting in `pr_open`, as `run` was when the bridge read it, was
   * closed on its code host without being merged: the Run ends as failed, and an issue's Run is
   * redone or waits for a human by the usual rules. Changes nothing and returns false when the
   * Run no longer waits there.
   */
  pullRequestClosed(run: Pick<Run, 'id' | 'blocked'>, pr: RunPullRequest): boolean {
    const closed = this.store.tx(() => {
      const found = this.pullRequestStage(run);
      if (!found) return false;
      const { run: current, sr } = found;
      const target = this.store.getRepo(current.repoId).targetBranch;
      const ref = { number: pr.number, url: pr.url };
      this.store.updateRun(current.id, { pr: ref });
      const named = this.pullRequestRef(current, pr.number);
      const why = t({
        zh: `${named} 没有合并就被关掉了`,
        en: `${named} was closed without being merged`,
      });
      this.store.addCheck({
        runId: current.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: this.pullRequestCheckName(current, pr.number, target),
        passed: false,
        detail: `${why}\n${pr.url}`,
      });
      this.store.event(current.id, 'github.pr_closed', this.pullRequestEventData(current, ref));
      this.failRun(
        current.id,
        t({
          zh: `${why}：${pr.url}\nRun 结束，工作目录和分支已保留。`,
          en: `${why}: ${pr.url}\nThe Run ended; the working directory and branch are kept.`,
        }),
      );
      return true;
    });
    if (closed) {
      // Ended while not executing, as by a cancellation: its agents read the snapshots no more.
      void this.removeRelatedSnapshots(run.id);
      // Runs that overlap it wait for it no longer (`conflictWith`).
      this.kick();
    }
    return closed;
  }

  /**
   * The open pull request of a Run waiting in `pr_open`, as `run` was when the bridge read it,
   * needs more work on the commit the Run delivered (`rework.head`): a reviewer asked for changes,
   * a check failed, or it conflicts with the target branch (`judgePullRequest`). The merge stage's
   * round fails with `rework.feedback`, and the Run goes back like after failed checks: `rollback`
   * takes it to `failTarget` (on_fail, by default the coding stage), counted toward max_loops and
   * by on_exhausted past them. The Run keeps its pull request: getting to the merge stage again,
   * it waits once more, and the bridge pushes the new commits to the same one
   * (`recordPullRequest`). With a conflict, when an agent stage can resolve it
   * (`conflictTarget`), the round gone back to starts by merging the target branch
   * (`conflictMerge`), the other kinds' feedback alongside.
   *
   * Each kind is reworked once per head commit, by the Run's `github.pr_rework` events, which
   * also hold across a restart. Changes nothing and returns false when the Run no longer waits
   * there, the pull request is not the one recorded or has not had the Run's latest commits
   * pushed (`pullRequestPushPending`), `rework.head` is not the Run's head, or every kind was
   * reworked on it already.
   */
  pullRequestNeedsRework(
    run: Pick<Run, 'id' | 'blocked'>,
    pr: RunPullRequest,
    rework: {
      head: string;
      kinds: PrReworkKind[];
      reviewers: string[];
      checks: { name: string; url: string | null }[];
      feedback: string;
    },
  ): boolean {
    const reworked = this.store.tx(() => {
      const found = this.pullRequestStage(run);
      if (!found) return false;
      const { run: current, sr } = found;
      if (current.pr?.number !== pr.number || current.pr.url !== pr.url) return false;
      if (rework.head !== current.headCommit) return false;
      const events = this.store.listEvents(current.id);
      if (pullRequestPushPending(events)) return false;
      const done = new Set(
        reworksDone(events)
          .filter((d) => d.head === rework.head)
          .flatMap((d) => d.kinds),
      );
      const kinds = rework.kinds.filter(
        (kind, i, all) => !done.has(kind) && all.indexOf(kind) === i,
      );
      if (kinds.length === 0) return false;
      const reviewers = kinds.includes('review') ? rework.reviewers : [];
      const checks = kinds.includes('ci') ? rework.checks : [];

      const target = this.store.getRepo(current.repoId).targetBranch;
      const ref = { number: pr.number, url: pr.url };
      const platform = this.platformOf(current);
      const reason = reworkReason({
        kinds,
        base: target,
        checks: checks.map((c) => c.name),
        reviewers,
        platform,
      });
      const named = this.pullRequestRef(current, pr.number);
      this.store.addCheck({
        runId: current.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: this.pullRequestCheckName(current, pr.number, target),
        passed: false,
        detail: `${t({
          zh: `${named} 需要返工：${reason}`,
          en: `${named} needs more work: ${reason}`,
        })}\n${pr.url}`,
      });
      // A round that starts by merging the target branch resolves the conflict; the agent gets
      // the other kinds' feedback with it, rather than a further round for the conflict the
      // merge stage would run into.
      const failReason =
        kinds.includes('conflict') && conflictTarget(current.template, sr.stageId)
          ? 'conflict'
          : 'check';
      this.store.updateStageRun(sr.id, {
        status: 'failed',
        failReason,
        failFeedback: rework.feedback,
        endedAt: nowIso(),
      });
      this.store.event(current.id, 'stage.failed', { stageId: sr.stageId, reason: failReason });
      this.store.event(
        current.id,
        'github.pr_rework',
        this.pullRequestEventData(current, {
          ...ref,
          head: rework.head,
          kinds,
          reviewers,
          checks: checks.map((c) => ({ name: c.name, url: c.url })),
        }),
      );
      this.requeueHead(current.id, 'run.resumed');
      return true;
    });
    if (reworked) this.kick();
    return reworked;
  }

  /**
   * The template files the repo keeps in .ares1/workflows/, as committed at `head`, that fail to
   * load with the agents configured now; none when `head` changes nothing there from `base`.
   * Each file is tried as it is: unlike on the target branch, no version that loaded before
   * stands in for a broken one.
   */
  private async brokenRepoTemplates(
    repoName: string,
    workdir: string,
    base: string,
    head: string,
  ): Promise<TemplateFile[]> {
    if (!(await pathDiffers(workdir, base, head, REPO_WORKFLOWS_DIR))) return [];
    const files = await committedYamlFiles(workdir, head, REPO_WORKFLOWS_DIR);
    // The configuration is loaded with the same: the CLIs whose adapter runs agents read-only.
    const readOnly = readOnlyClis(this.deps.adapters.values());
    const loaded = loadRepoTemplates(repoName, files, this.cfg.agents, readOnly);
    return loaded.files.filter((f) => f.errors.length > 0);
  }

  /**
   * The merge stage fails on the repo's templates on the Run's branch that do not load
   * (`brokenRepoTemplates`), with each file and its errors as feedback; `rollback` goes back to
   * `failTarget` like after failed checks, counted toward max_loops. `head` is the commit they
   * were read from, which later work builds on; `target` the branch they were kept out of.
   */
  private failOnBrokenTemplates(
    run: Run,
    sr: StageRun,
    target: string,
    head: string,
    broken: readonly TemplateFile[],
  ): void {
    const sep = t({ zh: '；', en: '; ' });
    const list = broken.map((f) => `- ${f.path}: ${f.errors.join(sep)}`).join('\n');
    this.store.tx(() => {
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: t({
          zh: `流程模板（${REPO_WORKFLOWS_DIR}/）`,
          en: `Workflow templates (${REPO_WORKFLOWS_DIR}/)`,
        }),
        passed: false,
        detail: list,
      });
      this.store.updateRun(run.id, { headCommit: head });
      this.store.updateStageRun(sr.id, {
        status: 'failed',
        failReason: 'check',
        failFeedback: t({
          zh: `Run 分支上 ${REPO_WORKFLOWS_DIR}/ 里的流程模板加载失败。为了不让坏模板进入 ${target}，没有合并：\n${list}\n\n修好这些文件，或者撤回对它们的改动。`,
          en: `Workflow templates in ${REPO_WORKFLOWS_DIR}/ on the Run's branch fail to load. To keep broken templates out of ${target}, nothing was merged:\n${list}\n\nFix these files, or undo the changes to them.`,
        }),
        endedAt: nowIso(),
      });
      this.store.event(run.id, 'stage.failed', {
        stageId: sr.stageId,
        reason: 'check',
        templates: broken.map((f) => f.path),
      });
    });
  }

  /**
   * Merging the target branch's latest code failed; the merge was given up and the worktree is as
   * before. When git named conflicted files and an agent stage can resolve them
   * (`conflictTarget`), the merge stage fails like failed checks and `rollback` goes back there
   * within max_loops; that round merges the target branch again and its agent resolves the
   * conflicts (`conflictMerge`). When no agent stage can, the Run ends as failed rather than wait
   * for a human to merge by hand: a Run from an issue is redone in a fresh worktree on the latest
   * target branch, where the coding agent works on the latest code from the start, so these
   * conflicts do not come up again. When git named no conflicted file, the merge failed some
   * other way (a lock, a broken index): that is mostly passing or due to the environment and
   * leaves nothing to resolve, so the Run ends as failed as well. Unless git said the disk is
   * full (`outOfDiskSpace`): no fault of the work, so the Run goes back to the queue instead
   * (`requeueOnFullDisk`), to wait for room when a disk is low, its merge stage still executing,
   * so that going on syncs the target branch again and runs the checks again; at the limit of
   * `MAX_ENOSPC_REQUEUES` times in a row it ends as failed, its error saying so. Either way the
   * failed sync is recorded as a check.
   */
  private async mergeConflict(
    run: Run,
    sr: StageRun,
    target: string,
    targetHead: string,
    merged: { files: string[]; error: string },
    signal: AbortSignal,
  ): Promise<void> {
    const { files } = merged;
    const list = files.map((f) => `- ${f}`).join('\n');
    const recordCheck = () =>
      this.store.addCheck({
        runId: run.id,
        stageRunId: sr.id,
        attemptId: null,
        kind: 'merge',
        name: t({ zh: `同步 ${target}`, en: `Sync ${target}` }),
        passed: false,
        detail:
          files.length > 0
            ? t({
                zh: `合并 ${target} 的最新代码时，这些文件有冲突，已放弃这次合并：\n${list}`,
                en: `Merging the latest ${target} ran into conflicts in these files; the merge was abandoned:\n${list}`,
              })
            : t({
                zh: `合并 ${target} 的最新代码失败，已放弃这次合并：${merged.error}`,
                en: `Merging the latest ${target} failed; the merge was abandoned: ${merged.error}`,
              }),
      });
    // The merge is given up already: the worktree is as before it, which going on syncs again.
    let fullDiskInARow: number | null = null;
    if (files.length === 0 && outOfDiskSpace(merged.error)) {
      recordCheck();
      const requeue = await this.requeueOnFullDisk(run, 'merge', signal);
      if (requeue.requeued) return;
      this.checkAbort(signal);
      fullDiskInARow = requeue.inARow;
    }
    this.store.tx(() => {
      if (fullDiskInARow === null) recordCheck();
      if (files.length === 0) {
        const reason = merged.error.trim();
        const limit = fullDiskInARow === null ? '' : `\n${enospcLimitNote(fullDiskInARow)}`;
        this.failRun(
          run.id,
          t({
            zh: `合并 ${target} 的最新代码失败：${reason}\nRun 结束，工作目录和分支已保留。${limit}`,
            en: `Merging the latest ${target} failed: ${reason}\nThe Run ended; the working directory and branch are kept.${limit}`,
          }),
        );
        return;
      }
      if (conflictTarget(run.template, sr.stageId)) {
        this.store.updateStageRun(sr.id, {
          status: 'failed',
          failReason: 'conflict',
          failFeedback: t({
            zh: `合并 ${target} 的最新代码（${targetHead.slice(0, 8)}）时，这些文件有冲突：\n${list}\n\n需要合入 ${target} 的最新代码并解决冲突，同时保留本需求的改动。Master 会在工作目录里重新开始这次合并，冲突标记留在文件里。`,
            en: `Merging the latest ${target} (${targetHead.slice(0, 8)}) ran into conflicts in these files:\n${list}\n\nThe latest ${target} has to be merged in with the conflicts resolved, keeping the changes of this requirement. The Master starts the merge again in the working directory, with the conflict markers left in the files.`,
          }),
          endedAt: nowIso(),
        });
        this.store.event(run.id, 'stage.failed', {
          stageId: sr.stageId,
          reason: 'conflict',
          files,
        });
        return;
      }
      this.failRun(
        run.id,
        t({
          zh: `合并 ${target} 的最新代码（${targetHead.slice(0, 8)}）时，这些文件有冲突：\n${list}\n合并阶段回退到的不是 Agent 阶段，没有 Agent 能解决这些冲突。\nRun 结束，工作目录和分支已保留；重做时会基于 ${target} 的最新代码。`,
          en: `Merging the latest ${target} (${targetHead.slice(0, 8)}) ran into conflicts in these files:\n${list}\nThe merge stage does not go back to an agent stage, so no agent can resolve them.\nThe Run ended; the working directory and branch are kept, and a redo starts from the latest ${target}.`,
        }),
      );
    });
  }

  /**
   * After the last stage: remove the Run's merged worktree and branch, complete the Run, then
   * remove what its issue's failed attempts kept. Holds the repo's merge lock (`withMergeLock`)
   * meanwhile, so that these removals do not race with the git commands of the repo's other
   * Runs (a merge, a new worktree). Stopped while waiting for the lock, the Run is still running
   * and completes when it goes on.
   */
  private complete(run: Run, signal: AbortSignal): Promise<void> {
    return this.withMergeLock(run, signal, async () => {
      await this.removeMergedWorkspace(run);
      this.setStatus(run.id, 'completed', { finishedAt: nowIso() });
      await this.removeSupersededWorkspaces(run, signal);
    });
  }

  /**
   * Once a Run of an issue completed, the worktrees and branches the issue's failed Runs kept are
   * of no more use: why they failed is in their error and on the issue, and the code is the
   * completed Run's. Without this every failed attempt would keep its worktree (dependencies
   * included) for good while nobody is around. Cancelled Runs stay: a human ended them and may
   * still want to look. A removal that fails is recorded on that Run and passed by; the completed
   * Run stays completed. Called holding the repo's merge lock (`complete`), so the git commands
   * of the repo's other Runs do not race with the removals.
   */
  private async removeSupersededWorkspaces(run: Run, signal: AbortSignal): Promise<void> {
    if (!run.issue) return;
    const failed = this.store.issueRunsWithStatus(run.issue, 'failed');
    for (const earlier of failed) {
      // Shutting down: the rest stay for a human to clean up.
      this.checkAbort(signal);
      await this.removeKeptWorkspaceOrRecord(earlier.id, {
        reason: 'superseded',
        supersededBy: run.id,
      });
    }
  }

  /**
   * Remove the Run's worktree and branch once nothing on them is missing from the target, and its
   * temporary directory with them (`removeRunTmpDir`).
   */
  private async removeMergedWorkspace(run: Run): Promise<void> {
    const repo = this.store.getRepo(run.repoId);
    if (run.worktreePath && run.branch) {
      const head = await revParse(run.worktreePath, 'HEAD');
      const target = await revParse(repo.path, repo.targetBranch);
      // Only clean up once the work is safely in the target branch: its own commits, or the
      // commit its pull request's merge put there (a squash or a rebase leaves out the Run's).
      const mergeCommit = this.store
        .listEvents(run.id)
        .findLast((e) => e.type === 'github.pr_merged')?.data.mergeCommit;
      if (
        (await isAncestor(repo.path, head, target)) ||
        (typeof mergeCommit === 'string' && (await isAncestor(repo.path, mergeCommit, target)))
      ) {
        await removeWorktree(repo.path, run.worktreePath, run.branch);
        this.removeRunTmpDir(run.id);
        this.store.event(run.id, 'workspace.removed', {});
      }
    }
  }

  /**
   * A Run the Master created to merge GitHub's commit `mergeRemote` has nothing left to do once
   * the target branch has that commit without it: the Master's own merge of a later divergence
   * went through (`github.merged_remote`), or another Run or a human brought it in, while this one
   * waited (queued, for an approval, blocked) or worked. Looked at before its worktree is created,
   * before each agent task of its rounds and when its merge stage starts (deliver: pr too), so
   * that no more agents run and nothing is merged for it. Not once the Run merged by itself: its
   * merge stage passed, or its HEAD, with the commit, is in the target branch (a merge stage
   * stopped right after it fast-forwarded). Null too when the commit is not in the repo: the Run
   * goes on to `MergeCommitMissing` as before. A worktree that started from a commit with it
   * (`baseCommit`) is never the Run's own merge, though its HEAD has the commit and is in the
   * target branch: the target got the commit between the check before the worktree was created
   * and the creation (the Master merged it meanwhile), and the worktree was made from that.
   */
  private async mergedRemoteElsewhere(run: Run, signal: AbortSignal): Promise<MergedRemote | null> {
    if (!run.mergeRemote || this.mergeStagePassed(run)) return null;
    const repo = this.store.getRepo(run.repoId);
    const remote = await revParse(repo.path, run.mergeRemote).catch(() => null);
    this.checkAbort(signal);
    if (!remote) return null;
    const targetHead = await revParse(repo.path, repo.targetBranch);
    const inTarget = await isAncestor(repo.path, remote, targetHead);
    this.checkAbort(signal);
    if (!inTarget) return null;
    // Without this, each later check would take the untouched worktree for the Run's own merge
    // and let its agents run for nothing.
    if (run.baseCommit) {
      const inBase = await isAncestor(repo.path, remote, run.baseCommit);
      this.checkAbort(signal);
      if (inBase) return { remote, targetHead };
    }
    if (run.worktreePath) {
      const head = await revParse(run.worktreePath, 'HEAD').catch(() => null);
      const own =
        head !== null &&
        (await isAncestor(repo.path, remote, head)) &&
        (await isAncestor(repo.path, head, targetHead));
      this.checkAbort(signal);
      if (own) return null;
    }
    return { remote, targetHead };
  }

  /** Whether a merge stage of the Run passed: its work is in the target branch. */
  private mergeStagePassed(run: Run): boolean {
    const merges = new Set(run.template.stages.filter((s) => s.kind === 'merge').map((s) => s.id));
    return this.store
      .listStageRuns(run.id)
      .some((s) => s.status === 'passed' && merges.has(s.stageId));
  }

  /**
   * `mergedRemoteElsewhere`, and when so `completeMergedRemote`, waiting for the repo's merge lock
   * to remove the worktree. `sr` is the stage round about to start an agent, null before the
   * worktree is created. Returns whether the Run completed.
   */
  private async skipMergedRemote(
    run: Run,
    sr: StageRun | null,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!run.mergeRemote) return false;
    const merged = await this.mergedRemoteElsewhere(run, signal);
    this.checkAbort(signal);
    if (!merged) return false;
    await this.completeMergedRemote(run, sr, merged, false);
    return true;
  }

  /**
   * Complete the Run whose commit from GitHub the target branch has without it
   * (`mergedRemoteElsewhere`): not a failure, the merge it was created for is done. Its unfinished
   * tasks are cancelled, and `run.merge_remote_obsolete` records the commit, the target branch
   * and its commit that has it, and the stage it stopped before (null: before its worktree was
   * created). Then its worktree and branch are removed whatever they hold, the unfinished one
   * included: at most its own merge of the same commit and what its agents built on it to get it
   * through, of no more use. `locked` when the caller holds the repo's merge lock (the merge
   * stage); else it is waited for, after the Run completed, so nothing stops the wait.
   *
   * The stage round it stopped in is ended too, as passed: left executing without an end, the
   * dashboard's flow chart and time split would show a completed Run as still in that stage.
   * Stage rounds have no status for one cut short, and failed would show the completed Run as
   * failing there; the event's `stageId` tells that the round was skipped. No `stage.passed` is
   * recorded, so that nothing is notified or taken for the stage's own pass.
   */
  private async completeMergedRemote(
    run: Run,
    sr: StageRun | null,
    merged: MergedRemote,
    locked: boolean,
  ): Promise<void> {
    const target = this.store.getRepo(run.repoId).targetBranch;
    // A local backlog repo's merge Run merges a commit of its git remote, which the dashboard
    // names; the code hosts' go as before.
    const remoteName = this.backlogRemoteOf(run);
    const from = remoteName === null ? {} : { platform: 'git', remoteName };
    this.store.tx(() => {
      for (const task of this.store.listRunTasks(run.id)) {
        if (task.status !== 'passed' && task.status !== 'failed') {
          this.store.updateTask(task.id, { status: 'cancelled' });
        }
      }
      const round = sr && this.store.getStageRun(sr.id);
      if (round && (round.status === 'executing' || round.status === 'waiting_approval')) {
        this.store.updateStageRun(round.id, { status: 'passed', endedAt: nowIso() });
      }
      this.store.event(run.id, 'run.merge_remote_obsolete', {
        remote: merged.remote,
        target,
        targetHead: merged.targetHead,
        stageId: sr?.stageId ?? null,
        ...from,
      });
      this.setStatus(run.id, 'completed', { queuePos: null, finishedAt: nowIso() });
    });
    const remove = () => this.removeObsoleteWorkspace(run);
    await (locked ? remove() : this.withMergeLock(run, undefined, remove));
  }

  /**
   * Remove the worktree and branch of a Run `completeMergedRemote` completed, also when its
   * worktree is not recorded yet (an interrupted setup left it), and its temporary directory
   * (`removeRunTmpDir`), also when there is neither. Called holding the merge lock.
   */
  private async removeObsoleteWorkspace(run: Run): Promise<void> {
    this.removeRunTmpDir(run.id);
    const state = await this.inspectWorkspace(run);
    if (!state.worktreeExists && !state.branchExists) return;
    const { path, branch } = state.workspace;
    await removeWorktree(this.store.getRepo(run.repoId).path, path, branch);
    this.store.event(run.id, 'workspace.removed', {});
  }

  // =========================================================================
  // Helpers
  // =========================================================================

  /**
   * Undo whatever was in progress (pause / shutdown / crash recovery). A review or an acceptance
   * stopped halfway goes back on the Run's branch to the commit it started on, as when it ends
   * (`discardCheckerWork`): a commit its agent made would otherwise stay on the branch, be taken
   * for the work under review by the next review and be merged with it. When that fails (the
   * worktree is gone, the Run's branch is checked out elsewhere, a git lock...), the failure is
   * recorded with the task (`review.discard_deferred` / `acceptance.discard_deferred`) instead of
   * stopping the Master's start or shutdown, and the Run does it when it next starts executing:
   * before its worktree is checked (`checkWorkspace`), so that the agent's checkout of another
   * branch does not fail the Run, or, for a deleted worktree, once it is back and before the
   * stage's agent runs again (`runReviewTask` / `runAcceptanceTask`).
   */
  private async discardInFlight(run: Run): Promise<void> {
    for (const task of this.store.listRunTasks(run.id)) {
      if (!IN_FLIGHT_TASK.has(task.status)) continue;
      const path = run.worktreePath;
      let deferred: { kind: CheckerKind; error: string } | null = null;
      if (path && task.baseCommit) {
        const kind = this.stageKindOf(run, task);
        if (!isCheckerKind(kind)) await this.resetWorkdir(run, path, task.baseCommit);
        else {
          const error = await this.discardStoppedCheck(run, task, path, task.baseCommit, kind);
          if (error !== null) deferred = { kind, error };
        }
      }
      this.store.tx(() => {
        this.store.updateTask(task.id, {
          status: 'pending',
          retries: 0,
          sessionId: null,
          sessionAgentId: null,
          pendingFeedback: null,
        });
        this.store.event(run.id, 'task.discarded', { taskId: task.id });
        if (deferred !== null) {
          this.store.event(run.id, `${deferred.kind}.discard_deferred`, {
            taskId: task.id,
            baseCommit: task.baseCommit,
            error: deferred.error,
          });
        }
      });
    }
    // Also gives up a merge started for an agent (`conflictMerge`) before the agent ran, which
    // may leave nothing else to see; it starts again with the task.
    if (
      run.worktreePath &&
      ((await this.workdirChanged(run, run.worktreePath).catch(() => false)) ||
        (await isMerging(run.worktreePath)))
    ) {
      await this.resetWorkdir(run, run.worktreePath, 'HEAD');
    }
    // A merge stage may have merged the target branch in without finishing its checks:
    // go back to the last accepted commit; the merge is redone.
    const sr = run.currentStageRunId ? this.store.getStageRun(run.currentStageRunId) : undefined;
    const kind = sr && run.template.stages.find((s) => s.id === sr.stageId)?.kind;
    if (kind === 'merge' && sr?.status === 'executing' && run.worktreePath && run.headCommit) {
      const head = await revParse(run.worktreePath, 'HEAD').catch(() => null);
      if (head && head !== run.headCommit) {
        await this.resetWorkdir(run, run.worktreePath, run.headCommit);
        this.store.event(run.id, 'merge.unchecked_discarded', { head, to: run.headCommit });
      }
    }
  }

  /** The secret files the Run's repo has now (`readRepoFiles`), read anew each time. */
  private repoFiles(run: Pick<Run, 'repoId'>): RepoFiles {
    return readRepoFiles(this.deps.paths, run.repoId);
  }

  /**
   * Write the secret files the Run's repo has now into its worktree (`writeRepoFiles`): once the
   * worktree is made or checked out again, each time the Run starts executing (so that it gets
   * what a human registered or changed meanwhile), and after every reset (`resetWorkdir` /
   * `restoreWorkdir`), which removes them. A file git tracks there is left as it is. What is not
   * written is warned about in the Master's log, by its path only. The scout's worktrees, which
   * are no Run's, get none.
   */
  private async writeSecretFiles(run: Pick<Run, 'repoId'>, workdir: string): Promise<void> {
    const files = this.repoFiles(run);
    if (Object.keys(files).length === 0) return;
    await writeRepoFiles(workdir, files, (message) => console.warn(message));
  }

  /**
   * The paths of the Run's repo's secret files its commits must not have: all of them but those a
   * commit in the worktree already has, at HEAD or, during a merge, at the commit being merged,
   * which are then the repo's own files (its target branch committed one after it was
   * registered, say) and change, are committed and merged like any other.
   */
  private async keptOutPaths(run: Pick<Run, 'repoId'>, workdir: string): Promise<string[]> {
    const paths = Object.keys(this.repoFiles(run));
    if (paths.length === 0) return [];
    const commits = (await isMerging(workdir)) ? ['HEAD', 'MERGE_HEAD'] : ['HEAD'];
    const kept: string[] = [];
    for (const path of paths) {
      let committed = false;
      for (const commit of commits) {
        if (await committedPathConflict(workdir, commit, path)) {
          committed = true;
          break;
        }
      }
      if (!committed) kept.push(path);
    }
    return kept;
  }

  /**
   * What the prompt of an agent given the Run's repo's environment (`execute`'s `repoEnv`) says of
   * it: the names of the variables its environment has, read as `agentEnv` reads them, and the
   * paths of the secret files written into the worktree and kept out of its commits
   * (`keptOutPaths`); one the repo itself commits is its own file, no secret. Never a value. With
   * the image the repo registered, which the agent's `ares1-run` runs commands in
   * (`writeAgentRunScript`).
   */
  private async repoEnvironment(run: Run, workdir: string): Promise<RepoEnvironment> {
    // Silent: what is wrong with the file is warned about once, by `agentEnv` right after.
    const vars = readRepoEnv(this.deps.paths, run.repoId, () => {});
    const image = this.store.getRepo(run.repoId).container?.image;
    return {
      names: Object.keys(vars),
      tokenVars: hostTokenEnvNames(this.cfg.master),
      files: await this.keptOutPaths(run, workdir),
      ...(image ? { image } : {}),
    };
  }

  /**
   * Whether the Run's worktree has uncommitted changes (`hasChanges`), its repo's secret files
   * left out (`keptOutPaths`): the Master writes them there, and they are never the work.
   */
  private async workdirChanged(run: Pick<Run, 'repoId'>, workdir: string): Promise<boolean> {
    return hasChanges(workdir, await this.keptOutPaths(run, workdir));
  }

  /** `resetHard` in the Run's worktree, its repo's secret files written back after. */
  private async resetWorkdir(
    run: Pick<Run, 'repoId'>,
    workdir: string,
    ref: string,
  ): Promise<void> {
    await resetHard(workdir, ref);
    await this.writeSecretFiles(run, workdir);
  }

  /** `restoreTo` in the Run's worktree, its repo's secret files written back after. */
  private async restoreWorkdir(
    run: Pick<Run, 'repoId'>,
    workdir: string,
    branch: string,
    commit: string,
  ): Promise<void> {
    await restoreTo(workdir, branch, commit);
    await this.writeSecretFiles(run, workdir);
  }

  /**
   * Merge another commit into the Run's worktree (`merge`: `startMerge` or `mergeOrAbort`) with
   * its repo's secret files out of the way: taken out of the index (a merge does not start with
   * them staged, by an agent's `git add`, say) and removed while git does not track them (a merge
   * does not overwrite them with a file the commit has, which the target branch may have committed
   * after they were registered). Written back after, however the merge went, but where git then
   * tracks them: a merge in progress or made brought those in.
   */
  private async mergeInto<T>(
    run: Pick<Run, 'repoId'>,
    workdir: string,
    merge: () => Promise<T>,
  ): Promise<T> {
    const kept = await this.keptOutPaths(run, workdir);
    await unstageRepoFiles(workdir, kept);
    await removeUntrackedRepoFiles(workdir, kept);
    try {
      return await merge();
    } finally {
      await this.writeSecretFiles(run, workdir);
    }
  }

  /**
   * After a stage that must not change the work (a review, commands): put the Run's worktree
   * back on its branch at `from`, the commit the stage started on, when anything changed there.
   * Uncommitted changes go, and so do commits made on the branch: the merge stage only runs the
   * checks again on commits added on top, so a reviewer's own commit would otherwise be merged
   * unreviewed. Another branch or a detached HEAD checked out is left for the Run's branch
   * (commits made there are never merged). Returns what was dropped, for the stage's event, or
   * null when nothing was.
   */
  private async discardStageWork(run: Run, from: string): Promise<DiscardedWork | null> {
    const workdir = this.workdir(run);
    const { branch } = run;
    if (!branch) {
      // Never the case: a Run gets its worktree and branch together.
      if (!(await this.workdirChanged(run, workdir))) return null;
      await this.resetWorkdir(run, workdir, from);
      return { fromHead: from, toHead: from, discardedCommits: [], uncommitted: true };
    }
    const checkedOut = await currentBranch(workdir).catch(() => null);
    const toHead = await revParse(workdir, `refs/heads/${branch}`).catch(() => null);
    const uncommitted = await this.workdirChanged(run, workdir);
    if (checkedOut === branch && toHead === from && !uncommitted) return null;
    const discardedCommits =
      toHead && toHead !== from ? await commitsBetween(workdir, from, toHead) : [];
    await this.restoreWorkdir(run, workdir, branch, from);
    return {
      fromHead: from,
      toHead,
      discardedCommits,
      uncommitted,
      ...(checkedOut === branch ? {} : { checkedOut }),
    };
  }

  /**
   * After a review or an acceptance, or one stopped halfway: back to `from`, the commit it started
   * on (`discardStageWork`), recording what its agent left behind as `review.changes_discarded` /
   * `acceptance.changes_discarded` with the task's last attempt.
   */
  private async discardCheckerWork(
    run: Run,
    task: Task,
    from: string,
    kind: CheckerKind,
  ): Promise<void> {
    const discarded = await this.discardStageWork(run, from);
    if (!discarded) return;
    const attemptId = this.store.listAttempts(task.id).at(-1)?.id;
    this.store.tx(() => {
      this.store.event(run.id, `${kind}.changes_discarded`, {
        ...(attemptId ? { attemptId } : {}),
        ...discarded,
      });
    });
  }

  /**
   * Put back the work of a review or an acceptance stopped halfway (`discardCheckerWork`);
   * returns why that could not be done, or null when it was.
   */
  private async discardStoppedCheck(
    run: Run,
    task: Task,
    path: string,
    from: string,
    kind: CheckerKind,
  ): Promise<string | null> {
    // git would only say it cannot start (spawn ENOENT) in a directory that is gone.
    if (!existsSync(path)) {
      return t({ zh: `工作目录 ${path} 不存在了`, en: `The working directory ${path} is gone` });
    }
    try {
      await this.discardCheckerWork(run, task, from, kind);
      return null;
    } catch (err) {
      return errorMessage(err).trim();
    }
  }

  /**
   * When a Run in a review or an acceptance starts executing: put its worktree back on the Run's
   * branch at the commit the stage started on, before the worktree is checked against the records
   * (`checkWorkspace`). Putting back the work of one stopped halfway may have failed then
   * (`review.discard_deferred` / `acceptance.discard_deferred`); an agent that checked out
   * another branch would otherwise fail the Run as not on its branch, before the stage could put
   * it back itself (`runReviewTask` / `runAcceptanceTask`). Nothing left over changes nothing, so
   * it needs no record of that failure. A deleted worktree is left for `restoreMissingWorkspace`.
   * Holds the repo's merge lock (`withMergeLock`) while it puts the work back. Returns the stage's
   * kind and why it failed, or null.
   */
  private async redoStoppedCheckDiscard(
    run: Run,
    signal: AbortSignal,
  ): Promise<{ kind: CheckerKind; error: string } | null> {
    const path = run.worktreePath;
    if (!path || !run.headCommit || !run.currentStageRunId || !existsSync(path)) return null;
    const task = this.store
      .listTasks(run.currentStageRunId)
      .find((candidate) => candidate.status === 'pending' && candidate.baseCommit);
    const from = task?.baseCommit;
    const kind = task && this.stageKindOf(run, task);
    if (!task || !from || !isCheckerKind(kind)) return null;
    const failed = await this.withMergeLock(run, signal, () =>
      this.discardStoppedCheck(run, task, path, from, kind),
    );
    this.checkAbort(signal);
    return failed === null ? null : { kind, error: failed };
  }

  /** The kind of the stage the task belongs to in the Run's workflow. */
  private stageKindOf(run: Run, task: Task): StageDef['kind'] | undefined {
    const { stageId } = this.store.getStageRun(task.stageRunId);
    return run.template.stages.find((s) => s.id === stageId)?.kind;
  }

  /** `origin`: where a human made the change, recorded with its `run.status` event. */
  private setStatus(
    runId: string,
    status: RunStatus,
    patch: Partial<Run> = {},
    origin?: DecisionOrigin,
  ): Run {
    const run = this.store.updateRun(runId, { ...patch, status });
    this.store.event(runId, 'run.status', { status, ...origin });
    if (FINISHED_RUN_STATUSES.includes(status)) {
      // Ended: the Runs waiting for it have outlasted it, and it queues no more.
      this.outlast(runId);
      this.outlasted.delete(runId);
    }
    return run;
  }

  /**
   * Put the Run first in the queue, to go on as soon as its repo's execution slot has room.
   * `origin`: where a human let it go on, recorded with the `eventType` event.
   */
  private requeueHead(runId: string, eventType: string, origin?: DecisionOrigin): void {
    this.store.tx(() => {
      this.setStatus(runId, 'queued', { queuePos: this.store.queueHead(), blocked: null });
      this.store.event(runId, eventType, { ...origin });
    });
    this.limitWaits.delete(runId);
  }

  private block(runId: string, info: BlockInfo): void {
    this.store.tx(() => {
      // As for an approval (`requestApproval`): the issue has not said yet that the Run is stuck
      // on this, even when it said so of the last block and the Run came back to it before the
      // issue was caught up; a new comment says so before a command on the issue is read for
      // it, so that no command written for an earlier block (`/ares1 retry`) redoes this one.
      if (this.store.getRun(runId).issue) this.store.setIssueSynced(runId, null);
      this.setStatus(runId, 'blocked', { blocked: info });
      this.store.event(runId, 'run.blocked', { ...info });
    });
  }

  /** A command stage's or merge stage's command results as checks (no attempt). */
  private recordStageChecks(run: Run, sr: StageRun, results: readonly CommandResult[]): void {
    this.store.tx(() => {
      for (const r of results) {
        this.store.addCheck({
          runId: run.id,
          stageRunId: sr.id,
          attemptId: null,
          kind: 'command',
          name: r.command,
          passed: r.passed,
          detail: r.outputTail,
        });
      }
    });
  }

  /**
   * Before running setup or verify commands: when the node the Master runs on is gone (a version
   * manager deleted it), they would only fail for want of node or npm. Blocks the Run on the
   * environment instead, with that node as `missing`, and returns true; the upgrader restarts the
   * Master on a node it finds (`Upgrader`), and the restarted Master's `start` lets the Run go on.
   * `incomplete`: the agent reported its task incomplete and the commands were not run for it
   * (`blockIncompleteOnEnvironment`); the task starts over.
   */
  private blockOnMissingNode(
    run: Run,
    stageRunId?: string,
    what: 'commands' | 'incomplete' = 'commands',
  ): boolean {
    if (!this.deps.nodeMissing?.()) return false;
    const node = process.execPath;
    this.block(run.id, {
      kind: 'environment',
      message:
        what === 'incomplete'
          ? t({
              zh: `Agent 报告没有完成，而 Master 正在用的 node（${node}）已经不存在了（比如换 Node 版本时被删掉），检查命令会找不到 node、npm，Agent 多半也是因此没做完。这不是代码的问题：这次执行不算返工，也不消耗返工和重做次数；它的改动已撤销。Master 会自己找到能用的 node 并重启，重启后这个 Task 从开始前的提交重新执行。`,
              en: `The agent reported its task incomplete, and the node this Master runs on (${node}) is gone (deleted when switching Node versions, say): the verify commands would not find node and npm, which is most likely why. That is no fault of the code, so this execution does not count as rework and no rework or redo is used up; its changes were undone. The Master finds a usable node and restarts by itself, and the task starts over from the commit before it after the restart.`,
            })
          : t({
              zh: `Master 正在用的 node（${node}）已经不存在了（比如换 Node 版本时被删掉），所以没有运行准备命令或检查命令，免得它们找不到 node、npm 而白白失败。这不是代码的问题：不返工，也不消耗返工和重做次数。Master 会自己找到能用的 node 并重启，重启后 Run 自动接着做。`,
              en: `The node this Master runs on (${node}) is gone (deleted when switching Node versions, say), so no setup or verify commands were run: they would only fail for want of node and npm. That is no fault of the code, so there is no rework and no rework or redo is used up. The Master finds a usable node and restarts by itself, and the Run goes on after the restart.`,
            }),
      missing: node,
      ...(stageRunId ? { stageRunId } : {}),
    });
    return true;
  }

  /**
   * A command could not run for the environment: the program it starts first, or that program's
   * interpreter, is not in PATH. Either it failed with 127 (`environmentProblem`; `setup`,
   * `verify`, or `serve`: a command or acceptance stage's start command, `serviceNotReady`), or
   * the agent reported its task incomplete and the verify command was not run
   * (`incomplete`, see `blockIncompleteOnEnvironment`). Blocks the Run on it rather than sending
   * the work back or failing the Run: the agents cannot change the Master's environment, and a
   * redo would fail the same way. Whatever stage or task it was in stays where it is, to run the
   * commands (or the task's agent) again once the Run goes on (`checkEnvironment`, `start`, or a
   * retry by hand). Commands, or a service, meant for a container of the repo's image
   * (`block.container`) say what kept them from running there instead (`containerBlockMessage`).
   */
  private blockOnEnvironment(
    run: Run,
    command: string,
    block: EnvironmentBlock,
    what: 'setup' | 'verify' | 'serve' | 'incomplete',
    stageRunId?: string,
  ): void {
    const { missing } = block;
    const which =
      what === 'setup'
        ? t({ zh: `准备命令 \`${command}\``, en: `the setup command \`${command}\`` })
        : what === 'serve'
          ? t({
              zh: `服务启动命令 \`${command}\``,
              en: `the service's start command \`${command}\``,
            })
          : t({ zh: `检查命令 \`${command}\``, en: `the verify command \`${command}\`` });
    const message = block.container
      ? containerBlockMessage(
          { ...block, container: block.container },
          command,
          which,
          what === 'incomplete',
        )
      : environmentMessage(missing, command, which, what === 'incomplete');
    this.block(run.id, {
      kind: 'environment',
      message,
      missing,
      ...(block.container ? { container: block.container } : {}),
      ...(block.image !== undefined ? { image: block.image } : {}),
      ...(stageRunId ? { stageRunId } : {}),
    });
    this.scheduleEnvironmentCheck();
  }

  /** Runs blocked because their commands could not find a program (`environment`). */
  private environmentRuns(): Run[] {
    return this.store
      .listRuns({ status: 'blocked' })
      .filter((r) => r.blocked?.kind === 'environment');
  }

  /**
   * Runs blocked on the environment whose missing program is found again (installed meanwhile,
   * or in the PATH of a restarted Master) go back to the head of the queue, to run the blocked
   * commands again; with `all`, every such Run does (the Master just started, and its
   * environment may differ in ways the program alone does not show). Not while the node the
   * Master runs on is gone (it restarts soon), nor while the work switch is off; switching it on
   * checks again. While such Runs are left, it checks again every `ENVIRONMENT_CHECK_MS`. Returns
   * the Runs that went on. Runs whose commands were to run in a container go by what kept them
   * from running there (`environmentFixed`).
   */
  checkEnvironment(opts: { all?: boolean } = {}): string[] {
    clearTimeout(this.envTimer);
    this.envTimer = undefined;
    if (this.stopping) return [];
    const resumed: string[] = [];
    // A start while the switch is off: every such Run tries again once it is switched on.
    const all = opts.all === true || this.envAllPending;
    if (this.store.working && !this.deps.nodeMissing?.()) {
      this.envAllPending = false;
      for (const run of this.environmentRuns()) {
        const reason = all ? 'restart' : this.environmentFixed(run);
        if (reason && this.resumeEnvironment(run, reason)) resumed.push(run.id);
      }
    } else if (all) {
      this.envAllPending = true;
    }
    if (resumed.length > 0) this.kick();
    this.scheduleEnvironmentCheck();
    return resumed;
  }

  /** Check again in `ENVIRONMENT_CHECK_MS` while some Run waits for a missing program. */
  private scheduleEnvironmentCheck(): void {
    if (this.stopping || this.envTimer || this.environmentRuns().length === 0) return;
    const timer = setTimeout(() => this.checkEnvironment(), ENVIRONMENT_CHECK_MS);
    timer.unref();
    this.envTimer = timer;
  }

  /**
   * Why a Run blocked on the environment may go on now, short of a Master restart; null when
   * nothing shows that it may yet:
   * - `found`: what it missed is found in this machine's PATH (the commands' environment,
   *   `agentEnv`, has the Master's); for commands meant for a container, the docker executable
   *   config.yaml names now (`dockerBin`), which may have changed since;
   * - `image`: commands meant for a container, and the repo's image is no longer the one they
   *   were to run in (another one, or none: this machine's shell).
   * An image docker could not run, or a program it lacks, is never looked for: this machine's
   * PATH says nothing about the image's, and the image may be fixed under the same name.
   */
  private environmentFixed(run: Run): 'found' | 'image' | null {
    const blocked = run.blocked;
    if (!blocked) return null;
    if (blocked.container) {
      if (this.store.getRepo(run.repoId).container?.image !== blocked.image) return 'image';
      if (blocked.container !== 'docker') return null;
      const docker = dockerBin(this.cfg.master.bins);
      return missingProgram(docker, process.env) === null ? 'found' : null;
    }
    const { missing } = blocked;
    return missing && missingProgram(missing, process.env) !== null ? null : 'found';
  }

  /**
   * Put a Run blocked on the environment back at the head of the queue, in one transaction;
   * nothing changes when it was retried, cancelled or blocked on something else meanwhile.
   */
  private resumeEnvironment(run: Run, reason: 'restart' | 'found' | 'image'): boolean {
    const before = run.blocked;
    if (!before) return false;
    return this.store.tx(() => {
      const current = this.store.getRun(run.id);
      if (current.status !== 'blocked' || !sameBlock(current.blocked, before)) return false;
      this.store.event(run.id, 'environment.resumed', {
        reason,
        ...(before.missing ? { missing: before.missing } : {}),
        ...(before.container ? { container: before.container } : {}),
        ...(before.image !== undefined ? { image: before.image } : {}),
      });
      this.requeueHead(run.id, 'run.resumed');
      return true;
    });
  }

  /**
   * @param extension the file's, by its content: `md` for text people and agents read, `json` for
   *   a report kept as data (an acceptance's), which is read back by parsing it.
   */
  private saveArtifact(
    run: Run,
    sr: StageRun,
    name: string,
    kind: string,
    content: string,
    extension: 'md' | 'json' = 'md',
  ): void {
    const dir = join(this.deps.paths.artifactsDir, run.id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${name}-${sr.stageId}-r${sr.round}-${newId('a')}.${extension}`);
    writeFileSync(path, content);
    this.store.addArtifact({ runId: run.id, stageRunId: sr.id, name, kind, path });
  }

  /**
   * Verify commands that passed on `head`: those of the last agent task whose accepted
   * result is exactly this commit (a task without changes leaves HEAD at its base). Only tasks of
   * agent stages count: a review's task also starts on `head` and passes there, without commands.
   */
  private passedCommandsAt(run: Run, head: string): string[] {
    const tasks = this.store.listRunTasks(run.id);
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i] as Task;
      if (task.status !== 'passed' || !task.baseCommit) continue;
      if (this.stageKindOf(run, task) !== 'agent') continue;
      if ((task.commitSha ?? task.baseCommit) !== head) continue;
      const attempt = this.store.listAttempts(task.id).findLast((a) => a.outcome === 'passed');
      if (!attempt) return [];
      return this.store
        .listChecks(run.id)
        .filter((c) => c.attemptId === attempt.id && c.kind === 'command' && c.passed)
        .map((c) => c.name);
    }
    return [];
  }

  private workdir(run: Run): string {
    if (!run.worktreePath) {
      throw new Error(
        t({ zh: 'Run 的工作区还没有创建', en: "The Run's workspace has not been created yet" }),
      );
    }
    return run.worktreePath;
  }

  private runLogDir(runId: string): string {
    return join(this.deps.paths.logsDir, runId);
  }

  /**
   * Where the output of the service a stage round started goes (`withStageService`); one file a
   * round, each start of it appended. The dashboard shows its end.
   */
  serveLogPath(runId: string, stageRunId: string): string {
    return join(this.runLogDir(runId), `serve-${stageRunId}.log`);
  }

  private agentTimeoutMs(eff: EffectiveStage, agent: AgentConfig): number {
    const minutes =
      eff.def.timeout_minutes ?? agent.timeout_minutes ?? this.cfg.master.defaults.timeout_minutes;
    return minutes * 60_000;
  }

  private commandTimeoutMs(): number {
    return this.cfg.master.defaults.command_timeout_minutes * 60_000;
  }

  /**
   * Environment of agents and of the commands run on their work: no code host credentials, the
   * token variables config.yaml names now included (`hostTokenEnvNames`). With `run`, the
   * variables its repo has now (`readRepoSecrets`, read anew each time) go in too, as `runEnv`
   * gives them: for the agents that work on its code or check it (agent, review and acceptance
   * stages). Without, for those that only read it (an assessment, a plan), as for the scout, and
   * with the system's TMPDIR, not the Run's (`runEnv`). `binDir`, the directory of the agent's
   * `ares1-run` when it has one (`writeAgentRunScript`), comes first in PATH.
   */
  private agentEnv(run?: Pick<Run, 'id' | 'repoId'>, binDir?: string): NodeJS.ProcessEnv {
    const dropEnv = hostTokenEnvNames(this.cfg.master);
    if (!run) return prepareAgentEnv(this.deps.paths.agentGhConfigDir, {}, { dropEnv });
    if (binDir === undefined) return this.runEnv(run).env;
    const { vars } = readRepoSecrets(this.deps.paths, run.repoId);
    const tmpDir = this.runTmpDir(run);
    return prepareAgentEnv(this.deps.paths.agentGhConfigDir, vars, { binDir, tmpDir, dropEnv });
  }

  /**
   * The Run's temporary directory (`runTmpDir`), made if missing: the TMPDIR of its commands, its
   * service and the agents that work on its code or check it, apart from its worktree.
   */
  private runTmpDir(run: Pick<Run, 'id'>): string {
    const dir = runTmpDir(this.deps.paths, run.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Removes the Run's temporary directory (`runTmpDir`), with its worktree: nothing its commands,
   * service and agents left there is of use any more. Nothing there is fine. Never throws: what
   * cannot be removed is warned about in the Master's log, and left to the sweep
   * (`sweepLeftoverRunTmpDirs`), so that it fails no Run and no removal of a worktree.
   */
  private removeRunTmpDir(runId: string): void {
    const dir = runTmpDir(this.deps.paths, runId);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(
        t({
          zh: `[临时目录] 没能删除 Run ${runId} 的临时目录 ${dir}，之后的清理会再试：${errorMessage(err)}`,
          en: `[temporary directories] Could not remove the temporary directory ${dir} of Run ${runId}; the next sweep will try again: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /**
   * Removes the Run's directory of related repo snapshots (`relatedSnapshotsDir`) once it has
   * ended: none of its agents reads them any more. Nothing there is fine. Never rejects: what
   * cannot be removed is warned about in the Master's log, and left to the sweep
   * (`sweepLeftoverRelatedSnapshots`), so that it fails no Run and holds up no removal of a
   * worktree. `stop` waits for the removal.
   */
  private removeRelatedSnapshots(runId: string): Promise<void> {
    const dir = relatedSnapshotsDir(this.deps.paths, runId);
    const removal: Promise<void> = removeSnapshotDir(dir)
      .catch((err) => {
        console.warn(
          t({
            zh: `[相关仓库] 没能删除 Run ${runId} 的相关仓库快照 ${dir}，之后的清理会再试：${errorMessage(err)}`,
            en: `[related repos] Could not remove the related repo snapshots ${dir} of Run ${runId}; the next sweep will try again: ${errorMessage(err)}`,
          }),
        );
      })
      .finally(() => {
        this.snapshotRemovals.delete(removal);
      });
    this.snapshotRemovals.add(removal);
    return removal;
  }

  /**
   * The environment of the Run's commands (setup, verify, a command stage's, a merge's checks)
   * and of its service, as a recheck's and a trial's are made (`repoCommandEnv`): the agents'
   * with the variables the Run's repo has now, read anew each time, which cannot undo the agents'
   * isolation from the code hosts, and the Run's temporary directory as TMPDIR (`runTmpDir`), so
   * that what they leave there goes with the Run. `secrets`: the values of those variables and
   * what the repo's secret files hold, which a command or service given `env` may print, masked
   * in its log and in what is stored of its output. When the repo registered an image,
   * `container`: its commands, and a stage's service, run in a container of it with those
   * variables, through the docker executable config.yaml names now, the Run's temporary
   * directory mounted at its own path and their TMPDIR there as here (a variable of the repo
   * cannot be it, being reserved), the docker CLI with `processEnv`; run the commands with
   * `commandOptions`, the service with `withStageService`.
   */
  private runEnv(run: Pick<Run, 'id' | 'repoId'>): RepoCommandEnv {
    // Made before any command or container may use it: docker would make a missing one itself.
    const tmpDir = this.runTmpDir(run);
    const repo = this.store.getRepo(run.repoId);
    return repoCommandEnv(this.deps.paths, repo, this.cfg.master, tmpDir);
  }

  /**
   * What to mask of the Run's repo (`RepoCommandEnv.secrets`), read anew, where no environment is
   * needed: in a commit message, in what an agent answers. Unlike `runEnv`, it leaves the
   * agents' gh config directory alone, which an agent may be using. Silent: what is wrong with
   * the files is warned about by `runEnv`.
   */
  private runSecrets(run: Pick<Run, 'repoId'>): string[] {
    return readRepoSecrets(this.deps.paths, run.repoId, () => {}).secrets;
  }
}

/**
 * An agent's result with `secrets` masked (the values of its repo's variables and what its
 * secret files hold), before it is kept or used: its final message, its error and the permission
 * denials it reports. Its structured result too, found as the engine finds it
 * (`extractStructured`: the CLI's own, else the JSON in the final message) and kept as such, so
 * that the masked final message is never parsed: masking `true` or a key there would leave JSON
 * that does not parse. Strings the output format fixes (`schemaEnumValues` of `outputSchema`:
 * a verdict's `pass`, a status's `done`) stay as they are, or the result would mean something
 * else. Without values to mask, the result as it is.
 */
export function maskAgentResult(
  result: AgentResult,
  secrets: readonly string[],
  outputSchema: object,
): AgentResult {
  if (!secrets.some((value) => value.length >= MIN_SECRET_LENGTH)) return result;
  const mask = secretMasker(secrets);
  const structured = extractStructured(result.structured, result.finalMessage);
  return {
    ...result,
    finalMessage: mask(result.finalMessage),
    ...(structured !== undefined
      ? { structured: maskSecretsDeep(structured, secrets, schemaEnumValues(outputSchema)) }
      : {}),
    permissionDenials: result.permissionDenials.map(mask),
    ...(result.error !== undefined ? { error: mask(result.error) } : {}),
  };
}

/** Wait until `promise` settles or `signal` is aborted, whichever comes first. */
async function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Whether a Run is still blocked on the same thing a retry started from. */
function sameBlock(now: BlockInfo | null, before: BlockInfo): boolean {
  return (
    now !== null &&
    now.kind === before.kind &&
    now.taskId === before.taskId &&
    now.stageRunId === before.stageRunId
  );
}

/** USD for messages, e.g. "$1.60"; amounts under a cent keep more digits. */
export function formatUsd(usd: number): string {
  return usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** Estimate cost from configured unit prices when the CLI does not report it. */
export function estimateCost(agent: AgentConfig, usage: AgentResult['usage']): number | undefined {
  if (!agent.price) return undefined;
  return (
    (usage.inputTokens * agent.price.input + usage.outputTokens * agent.price.output) / 1_000_000
  );
}

/**
 * Commit message for an accepted task: rounds after the first are marked in the title so
 * repeated rounds of one stage can be told apart; the Agent line records model and effort.
 * Commits may be pushed to GitHub, so the user's home directory is left out of the goal and the
 * agent's summary, which often name files by their absolute paths in the worktree, and so are
 * `secrets` (the values of the repo's variables and what its secret files hold), which the goal
 * of a Run taking over a failed check or the agent's summary may quote.
 */
export function commitMessage(input: {
  stageName: string;
  round: number;
  goal: string;
  summary: string;
  runId: string;
  agent: Pick<AgentConfig, 'id' | 'cli'>;
  attempt: Pick<Attempt, 'model' | 'actualModel' | 'effort'>;
  /** The task's step when the stage's plan split it into several (`planning: llm`). */
  step?: { index: number; total: number; title: string };
  secrets?: readonly string[];
}): string {
  const secrets = input.secrets ?? [];
  // Before the cut, which could otherwise leave part of the home directory or of a value.
  const goalLine =
    redactForGitHub(input.goal, undefined, secrets).split('\n')[0]?.slice(0, 60) ?? '';
  const stage =
    input.round > 1
      ? t({
          zh: `${input.stageName}（第 ${input.round} 轮）`,
          en: `${input.stageName} (round ${input.round})`,
        })
      : input.stageName;
  const { agent, attempt, step } = input;
  const model = attempt.actualModel ?? attempt.model ?? t({ zh: '未知', en: 'unknown' });
  const effort = attempt.effort ?? t({ zh: '默认', en: 'default' });
  const stepLine = step
    ? t({
        zh: `第 ${step.index}/${step.total} 步：${step.title}\n\n`,
        en: `Step ${step.index}/${step.total}: ${step.title}\n\n`,
      })
    : '';
  return redactForGitHub(
    `${stage}: ${goalLine}\n\n${stepLine}${input.summary}\n\nRun: ${input.runId}\nAgent: ${agent.id} (${agent.cli}, model: ${model}, effort: ${effort})\n`,
    undefined,
    secrets,
  );
}

export { ConflictError, NotFoundError };

/** "1 retry", "2 retries": English only, Chinese writes 「n 次」 in place. */
function retryTimes(n: number): string {
  return n === 1 ? '1 retry' : `${n} retries`;
}

function reworkTimes(n: number): string {
  return n === 1 ? '1 rework' : `${n} reworks`;
}

function unknownAgent(agentId: string): string {
  return t({
    zh: `Agent ${agentId} 不存在或未启用`,
    en: `Agent ${agentId} does not exist or is disabled`,
  });
}

function alreadyFinished(status: string): string {
  return t({ zh: `Run 已经结束（${status}）`, en: `The Run has already finished (${status})` });
}

/** The error of a sweep that could not remove the directories `failed` lists (`dir: why`). */
function notRemovedError(failed: readonly string[]): Error {
  return new Error(
    t({
      zh: `${failed.length} 个目录没删掉，下次再试：\n${failed.join('\n')}`,
      en: `${failed.length === 1 ? '1 directory was' : `${failed.length} directories were`} not removed and will be tried again next time:\n${failed.join('\n')}`,
    }),
  );
}

/** What the Master's log says when `sweepLeftoverRelatedSnapshots` rejected with `err`. */
export function leftoverRelatedSnapshotsWarning(err: unknown): string {
  return t({
    zh: `[相关仓库] 补删已结束的 Run 留下的相关仓库快照失败：${errorMessage(err)}`,
    en: `[related repos] Could not remove the leftover related repo snapshots of Runs that ended: ${errorMessage(err)}`,
  });
}
