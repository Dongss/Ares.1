// The HTTP API contract, shared by the Master and the dashboard (web/).
// Type declarations only: the dashboard imports this file, so it must not pull in Node modules.

import type { AgentEvent } from '../adapters/types.js';
import type {
  DiskWaitEventData,
  TargetCi,
  TargetCiCheck,
  TargetHealth,
  TargetRepairState,
} from '../config/flow.js';
import type {
  AgentConfig,
  AgentEntry,
  AutoAcceptConfig,
  GiteaRepoConfig,
  GitHubRepoConfig,
  GitLabRepoConfig,
  ScoutConfig,
  SourceFile,
  TemplateFile,
  WorkflowTemplate,
} from '../config/schema.js';
import type { Availability, RunTimes } from '../engine/times.js';
import type { Lang } from '../i18n.js';
import type {
  AgentAttemptTotals,
  AgentScoutTotals,
  Approval,
  Artifact,
  Attempt,
  BlockKind,
  CheckResult,
  ContainerProblemKind,
  FailedAttempt,
  HostPlatform,
  Iteration,
  IterationChild,
  Proposal,
  Repo,
  RepoContainer,
  RepoServe,
  Run,
  RunStatus,
  StageRun,
  TargetBrokenPhase,
  Task,
} from '../store/types.js';

/** A normalized agent event of one attempt, numbered so a viewer can merge history and live. */
export interface AgentEventRecord {
  /** 1, 2, 3… within the attempt. */
  seq: number;
  ts: string;
  event: AgentEvent;
}

/** `agent` events on GET /api/stream. */
export interface LiveAgentEvent extends AgentEventRecord {
  runId: string;
  attemptId: string;
}

/** 404 body of GET /api/attempts/:id/log when the raw log of an execution is not there. */
export interface RawLogMissing {
  error: string;
  /**
   * Deleted by the Master once its Run had ended over RAW_LOG_KEEP_DAYS ago
   * (`runRawLogsExpired` in src/config/flow.ts); the execution's events are still there. false:
   * missing for another reason.
   */
  pruned: boolean;
}

/**
 * Where POST /api/repos gets the repo at `path` from, when it is not there yet: cloned from `url`
 * by the Master (https://, ssh://, user@host:path or an absolute path on this machine), or a new
 * repo with an empty first commit on its target branch.
 */
export type RepoInputSource = { kind: 'clone'; url: string } | { kind: 'init' };

/**
 * Body of POST /api/repos. Without `source`, `path` is a git repo already there; with it, `path`
 * is missing or an empty directory, filled by the source. `targetBranch` left out: the branch
 * checked out (a clone's is the remote's default branch, a new repo's is main).
 */
export interface RepoInput {
  name: string;
  path: string;
  targetBranch?: string;
  verifyCommands: string[];
  setupCommands: string[];
  /** Left out or null: no service. */
  serve?: RepoServeInput | null;
  /** Left out or null: no image, the commands run in this machine's shell. */
  container?: RepoContainer | null;
  /**
   * Its related repos, each by id or name: registered repos other than this one. Saved as their
   * ids, in this order, each once (`Repo.related`). Left out: none.
   */
  related?: string[];
  source?: RepoInputSource;
}

/**
 * A repo's service as POST and PATCH /api/repos take it: `readyPath` left out is `/`,
 * `readyTimeoutSeconds` (1–3600) left out is 120.
 */
export type RepoServeInput = Pick<RepoServe, 'command'> &
  Partial<Pick<RepoServe, 'readyPath' | 'readyTimeoutSeconds'>>;

/**
 * Body of PATCH /api/repos/:id: what is left out stays as it is; `serve: null` removes the
 * repo's service, `container: null` its image (the commands go back to this machine's shell).
 */
export interface RepoPatchInput {
  targetBranch?: string;
  verifyCommands?: string[];
  setupCommands?: string[];
  serve?: RepoServeInput | null;
  container?: RepoContainer | null;
  /**
   * All its related repos, replacing those it had, each by id or name: registered repos other
   * than this one. Saved as their ids, in this order, each once; `[]` removes them all.
   */
  related?: string[];
}

/** One of a repo's environment variables as the API shows it: its name, never its value. */
export interface RepoEnvVar {
  name: string;
  /** Always true: there is a value, which the API never gives. */
  set: true;
}

/** One of a repo's secret files as the API shows it: its path, never its content. */
export interface RepoFile {
  /** Relative to the repo's root, `/` between its parts. */
  path: string;
}

/**
 * A repo as GET /api/repos lists it, and as POST, PATCH /api/repos/:id, PUT /api/repos/:id/env
 * and PUT /api/repos/:id/files answer: the registration (its service, container image and the ids
 * of its related repos included), the names of its environment variables and the paths of its secret files, each
 * sorted, and whether its target branch is broken by itself now (`targetBranchHealth` of the
 * repo's name). Their values and contents stay with the Master.
 */
export type RepoView = Repo & {
  env: RepoEnvVar[];
  files: RepoFile[];
  targetHealth: TargetHealth;
  /**
   * The requirement to fix the target branch the Master filed for the time it has been broken
   * now (`targetRepairOf`): where it went (an issue's number and link, or a proposal's id),
   * whether it was accepted without a human, whether it still waits for a human to accept it,
   * and its Run. null while the branch is ok, before one is filed, or once it was closed as no
   * longer needed.
   */
  targetRepair: TargetRepairState | null;
  /**
   * How the CI of the target branch on the repo's code host stands (`targetCiOf`): the commit the
   * branch pointed at there, its checks as a whole and the failed ones, from the latest
   * `repo.target_ci`. null for a repo whose CI the Master does not follow (`targetCiPlatform`:
   * the local backlog's, one without `push`) or before it was first read.
   */
  targetCi: TargetCi | null;
};

/**
 * Body of PUT /api/repos/:id/env, the repo's variables as a whole: a string sets the value,
 * null keeps the one the variable has, a name left out is deleted.
 */
export interface RepoEnvInput {
  env: Record<string, string | null>;
}

/** What is wrong with one variable of PUT /api/repos/:id/env (`RepoEnvRejected`). */
export interface RepoEnvVarProblem {
  /** The variable's name, as the body has it. */
  name: string;
  /** What is wrong with it, in the Master's language; never its value. */
  problem: string;
}

/**
 * The 400 of PUT /api/repos/:id/env, with the variables' file untouched: what is wrong, and with
 * which variables, so that a form can show each problem on the variable's row.
 */
export interface RepoEnvRejected {
  /** The problems in one sentence, for a client that shows only it. */
  error: string;
  /**
   * The variables with a problem, each once, in the order of the body. Empty when the body as a
   * whole is wrong (not an object of variables, say).
   */
  variables: RepoEnvVarProblem[];
}

/**
 * Body of PUT /api/repos/:id/files, some of the repo's secret files (path relative to the repo's
 * root → content): a string sets or replaces the content of the file at that path, null deletes
 * it, a path left out stays as it is.
 */
export interface RepoFilesInput {
  files: Record<string, string | null>;
}

/**
 * The setup, verify and start commands the files at a repo's root suggest
 * (`detectProjectCommands` in src/workspace/detect.ts, which returns this type).
 */
export interface DetectedCommands {
  /** Setup commands, one per entry, in the order to run. */
  setup: string[];
  /** Verify commands, one per entry, in the order to run. */
  verify: string[];
  /**
   * The start command suggested for the repo's service (`RepoServe.command`), the ready path to
   * go with it and, for people, which file and script it comes from and what the service must do
   * (listen on $PORT). The ready timeout is left to its default. null when the files suggest
   * none with any confidence; `basis` then has a line saying so and why.
   */
  serve: { command: string; readyPath: string; basis: string } | null;
  /**
   * The environment variables the project's example env file at the root (.env.example and the
   * like) lists, for people to register; null when there is no such file. `basis` has a line on
   * it when there is one.
   */
  envVars: DetectedEnvVars | null;
  /**
   * For people: which files each suggestion comes from, one line per ecosystem recognised, one
   * more when no start command is suggested, and one on the example env file when there is one.
   */
  basis: string[];
}

/**
 * The variables an example env file lists (`KEY=…` lines; values are never read): only names a
 * repo may register (`repoEnvNameProblem`), each once, in the file's order. Empty when the file
 * has none, or is a symlink, whose content is not read.
 */
export interface DetectedEnvVars {
  names: string[];
  /** The file at the root they come from, such as `.env.example`. */
  file: string;
}

/**
 * The container image suggested for a repo's commands (`Repo.container`): the image field of its
 * devcontainer.json, else the official image of the language its first version file (.nvmrc,
 * .node-version, .python-version, .tool-versions) names, such as `node:20`.
 */
export interface DetectedImage {
  image: string;
  /**
   * For people: which file and field or version it comes from, what was ignored (the other
   * languages named) and which files said nothing usable, in the Master's language.
   */
  basis: string;
}

/**
 * The container image a repo's devcontainer.json or version files suggest
 * (`detectContainerImage`), and why the files read suggested none.
 */
export interface ImageDetection {
  /** The container image suggested; null when the files suggest none. */
  image: DetectedImage | null;
  /**
   * Why each file read gave no image, one sentence each in the Master's language, in the order
   * read (a file with several unusable lines, .tool-versions, may have several): with `image`
   * null, why none was suggested; empty only when none of the files is on the branch as a
   * regular file (a symlink is not read), so that an empty list means there was nothing to read.
   * With an image suggested, the files read before the one it comes from that gave none, which
   * its basis lists too.
   */
  imageSkipped: string[];
}

/**
 * GET /api/repos/:id/detect: the setup, verify and start commands the files at the root of the
 * repo's target branch suggest, and the variables its example env file lists
 * (`detectProjectCommands`), and the container image its devcontainer.json or version files
 * suggest (`detectContainerImage`), read from the commit it is at. `basis`, `serve.basis`,
 * `image.basis` and `imageSkipped` are in the Master's language.
 */
export interface RepoDetection extends DetectedCommands, ImageDetection {
  /** The target branch read, and the commit it was at. */
  branch: string;
  commit: string;
}

/**
 * Body of POST /api/repos/:id/trial: the commands to try instead of the registered ones, each
 * group left out to try the registered one. Nothing is saved.
 */
export interface RepoTrialInput {
  setupCommands?: string[];
  verifyCommands?: string[];
  /**
   * The service to try instead of the registered one, its defaults as POST and PATCH
   * /api/repos fill them in. Left out: the registered one (none when the repo has none); null:
   * no service this time.
   */
  serve?: RepoServeInput | null;
}

/** How a trial's service went: started after the setup commands, stopped once it answered. */
export interface RepoTrialService {
  /** Whether it answered at its ready path within the ready timeout. */
  ok: boolean;
  /**
   * Why it did not (null when it did): `exited`, the start command ended (or could not be
   * started, `missingProgram` among others) before the service answered; `timeout`, it did not
   * answer within the ready timeout; `aborted`, the Master stopped meanwhile.
   */
  reason: 'exited' | 'timeout' | 'aborted' | null;
  /** The start command's exit code when it exited; null otherwise or when a signal ended it. */
  exitCode: number | null;
  /** `http://127.0.0.1:<port>` where it answered, without the ready path; null when it did not. */
  url: string | null;
  /** The port it was given in `PORT` to listen on; null when it was not started. */
  port: number | null;
  /** From starting it until it answered, or until it was given up on. */
  durationMs: number;
  /**
   * End of its output: once it answered, up to its stop; else up to when it was given up on.
   */
  outputTail: string;
  /**
   * The program (or that program's interpreter) the start command could not find in the
   * environment, as for a command (`RepoTrialResult.missingProgram`): a problem of the Master's
   * environment, not of the repo. Found before anything runs, nothing of the trial runs (and the
   * service is not started); found once it exited, the verify commands still do. null otherwise.
   * For the service of a repo that registered an image, what `container` says kept it from
   * running in a container of it.
   */
  missingProgram: string | null;
  /**
   * Set with `missingProgram` when the service was to run in a container of the repo's image
   * (`Repo.container`): what kept it from running there, as for a command
   * (`RepoTrialResult.container`). `docker`: no docker executable here, found before anything
   * ran; `image`: docker could not run a container of the image (exit code 125); `program`: the
   * program its start command runs first is not in the image (exit code 127).
   */
  container?: RepoTrialContainerProblem;
}

/** Where a trial of a repo's commands is: under way, or over with every command passed or not. */
export type RepoTrialStatus = 'running' | 'passed' | 'failed';

/** One command of a trial, once it ran or was found unable to run. */
export interface RepoTrialResult {
  kind: 'setup' | 'verify';
  command: string;
  ok: boolean;
  /** null when it timed out, was stopped, or did not run for want of its program. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** End of its combined output; empty when it did not run. */
  outputTail: string;
  /**
   * The program (or that program's interpreter) not found in the commands' environment
   * (`environmentProblem` / `firstMissingCommand` in src/verify/commands.ts): a problem of the
   * Master's environment, not of the repo. Such a command does not run. null otherwise. For a
   * command of a repo that registered an image, what `container` says kept it from running in a
   * container of it.
   */
  missingProgram: string | null;
  /**
   * Set with `missingProgram` when the command was to run in a container of the repo's image
   * (`Repo.container`): what kept it from running there (`kind`) and the image. `docker`: this
   * machine has no docker executable, `missingProgram` naming the one looked for (bins.docker),
   * and nothing ran; `image`: docker could not run a container of the image (exit code 125: it
   * could not be pulled, say), `missingProgram` naming the image; `program`: `missingProgram`
   * is not found in the image (exit code 127). Left out: `missingProgram` is not found in this
   * machine's environment, as for a repo without an image.
   */
  container?: RepoTrialContainerProblem;
}

/** What kept a trial's command, or its service, from running in a container of the repo's image. */
export interface RepoTrialContainerProblem {
  kind: ContainerProblemKind;
  image: string;
}

/**
 * GET /api/repos/:id/trial: the latest trial of the repo's setup and verify commands, and of its
 * service, on the commit its target branch was at, kept in memory only (gone when the Master
 * restarts). It failed when a command failed, the service did not answer, or `error` is set.
 */
export interface RepoTrial {
  repoId: string;
  status: RepoTrialStatus;
  /** The target branch tried, and the commit it was at; null when it could not be read. */
  branch: string;
  sha: string | null;
  /**
   * The image whose containers the commands and the service run in: the one the repo registered
   * (`Repo.container`) as the trial started. null: they run in this machine's shell.
   */
  image: string | null;
  startedAt: string;
  endedAt: string | null;
  /** The commands tried: the request's, or the registered ones. */
  setupCommands: string[];
  verifyCommands: string[];
  /**
   * The service tried, the request's or the registered one, with its defaults filled in; null
   * when none was.
   */
  serve: RepoServe | null;
  /**
   * The commands run so far, in order. Setup commands come first; the first failure ends the
   * trial, so the commands after it are not run.
   */
  results: RepoTrialResult[];
  /**
   * How the service went, once it answered and was stopped or was given up on; it is started
   * after the setup commands all passed and before the verify commands, which run whether it
   * answered or not. null while it has not been started yet, or with no service to try.
   */
  serviceResult: RepoTrialService | null;
  /** Why the trial could not go on besides a command failing, in the Master's language. */
  error: string | null;
  /** The commands' and the service's output, overwritten by the repo's next trial. */
  log: string | null;
}

/**
 * `notice` messages on GET /api/stream: changes of what the Master keeps in memory only, so no
 * event of the database tells of them. `repo.trial`: a trial of the repo's commands started, ran
 * one command or ended.
 */
export interface LiveNotice {
  type: 'repo.trial';
  repoId: string;
  status: RepoTrialStatus;
}

/** GET /api/runs items. */
export type RunSummary = Omit<Run, 'template'> & {
  templateName: string;
  /** Some attempts have no known cost, so `costUsd` is a lower bound. */
  costUnknown: boolean;
  currentStage: { id: string; name: string; round: number } | null;
  /**
   * As on GET /api/runs/:id: the Run is queued waiting in place for its agent's quota or for its
   * agent's API to answer again; null when it does not wait for its agent.
   */
  rateLimited: RateLimitedWait | null;
  /** As on GET /api/runs/:id: the Run is queued because `concurrency.max_runs` Runs execute. */
  waitingForMaxRuns: boolean;
  /** As on GET /api/runs/:id: the Run waits for a Run expected to change the same paths. */
  waitingForConflict: ConflictWait | null;
  /** As on GET /api/runs/:id: the Run waits for its repo's target branch to be fixed. */
  waitingForTarget: TargetWait | null;
  /** As on GET /api/runs/:id: the Run waits for room on a disk the Master writes to. */
  waitingForDisk: DiskWait | null;
};

/** GET /api/runs/:id */
export interface RunDetail {
  run: Run;
  repo: Repo;
  stageRuns: StageRun[];
  tasks: Task[];
  attempts: Attempt[];
  checks: CheckResult[];
  approvals: Approval[];
  artifacts: Artifact[];
  /**
   * What each round of the Run's acceptance stages found, oldest first: read from the rounds'
   * `acceptance` artifacts; one that cannot be read or parsed is left out.
   */
  acceptance: AcceptanceResultView[];
  /**
   * The service each round of the Run's stages with `serve: true` (command and acceptance stages)
   * ran against, oldest first: whether it became ready, its address and the end of its log. A
   * round that has not come to its service yet is left out.
   */
  services: StageServiceView[];
  /**
   * The Run's time split into agent work, queueing and waiting for people, as the scout's digest
   * and the issue's closing comment split it. Only parts that ended count while the Run goes on.
   */
  times: RunTimes;
  /**
   * Where the Run's worktree and branch are: as recorded on the Run, or, before its setup commands
   * pass, where the Master creates them (`worktrees/<run-id>`, `ares1/<run-id>`). Those
   * exist unrecorded while the setup runs, and stay behind when it fails or is interrupted.
   */
  workspace: { path: string; branch: string };
  /**
   * Whether `workspace.path` is still on disk: removed after a merge, or by hand for a failed /
   * cancelled Run (POST /api/runs/:id/cleanup).
   */
  worktreeExists: boolean;
  /** Whether `workspace.branch` still exists; it goes together with the worktree. */
  branchExists: boolean;
  /**
   * The Run is queued because its agent was out of quota or rate-limited (`kind: rate_limited`),
   * or could not reach its API (`kind: unreachable`), and tries the same task again at `retryAt`
   * (ISO; then also waiting for room if `concurrency.per_repo` other Runs of the repo execute, or
   * `concurrency.max_runs` in all), with since when it has been waiting and the CLI's latest
   * error. null when it is not waiting for its agent. The wait holds across a Master restart: the
   * new Master restores it from the Run's recorded `task.rate_limited` or `task.unreachable`
   * event.
   */
  rateLimited: RateLimitedWait | null;
  /**
   * The Run is queued and waits for room under config.yaml's `concurrency.max_runs`: that many
   * Runs execute across every repo (`waitsForMaxRuns` in src/config/flow.ts). false when no limit
   * is set, the total is not reached, or the Run waits for its agent (`rateLimited`).
   */
  waitingForMaxRuns: boolean;
  /**
   * The Run is queued because another Run of its repo that executes (or waits for its pull
   * request) and has not merged yet expects to change these paths too, by both assessments'
   * touches: working on them at once would most likely conflict at the merge. It goes on once
   * that Run has merged or ended (`conflictBlocker` in src/config/flow.ts). null when it does not
   * wait for one.
   */
  waitingForConflict: ConflictWait | null;
  /**
   * The Run is queued and does not start because its repo's target branch is broken by itself
   * (`waitsForTargetFix` in src/config/flow.ts): whatever it did would fail the same way, its
   * retries and redos spent for nothing. It goes on by itself once the branch is found fixed
   * (`repo.target_fixed`), from the task it stopped before when a task's verify command found the
   * branch broken. A human lets it through once by pausing and resuming it (`targetWaitLifted`);
   * cancelling works as for any Run. null when it does not wait for it, nor while it waits for its
   * agent (`rateLimited`) or for room on the disks (`waitingForDisk`). Read from the events, so it
   * holds across a Master restart.
   */
  waitingForTarget: TargetWait | null;
  /**
   * The Run is queued and does not start because a disk the Master writes to is low on room
   * (`waitsForDisk` in src/config/flow.ts): it would most likely fail making its worktree,
   * installing, building or logging. It goes on by itself once no disk is low (`master.disk_ok`).
   * null when no disk is low, nor while it waits for its agent (`rateLimited`). Read from the
   * events, so it holds across a Master restart.
   */
  waitingForDisk: DiskWait | null;
  /**
   * The Run failed and its issue is redone as a new Run, at this time at the earliest (ISO;
   * `redoDueAt`): the wait after a failure doubles with each attempt. Later when today's
   * automatic spending reached its limit or the work switch is off. null when the issue is not
   * waiting for a redo.
   */
  redoAt: string | null;
}

/**
 * One acceptance criterion as the acceptance agent checked it: passed, failed, or `skipped` when
 * it could not check it. `evidence`: what it did and saw, or why it could not check.
 */
export interface AcceptanceCheckView {
  criterion: string;
  result: 'pass' | 'fail' | 'skipped';
  evidence: string;
}

/** One round of an acceptance stage: its verdict, every criterion checked and the summary. */
export interface AcceptanceResultView {
  /** The `acceptance` artifact it was read from. */
  artifactId: string;
  stageRunId: string;
  stageId: string;
  round: number;
  verdict: 'pass' | 'fail';
  checks: AcceptanceCheckView[];
  summary: string;
}

/**
 * Where the service of a stage round stands, by how its last start went: `ready` it answered
 * (`stage.service_ready`, or the ready line of its log for a round without such an event, as in
 * the Runs from before the events named their round); `not_ready` it did not, and the round's
 * failed check 「启动服务：…」 says why (`stage.service_not_ready`), or it was stopped before it
 * answered; `starting` it is being started now; `none` the repo registers no start command, so
 * the round ran without one (`stage.no_service`).
 */
export type StageServiceState = 'ready' | 'not_ready' | 'starting' | 'none';

/** The service one round of a stage with `serve: true` started for its commands or agent. */
export interface StageServiceView {
  stageRunId: string;
  stageId: string;
  round: number;
  state: StageServiceState;
  /**
   * Its address (`http://127.0.0.1:<port>`) when `ready`; null otherwise. On the Master's
   * machine, and only while the stage round runs: the service is stopped when the round ends.
   */
  url: string | null;
  /**
   * The end of its log (`serve-<stage round id>.log`): the start command, its output, when it was
   * ready and how it ended, each start of the round appended. '' without a log.
   */
  log: string;
  /** Whether the log goes on before `log`, cut to its last lines. */
  logTruncated: boolean;
}

/**
 * What holds a queued Run in the queue, as GET /api/runs and GET /api/runs/:id give it (each null
 * or false when it does not): its agent, `concurrency.max_runs`, a Run it overlaps, its target
 * branch, room on the disks.
 */
export type QueueWaits = Pick<
  RunDetail,
  'rateLimited' | 'waitingForMaxRuns' | 'waitingForConflict' | 'waitingForTarget' | 'waitingForDisk'
>;

/**
 * A queued Run waiting in place for its agent, using up no attempt: what for, which agent, when
 * the Run goes on, since when it has been waiting and the CLI's latest error.
 */
export interface RateLimitedWait {
  /**
   * `rate_limited`: the agent is out of quota or rate-limited, and the Run goes on once the quota
   * is expected back. `unreachable`: the agent could not reach its API (the network refused or
   * dropped the request, or the API was overloaded), and the Run tries again with a backoff
   * (`UNREACHABLE_WAIT` in src/config/flow.ts) until it answers.
   */
  kind: 'rate_limited' | 'unreachable';
  agentId: string;
  /** When the Run tries the same task again (ISO). */
  retryAt: string;
  /**
   * When the wait began (ISO): the start of the first of the task's attempts in a row that hit
   * the same.
   */
  since: string;
  /** The CLI's error of the latest such attempt, as it gave it; null when it gave none. */
  error: string | null;
}

/**
 * A queued Run waiting for another Run of its repo that expects to change the same places: that
 * Run's id, and the paths both expect to change (the more specific of each overlapping pair).
 */
export interface ConflictWait {
  runId: string;
  paths: string[];
}

/**
 * What a queued Run waits on while disks the Master writes to are low (`diskWaitOf` in
 * src/config/flow.ts): the disk found low first of them, the room its `master.disk_low` found
 * left, the marks, since when, and how many disks are low.
 */
export type DiskWait = DiskWaitEventData;

/**
 * What a queued Run waits on while its repo's target branch is broken by itself, as the repo's
 * latest `repo.target_broken` says (`targetBranchHealth` in src/config/flow.ts).
 */
export interface TargetWait {
  /** The repo's name. */
  repo: string;
  /**
   * The target branch's commit the command failed on, with none of any Run's changes; for phase
   * ci, the commit whose CI checks failed on the code host.
   */
  commit: string;
  /**
   * Whether a setup command or a task's verify command failed there, or (ci) the CI checks on the
   * code host (a repo with `watch_ci`).
   */
  phase: TargetBrokenPhase;
  /** The command that failed; for phase ci, the names of the failed checks. */
  command: string;
  /** When the target branch was found broken (ISO): the time of that `repo.target_broken`. */
  since: string;
  /**
   * For phase ci, when that `repo.target_broken` has it: the code host whose CI failed. Absent on
   * events recorded before it was kept, and for setup and verify.
   */
  platform?: HostPlatform;
  /**
   * For phase ci, when that `repo.target_broken` has them: the failed checks, each with its link
   * (masked when recorded; the dashboard opens only http and https ones) and conclusion.
   */
  checks?: TargetCiCheck[];
}

/** Where a Run's worktree and branch are and whether they are still there. */
export type RunWorkspaceState = Pick<RunDetail, 'workspace' | 'worktreeExists' | 'branchExists'>;

/** Run statuses whose workspace GET /api/workspaces lists. */
export type FinishedRunStatus = Extract<
  RunStatus,
  'completed' | 'failed' | 'cancelled' | 'dropped'
>;

/**
 * GET /api/workspaces items: a finished Run whose worktree or branch is still there, most
 * recently finished first. Failed and cancelled Runs keep theirs on purpose; a completed or
 * dropped one only when its commits were not all in the target branch, so it was not removed.
 */
export interface KeptWorkspace extends RunWorkspaceState {
  run: {
    id: string;
    /** First line of the goal. */
    title: string;
    repoId: string;
    repoName: string;
    status: FinishedRunStatus;
    finishedAt: string | null;
  };
  /**
   * The workspace is recorded on the Run; false = created before the setup commands passed
   * and left behind by a failed or interrupted setup (`workspace` then follows the naming rule).
   */
  recorded: boolean;
  /** POST /api/runs/:id/cleanup accepts it: failed / cancelled Runs only, as that endpoint. */
  canCleanUp: boolean;
}

/** GET /api/runs/:id/diff (null before the Run has a workspace). */
export interface DiffView {
  base: string;
  head: string;
  stat: string;
  patch: string;
  truncated: boolean;
}

/** The templates a registered repo keeps in .ares1/workflows/, as committed on its target branch. */
export interface RepoTemplatesView {
  /** The repo's name as registered. */
  repo: string;
  /** The target branch the files were read from, and the commit it was at. */
  branch: string;
  sha: string;
  /**
   * The repo's valid templates, including earlier versions standing in for files that now fail
   * (`lastGood`), and those whose id the home directory also has (`shadowed`), although Runs get
   * the home directory's.
   */
  templates: WorkflowTemplate[];
  /** Every file with its source, including invalid ones, by file name. */
  files: TemplateFile[];
}

/**
 * GET /api/config (reloaded when the files change), also the answer of PUT /api/repos/:id/source,
 * the one setting written from the dashboard.
 */
export interface ConfigView {
  /** config.yaml's `language`: what the Master writes in, and the dashboard's default. */
  language: Lang;
  /**
   * config.yaml's `concurrency.per_repo`: how many Runs of a repo execute at the same time (their
   * merges go one at a time).
   */
  perRepo: number;
  /**
   * config.yaml's `concurrency.max_runs`: how many Runs of all repos together execute at the same
   * time; null = no limit beyond `perRepo`.
   */
  maxRuns: number | null;
  /** Valid and enabled agents. */
  agents: AgentConfig[];
  /** Valid templates of the home directory. */
  templates: WorkflowTemplate[];
  /**
   * Problems keyed by "agents.yaml#<id>", "workflows/<file>" or a repo's
   * "<repo>:.ares1/workflows/<file>"; those items are not used.
   */
  errors: Record<string, string[]>;
  /** Problems that disable nothing, keyed by "config.yaml" or a template file's key. */
  warnings: Record<string, string[]>;
  /** The configuration directory (Master home). */
  dir: string;
  configFile: SourceFile;
  agentsFile: SourceFile;
  /** Every entry of agents.yaml, including disabled and invalid ones. */
  agentEntries: AgentEntry[];
  /**
   * The CLIs the Master has an adapter for, which agents.yaml's `cli` may name, each with whether
   * it is on this machine (also the answer of POST /api/clis/refresh).
   */
  clis: CliInfo[];
  /** Every file in workflows/ with its source, including invalid ones. */
  templateFiles: TemplateFile[];
  /**
   * The templates registered repos keep in their own .ares1/workflows/, in repo name order; repos
   * without such files are left out. Each repo's are seen by that repo only, after the home
   * directory's (`resolveTemplate`).
   */
  repoTemplates: RepoTemplatesView[];
  /**
   * Where each repo named under config.yaml's `github.repos`, `gitlab.repos`, `gitea.repos` or
   * `backlog.repos` takes its requirements from, by repo name (`requirementSource`: a name in more than one is
   * the first's). A registered repo missing here has no source, so no Run is created for it.
   */
  repoSources: Record<string, RepoSourceView>;
  /** When the configuration in use was loaded (it reloads when the files change). */
  loadedAt: string;
  /** The last reload failed; the previous configuration is still in use. */
  reloadError: { message: string; at: string } | null;
  /** Changed settings that need a Master restart to take effect. */
  restartNeeded: string[];
}

/**
 * Where a repo's requirements come from (`requirementSource`): GitHub issues of `issuesRepo`
 * ("owner/name" as configured; null = resolved by gh from the repo's remotes), GitLab issues of the
 * project at `issuesRepo` ("group/subgroup/name") on `host`, Gitea issues of the repo at
 * `issuesRepo` ("owner/name") on the Gitea at `url` (`gitea.url`, e.g. https://codeberg.org), or
 * the local backlog.
 */
export type RepoSourceView =
  | {
      source: 'github';
      issuesRepo: string | null;
      settings: RepoHostSettings<GitHubRepoConfig['deliver']>;
    }
  | {
      source: 'gitlab';
      host: string;
      issuesRepo: string;
      settings: RepoHostSettings<GitLabRepoConfig['deliver']>;
    }
  | {
      source: 'gitea';
      url: string;
      issuesRepo: string;
      settings: RepoHostSettings<GiteaRepoConfig['deliver']>;
    }
  | { source: 'backlog'; settings: RepoBacklogSettings };

/**
 * A repo's entry in the source its requirements come from, as loaded: the schema's defaults
 * filled in, and what is left out null. Named as in config.yaml, so the dashboard's form starts
 * from it and sends it back (PUT /api/repos/:id/source).
 */
export interface RepoSourceSettings {
  template: string;
  /** null: no scouting. */
  scout: ScoutConfig | null;
  /** `max_per_day` null: no daily limit. */
  auto_accept: Omit<AutoAcceptConfig, 'max_per_day'> & { max_per_day: number | null };
  auto_merge: boolean;
  max_run_attempts: number;
  /** null: no limit. */
  daily_budget_usd: number | null;
}

/**
 * The settings of a repo of a code host's: also whether it pushes, how its work goes there, and
 * whether the platform's CI failing on the target branch counts as the branch broken.
 */
export interface RepoHostSettings<Deliver extends string> extends RepoSourceSettings {
  push: boolean;
  deliver: Deliver;
  /** Has an effect only with `push` (`targetCiPlatform`). */
  watch_ci: boolean;
}

/**
 * The settings of a local backlog repo: also whether it keeps its target branch in step with a
 * plain git remote, and which.
 */
export interface RepoBacklogSettings extends RepoSourceSettings {
  /**
   * Push the target branch to `remote` after each merge, and pull it from there at the start of
   * each round, fast-forwarding the local target branch.
   */
  push: boolean;
  /** The git remote of the repo's local clone it pushes to and pulls from, by name. */
  remote: string;
}

/**
 * The AI scout of a PUT /api/repos/:id/source body, as written under the entry's `scout:`; a
 * field left out is left out of config.yaml too, so the schema's default applies.
 */
export interface RepoScoutInput {
  agent: string;
  /** In the order the scout switches to them; left out (or empty) = none. */
  fallback_agents?: string[];
  auto?: boolean;
  interval_minutes?: number;
  max_proposals?: number;
}

/** The `auto_accept:` of a PUT /api/repos/:id/source body; fields left out take the defaults. */
export interface RepoAutoAcceptInput {
  max_risk?: AutoAcceptConfig['max_risk'];
  max_size?: AutoAcceptConfig['max_size'];
  max_per_day?: number;
}

/** What every source of requirements takes, named as in config.yaml (`ProposalSourceSchema`). */
export interface RepoSourceFieldsInput {
  template: string;
  /** null or left out: no scouting. */
  scout?: RepoScoutInput | null;
  auto_accept?: RepoAutoAcceptInput;
  auto_merge?: boolean;
  max_run_attempts?: number;
  daily_budget_usd?: number;
}

/**
 * Body of PUT /api/repos/:id/source: where the repo's requirements come from, written as its
 * entry under config.yaml's `github.repos`, `gitlab.repos`, `gitea.repos` or `backlog.repos`
 * (`none`: under none of them). Field names are config.yaml's; only the fields given are written,
 * so those left out take the schema's defaults, and fields a platform does not have are refused.
 */
export type RepoSourceInput =
  | ({
      platform: 'github';
      issues_repo?: string;
      push?: boolean;
      deliver?: 'push' | 'pr';
      /** The platform's CI failing on the target branch counts as the branch broken. */
      watch_ci?: boolean;
    } & RepoSourceFieldsInput)
  | ({
      platform: 'gitlab';
      issues_repo: string;
      push?: boolean;
      deliver?: 'push' | 'mr';
      /** The platform's CI failing on the target branch counts as the branch broken. */
      watch_ci?: boolean;
    } & RepoSourceFieldsInput)
  | ({
      platform: 'gitea';
      issues_repo: string;
      push?: boolean;
      deliver?: 'push' | 'pr';
      /** The platform's CI failing on the target branch counts as the branch broken. */
      watch_ci?: boolean;
    } & RepoSourceFieldsInput)
  | ({
      platform: 'backlog';
      /** Push to and pull from the git remote `remote` (`RepoBacklogSettings.push`). */
      push?: boolean;
      /** The git remote's name, as `git remote` lists it; left out: origin. */
      remote?: string;
    } & RepoSourceFieldsInput)
  | { platform: 'none' };

/**
 * The 400 of PUT /api/repos/:id/source: the body or the settings it asks for have problems, and
 * config.yaml was left as it was.
 */
export interface RepoSourceRejected {
  /** The problems in one sentence, for a client that shows only it. */
  error: string;
  /** The problems one by one, in the Master's language, for a form to list. */
  problems: string[];
}

/**
 * Why a CLI's executable cannot be used, as the check on this machine found (`CliInfo.problem`):
 * - `not_found`: no such file, at the absolute path or in any directory of the Master's PATH;
 * - `not_executable`: there is such a file, but it cannot be executed;
 * - `version_failed`: it is there, but `<bin> --version` failed or took too long.
 */
export type CliProblem = 'not_found' | 'not_executable' | 'version_failed';

/** A CLI the Master has an adapter for, with what the check on this machine found of it. */
export interface CliInfo {
  /** As agents.yaml's `cli` names it, e.g. "codex". */
  cli: string;
  /**
   * Whether its adapter can run an agent read-only, as assessments, plans of a stage's tasks and
   * scouts need.
   */
  readOnly: boolean;
  /**
   * The executable its adapter starts: config.yaml's `bins`, else the default, as the Master
   * started with (a change of `bins` needs a restart). null = its adapter starts none (tests'),
   * so nothing is checked.
   */
  bin: string | null;
  /**
   * Whether the executable is on this machine and can be executed (its `--version` may still
   * have failed); null until the first check has ended, or with no `bin`.
   */
  found: boolean | null;
  /**
   * The file found, the user's home directory as `~`: the one used, or with `not_executable` the
   * one that cannot be executed; null when there is none.
   */
  path: string | null;
  /** The first line `<bin> --version` printed, the home directory as `~`; null without it. */
  version: string | null;
  /** Why it cannot be used, or its version is unknown; null when nothing is wrong, or unchecked. */
  problem: CliProblem | null;
  /** When the check the fields above come from ended; null before the first one has. */
  checkedAt: string | null;
  /**
   * A check is going on now: at start, after the configuration reloads, or asked for (POST
   * /api/clis/refresh). The fields above are the last one's meanwhile.
   */
  checking: boolean;
}

/**
 * State of an agent on GET /api/agents: the state of its agents.yaml entry, or `removed` for an
 * agent that is not in agents.yaml any more but has executions or scouts on record.
 */
export type AgentState = AgentEntry['state'] | 'removed';

/**
 * GET /api/agents items: every entry of agents.yaml as on GET /api/config
 * (`agentEntries`, in file order), then the `removed` agents by id. Totals cover everything on
 * record, not a time range; agents without records have zeros.
 */
export interface AgentSummary {
  id: string;
  state: AgentState;
  /** The agents.yaml entry; null when removed. */
  entry: AgentEntry | null;
  /** Executions in Runs. */
  runs: Omit<AgentAttemptTotals, 'agentId'>;
  /** Scouts. */
  scouts: Omit<AgentScoutTotals, 'agentId'>;
  /**
   * The agent is out of quota or rate-limited now, across its Runs and scouts; null when it is
   * not, and for an agent no longer in agents.yaml, which runs nothing.
   */
  quota: AgentQuotaView | null;
}

/**
 * An agent out of quota or rate-limited (`agentQuotaLimit` in src/config/flow.ts): one of its
 * attempts in Runs or its scouts hit a limit after the last of them that completed, and the quota
 * is not expected back yet. Its Runs and scouts wait for it in place meanwhile; it is over with
 * the first of them that completes, or once `until` is past.
 */
export interface AgentQuotaView {
  /**
   * Since when (ISO): the end of the agent's first attempt or scout that hit a limit after the
   * last one that completed.
   */
  since: string;
  /**
   * When the quota is expected back (ISO), as the newest of them says: the reset time the CLI
   * gave plus a margin, else the backoff. Its Runs and scouts try again then.
   */
  until: string;
}

/**
 * Body of PUT /api/agents/:id: the whole entry of agents.yaml, field names as there
 * (`AgentSchema`). Only the fields given are written, so those left out take the schema's
 * defaults, and a field the entry had that the body leaves out is removed.
 */
export interface AgentInput {
  /** One of the CLIs the Master has an adapter for (`CliInfo.cli`). */
  cli: string;
  model: string;
  /**
   * Not for a CLI whose effort cannot be set in this field (part of its model names, or none at
   * all: `effortFieldProblem`).
   */
  effort?: NonNullable<AgentConfig['effort']>;
  tier?: AgentConfig['tier'];
  cost?: AgentConfig['cost'];
  tags?: string[];
  /** false: kept in agents.yaml but not used. */
  enabled?: boolean;
  permission?: AgentConfig['permission'];
  args?: string[];
  price?: { input: number; output: number };
  timeout_minutes?: number;
}

/** Body of POST /api/agents: a new entry of agents.yaml, with its id. */
export interface NewAgentInput extends AgentInput {
  /** Starts with a lowercase letter; lowercase letters, digits, - and _ only. */
  id: string;
}

/** A template whose stages use an agent, by `agent` or `agent_candidates`. */
export interface AgentTemplateUse {
  /** null: in the home directory's workflows/; else the repo that keeps it in .ares1/workflows/. */
  repo: string | null;
  /** The file's name, e.g. "self-dev.yaml". */
  file: string;
  /** The template's id, as the file has it; null when it has none. */
  template: string | null;
  /** The stages that use the agent, by id, in the template's order. */
  stages: string[];
}

/**
 * A repo whose AI scout is an agent: `scout.agent` of its requirements source in config.yaml, or
 * one of its `scout.fallback_agents` (`fallback`).
 */
export interface AgentScoutUse {
  repo: string;
  source: 'github' | 'gitlab' | 'gitea' | 'backlog';
  fallback: boolean;
}

/**
 * Where the configuration uses an agent: the template files, valid or not (a template that uses a
 * disabled agent is disabled itself until the agent is enabled again), and the scouts.
 */
export interface AgentUses {
  templates: AgentTemplateUse[];
  scouts: AgentScoutUse[];
}

/** What POST /api/agents (201), PUT and DELETE /api/agents/:id answer once agents.yaml is saved. */
export interface AgentSaved {
  /** GET /api/agents as it is now: the change in use, unless `reloaded` is false. */
  agents: AgentSummary[];
  /**
   * Whether the configuration loaded again with the change. false: agents.yaml is saved, but the
   * configuration failed to load (config.yaml broken meanwhile, say), so the one loaded before
   * stays in use, `agents` included, until it loads; `warnings` says so first, with why.
   */
  reloaded: boolean;
  /** Where the agent is used now; empty after DELETE, which is refused while it is used. */
  uses: AgentUses;
  /**
   * This change disabled the agent while `uses` has something: the templates and requirements
   * sources that are disabled with it until it is enabled again, in a sentence in the Master's
   * language. null otherwise, an agent disabled already whose other settings changed included.
   */
  notice: string | null;
  /**
   * What to know, in the Master's language, saving all the same: that the configuration failed
   * to load again, a setting its CLI cannot honor exactly, and problems the change brought to
   * templates or requirements sources.
   */
  warnings: string[];
}

/**
 * The 400 of POST /api/agents and PUT /api/agents/:id: the body or the entry it asks for has
 * problems, and agents.yaml was left as it was.
 */
export interface AgentRejected {
  /** The problems in one sentence, for a client that shows only it. */
  error: string;
  /** The problems one by one, in the Master's language. */
  problems: string[];
}

/** The 409 of DELETE /api/agents/:id while templates or scouts use the agent. */
export interface AgentInUse {
  /** In the Master's language, listing the templates and their stages, and the scouts. */
  error: string;
  uses: AgentUses;
}

/**
 * Why a trial run of an agent did not succeed, and so what a human has to do about it:
 * - `not_installed`: its CLI is not on this machine: starting it found no such executable
 *   (ENOENT), or the check of the CLIs had already found none, and then nothing was started.
 *   Install the CLI, or point config.yaml's `bins` at it;
 * - `auth`: the CLI is not logged in, or its account may not use the API or the model (an
 *   invalid API key, 401, 403, an expired token). Log in again;
 * - `rate_limited`: out of quota or rate-limited. Wait for the quota to come back;
 * - `unreachable`: the request never reached the agent's API, or the API did not handle it
 *   (network refused, no connection, overloaded). Check the network or proxy;
 * - `timeout`: no answer within the trial's time (`AGENT_TRIAL_TIMEOUT_MS`);
 * - `failed`: any other failure; its message tells what.
 */
export type AgentTrialKind =
  | 'not_installed'
  | 'auth'
  | 'rate_limited'
  | 'unreachable'
  | 'timeout'
  | 'failed';

/**
 * A trial run of an agent: a tiny task through its CLI, in an empty temporary directory, to tell
 * whether the agent can be used on this machine now.
 */
export interface AgentTrialResult {
  /** The CLI finished the task; with false, `kind` tells why not. */
  ok: boolean;
  /** How long it took, from asking to the answer, in milliseconds. */
  durationMs: number;
  /**
   * What it cost in US dollars: as the CLI reported it, else estimated from the agent's `price`;
   * 0 when nothing was started (`not_installed`); omitted when neither tells (unknown, not free).
   */
  costUsd?: number;
  /**
   * The model the CLI said it used (e.g. the full id behind an alias), else the agent's `model`;
   * omitted when nothing was started: the CLI's executable was found missing before, or at spawn
   * (`not_installed`).
   */
  model?: string;
  /** Why it did not succeed; omitted when `ok`. */
  kind?: AgentTrialKind;
  /**
   * The CLI's error, or what went wrong, in short, through `redactForGitHub` before it is cut
   * short: the user's home directory as `~`, secret values masked. Omitted when there is nothing
   * to say.
   */
  message?: string;
}

/** GET /api/health */
export interface HealthView {
  ok: boolean;
  /** The first of `activeRuns`, null when none executes; kept for older clients. */
  activeRun: string | null;
  /**
   * The Runs executing now, at most `concurrency.per_repo` per repo and `concurrency.max_runs` in
   * all, in the order they started. Lowering a limit stops none of them, so there may be more for
   * a while.
   */
  activeRuns: string[];
  /** The work switch: off = nothing new starts. */
  working: boolean;
  /** The Master sends system notifications itself; the dashboard then stays quiet. */
  systemNotify: boolean;
  /**
   * The Master also POSTs notifications to a webhook (notify.webhook); the dashboard still sends
   * its own. Never the address or headers.
   */
  webhookNotify: boolean;
  /** Commit of the running Master's install directory; the dashboard reloads when it changes. */
  version: string | null;
  /** Whether the Master keeps the machine from sleeping now (config.yaml's keep_awake), and why not. */
  keepAwake: KeepAwakeView;
  /**
   * The disks the Master writes to, as its latest look found them (src/host/disk-watch.ts), one
   * entry each however many of the paths it checks are on it; empty before the first look ends.
   */
  disks: DiskView[];
}

/** One disk the Master writes to: the room left on it, and whether it is low. */
export interface DiskView {
  /** Which disk: the first of its paths the Master checks (`DiskEventData.key`). */
  key: string;
  /**
   * The paths the Master checks that are on this disk: its data directory, worktrees/ and tmp/,
   * the registered repos' paths, in that order.
   */
  paths: string[];
  /** Room left for an ordinary user, in bytes. */
  freeBytes: number;
  /** Size of the disk, in bytes. */
  totalBytes: number;
  /**
   * Whether it is low: it had less than DISK_LOW_FREE_BYTES left and has not had
   * DISK_OK_FREE_BYTES since (`diskHealth`).
   */
  low: boolean;
  /** Since when it has been low (ISO); null when it is not. */
  lowSince: string | null;
}

/**
 * GET /api/health for a request from elsewhere than this machine without a login: only that the
 * Master answers, nothing of what it runs.
 */
export interface HealthBrief {
  ok: true;
}

/**
 * GET /api/session: whether the dashboard needs no login (`local`), and whether it is logged in,
 * so that it shows the login page or a logout button.
 */
export interface SessionView {
  /** From this machine itself, through no proxy: no login needed. */
  local: boolean;
  /** With a session cookie of a login, or the access token as a bearer token. */
  loggedIn: boolean;
}

/**
 * Why the API asks for a login: `login` = the request showed no token, `wrong_token` = the token
 * it gave is not the access token, `no_token` = the data directory holds no token yet, so no
 * login can succeed until one is made.
 */
export type LoginReason = 'login' | 'wrong_token' | 'no_token';

/** The 401 of the API to a request that needs a login and has none, or a wrong token. */
export interface LoginRequired {
  error: string;
  /** Always true: tells the dashboard to show its login page. */
  login: true;
  reason: LoginReason;
}

/** The 429 of the API while the request's source address may not try a token again. */
export interface LoginLocked {
  error: string;
  /** How long until it may try again. */
  retryAfterMs: number;
}

/** POST /api/session/rotate: the token was replaced; never the token itself. */
export interface TokenRotated {
  ok: true;
  /** The file that holds the new token. */
  file: string;
}

/**
 * GET /api/access: whether the dashboard can be opened from elsewhere than this machine, and
 * where the access token is kept; never the token itself.
 */
export interface AccessView {
  /**
   * The address the Master listens on: the CLI's `--listen`, else config.yaml's `listen`. Before
   * it listens (in-process tests), config.yaml's.
   */
  listen: string;
  /** The port it listens on; before it listens, config.yaml's. */
  port: number;
  /**
   * Whether it listens beyond this machine (`listen` is no loopback address), so that other
   * devices reach it directly. Without, they reach it only through an SSH tunnel or a proxy.
   */
  remote: boolean;
  /**
   * Whether requests from elsewhere than this machine need the access token: always, those a
   * proxy on this machine forwards included.
   */
  tokenRequired: boolean;
  /** The file the access token is kept in. */
  tokenFile: string;
  /** Whether that file holds a valid token: without one, no login from elsewhere succeeds. */
  tokenExists: boolean;
  /** Whether this request came from this machine itself: only then may it replace the token. */
  local: boolean;
}

/**
 * Why the Master holds no lock against sleep though it could on this machine: `disabled` =
 * config.yaml's keep_awake is false; `not_working` = the work switch is off; `restarting` = the
 * program holding it ended by itself, and is started again after a wait; `stopped` = the Master
 * is shutting down.
 */
export type KeepAwakeOffReason = 'disabled' | 'not_working' | 'restarting' | 'stopped';

/**
 * Why the Master cannot keep this machine from sleeping: `unsupported_platform` = neither macOS
 * nor Linux; `program_missing` = the program it would use (caffeinate, systemd-inhibit) is not on
 * the PATH.
 */
export type KeepAwakeUnavailableReason = 'unsupported_platform' | 'program_missing';

/**
 * Whether the Master keeps the machine from sleeping (src/host/keep-awake.ts). The dashboard
 * words it from these fields.
 */
export type KeepAwakeView =
  /** The program holding the lock runs: the machine does not sleep on its own (lid and battery aside). */
  | { state: 'active'; reason: null; program: string }
  | { state: 'off'; reason: KeepAwakeOffReason; program: string | null }
  | { state: 'unavailable'; reason: KeepAwakeUnavailableReason; program: string | null };

/**
 * GET /api/availability: how much of the last 24 hours and of the last 7 × 24 hours, both ending
 * now, the Master could work (the work switch on, the machine awake), and what kept it from
 * working the rest (`availability` in src/engine/times.ts). Of the Master as a whole: the stats
 * page's range and repo do not apply.
 */
export interface AvailabilityView {
  /** Now, when the figures were taken (ISO): where both windows end. */
  at: string;
  /** The last 24 hours. */
  day: Availability;
  /** The last 7 × 24 hours. */
  week: Availability;
}

/**
 * GET /api/outages items: an agent of agents.yaml whose outage goes on. It could not reach its
 * API (the network or region refused, the connection failed, the API overloaded) in its latest
 * attempt or scout that said anything of the API, counted over its Runs and its scouts together
 * (`agentOutage` in src/config/flow.ts). Its Runs and scouts wait for it in place meanwhile; it
 * is over with the first of them that gets an answer again.
 */
export interface AgentOutageView {
  agentId: string;
  /**
   * When it began (ISO): the end of the agent's first attempt or scout that could not reach its
   * API after the last one that got an answer.
   */
  since: string;
  /** When the latest of its attempts or scouts that could not reach the API ended (ISO). */
  lastAt: string;
  /** The CLI's error of the latest of them that gave one, as it said it; null when none did. */
  lastError: string | null;
  /**
   * It has lasted long enough (AGENT_UNREACHABLE_NOTIFY_AFTER_MS) that `agent.unreachable` was
   * recorded and a human told; its end will be told too (`agent.reachable`).
   */
  notified: boolean;
}

/** How one channel of a test notification went (POST /api/notify/test). */
export interface NotifyTestChannel {
  /** The channel is set up, so the test was sent through it; false = nothing was sent. */
  enabled: boolean;
  /** It was sent: the command ended well, or the webhook answered with a 2xx status. */
  ok: boolean;
  /** Why it failed, in the Master's language; null when it did not or was not sent. */
  reason: string | null;
}

/**
 * The outcome of a test notification, sent through each channel the Master notifies by under
 * the configuration in use. Never the webhook's address or headers: they may carry tokens.
 */
export interface NotifyTestResult {
  system: NotifyTestChannel & {
    /** The Master can send system notifications on its platform (macOS, Linux). */
    supported: boolean;
  };
  webhook: NotifyTestChannel & {
    /** The HTTP status the webhook answered with; null when it gave no answer or was not sent. */
    status: number | null;
  };
}

/**
 * What a repo whose requirements the Master works on shows alike, whichever source they come
 * from: GitHub issues (`GitHubRepoStatus`) or the local backlog (`BacklogRepoStatus`).
 */
export interface ProposalSourceStatus {
  /** Repo name as registered on the dashboard. */
  name: string;
  template: string;
  /** Why the Master cannot work on this repo's requirements; empty when fine. */
  problems: string[];
  scout: {
    agent: string;
    /**
     * `fallback_agents`: the agents the scout switches to, in this order, while the one before is
     * out of quota; empty when none.
     */
    fallbackAgents: string[];
    /**
     * The latest scout (the one running, if any) ran with a fallback agent: `agent`, switched to
     * from `from`, the agents before it that were out of quota, in their order (from its
     * `scout.started` event). null when it ran with `scout.agent`, or there is none.
     */
    fallback: { agent: string; from: string[] } | null;
    /** Scouts on its own when the repo is idle. */
    auto: boolean;
    /** At least this many minutes between automatic scouts; 0 = no minimum. */
    intervalMinutes: number;
    maxProposals: number;
    running: boolean;
    lastAt: string | null;
    /**
     * Why no automatic scout starts right now, as of the last poll (`until`: it may start after
     * that time); null = it may start at the next poll.
     */
    waiting: { reason: string; until?: string } | null;
    /**
     * The repo's iteration under way (pending, active or blocked), if any: until it is over a
     * scout plans no other, so a scout by hand takes no direction (POST /api/scouts refuses a
     * `goal` with 409).
     */
    openIteration: { id: string; title: string } | null;
  } | null;
  autoAccept: {
    maxRisk: 'none' | 'low' | 'mid' | 'high';
    /** Largest size accepted automatically, together with maxRisk. */
    maxSize: 'S' | 'M' | 'L';
    /** null = no daily limit. */
    maxPerDay: number | null;
    usedToday: number;
  };
  /** Runs from the repo's requirements merge without approval. */
  autoMerge: boolean;
  /**
   * Today's spend on scouts, auto-accepted Runs and automatic redos; dailyUsd null = no limit.
   */
  budget: { dailyUsd: number | null; spentToday: number; reached: boolean };
  /**
   * Runs a requirement (an issue, or a local proposal, a step of an iteration included) gets at
   * most, the first included (`max_run_attempts`); 1 = never redone.
   */
  maxRunAttempts: number;
}

/** One repo whose issues on a code host (GitHub or GitLab) the Master works on. */
export interface GitHubRepoStatus extends ProposalSourceStatus {
  /** "owner/name" (a GitLab project's path: "group/subgroup/name") once known. */
  issuesRepo: string | null;
  /** The target branch is pushed to the code host after merges. */
  push: boolean;
  /**
   * How Runs deliver (`deliver`): push = merged into the local target branch, which is pushed;
   * pr (GitHub) / mr (GitLab) = the Run's branch is pushed and a pull request (a merge request
   * on GitLab) opened, the Run completes once it merges.
   */
  deliver: 'push' | 'pr' | 'mr';
}

/** GET /api/github and GET /api/gitlab: a code host's section of config.yaml and its bridge. */
export interface GitHubStatus {
  /** Which code host it is. */
  platform: HostPlatform;
  /**
   * Where the platform's issues are linked to: for GitLab its host name (`gitlab.host`:
   * gitlab.com or a self-hosted one); for Gitea its address (`gitea.url`, e.g.
   * https://codeberg.org, with the path it is served under if any); null for GitHub, and for Gitea
   * without a gitea section.
   */
  host: string | null;
  /** config.yaml has the platform's section (`github` / `gitlab` / `gitea`). */
  enabled: boolean;
  account: string | null;
  /**
   * The environment variable of the Master's the platform's API token is read from: Gitea's
   * `gitea.token_env`; null for GitHub and GitLab, whose CLIs (gh, glab) keep their logins
   * themselves, and for Gitea without a gitea section.
   */
  tokenEnv: string | null;
  pollMinutes: number;
  lastPollAt: string | null;
  /** The last call to the code host that failed; cleared by a poll without errors. */
  lastError: { message: string; at: string } | null;
  repos: GitHubRepoStatus[];
}

/** One repo whose requirements come from the local backlog (backlog.repos). */
export interface BacklogRepoStatus extends ProposalSourceStatus {
  /**
   * Proposals waiting for a human or for the automatic acceptance; an iteration waiting counts
   * as one, accepted or rejected as a whole, and its steps not at all.
   */
  pendingProposals: number;
  /**
   * The target branch is kept in step with the git remote `remote` of the repo's clone: pulled
   * from at the start of each round, pushed to at its end.
   */
  push: boolean;
  /** The name of that git remote (`remote`), whether push is on or not. */
  remote: string;
  /**
   * What the Master saw of the remote since it started; null while push is off. Kept in memory
   * only: empty after a restart until a round reaches the remote again.
   */
  remoteSync: BacklogRemoteSync | null;
}

/** What the Master saw of a local backlog repo's git remote (`BacklogRepoStatus.remoteSync`). */
export interface BacklogRemoteSync {
  /**
   * The last fetch that reached the remote: when, and the commit the target branch was at there;
   * commit null when the remote has no such branch (yet).
   */
  lastPull: { at: string; commit: string | null } | null;
  /** The last push of the target branch: when, and the commit pushed. */
  lastPush: { at: string; commit: string } | null;
  /**
   * The target branch (`local`) and the remote's (`remote`) have diverged, each with commits the
   * other lacks, not merged yet: nothing is pushed until they are. `since`: when the Master first
   * saw this pair. `mergedBy`: who merges them now: the Master by itself (not tried yet, waiting
   * for a missing program, or its checked merge waiting to be fast-forwarded to), the Run `runId`
   * the merge was handed to after the Master's merge conflicted or failed the checks, or a human.
   */
  diverged: {
    local: string;
    remote: string;
    since: string;
    mergedBy: 'master' | 'run' | 'human';
    runId: string | null;
  } | null;
  /**
   * The last fetch (`op: 'pull'`) or push that failed, git's message in the Master's language;
   * null once a round reached the remote with no failure.
   */
  error: { op: 'pull' | 'push'; message: string; at: string } | null;
}

/**
 * GET /api/repos/:id/remotes: a git remote of the repo's clone, with the URL it fetches from,
 * without the user name, password or token in it.
 */
export interface RepoGitRemote {
  name: string;
  /** Empty when the remote has no URL. */
  url: string;
}

/** GET /api/backlog: the local backlog of the repos without GitHub. */
export interface BacklogStatus {
  /** config.yaml has a `backlog` section. */
  enabled: boolean;
  pollMinutes: number;
  lastPollAt: string | null;
  /** The last thing a poll could not do; cleared by a poll without errors. */
  lastError: { message: string; at: string } | null;
  repos: BacklogRepoStatus[];
}

/**
 * GET /api/proposals: a proposal of the local backlog, newest first. `author` says whether a
 * scout proposed it, a human wrote it (POST /api/proposals) or the Master opened it to fix the
 * repo's target branch (`targetRepair`).
 */
export interface ProposalView extends Proposal {
  /** Name of its repo as registered on the dashboard. */
  repo: string;
  /**
   * Status of the latest Run it became once accepted; null before, or when there is no such Run.
   */
  runStatus: RunStatus | null;
  /**
   * Its latest Run failed and it is redone as a new Run, at this time at the earliest (ISO;
   * `proposalRedoDueAt`): the wait after a failure doubles with each attempt. Later when today's
   * automatic spending reached its limit or the work switch is off. null when it does not wait
   * to be redone, a step whose iteration no longer wants it included.
   */
  redoAt: string | null;
  /**
   * How many Runs it gets in all, `attempt` among them: its repo's `max_run_attempts`, or
   * `attempt` when past that (`attemptsAllowed`). null once its repo left backlog.repos.
   */
  maxAttempts: number | null;
  /**
   * A human may start it over (`proposalRestartable`, POST /api/proposals/:id/restart): it failed,
   * and the iteration it is a step of, if any, still wants it.
   */
  restartable: boolean;
}

/** POST /api/proposals/:id/accept: the proposal, accepted, and the Run created from it. */
export interface ProposalAccepted {
  proposal: ProposalView;
  run: RunSummary;
}

/**
 * POST /api/proposals/:id/restart: the proposal, started over (accepted again, attempt 1), and
 * the Run created for it.
 */
export type ProposalRestarted = ProposalAccepted;

/**
 * POST /api/proposals: the requirement a human wrote, as a proposal of author human. Started
 * (`start` true, the default): accepted, with the Run created from it; otherwise pending, without
 * `run`.
 */
export interface ProposalWritten {
  proposal: ProposalView;
  run?: RunSummary;
}

/** One Run that worked on a step of an iteration. */
export interface IterationRunView {
  id: string;
  status: RunStatus;
  costUsd: number;
  /** Some of its attempts have no known cost, so `costUsd` is a lower bound. */
  costUnknown: boolean;
}

/** One step of an iteration's plan, with where it stands. */
export interface IterationChildView extends IterationChild {
  /**
   * The steps it still waits for, by position (`unmetDependencies` in src/config/flow.ts), while
   * it has not started (planned, waiting or ready); empty once it has, or with nothing to wait for.
   */
  waitingFor: number[];
  /** Every Run that worked on it, oldest first: failed attempts and redos included. */
  runs: IterationRunView[];
  /**
   * The rest is read from its proposal, in the local backlog only, as GET /api/proposals gives
   * it; null, empty or false on GitHub and before it has a proposal. Which attempt its latest Run
   * is (`Proposal.attempt`).
   */
  attempt: number | null;
  /** How many Runs it gets in all (`ProposalView.maxAttempts`). */
  maxAttempts: number | null;
  /** When its failed Run is redone, while it waits to be (`ProposalView.redoAt`). */
  redoAt: string | null;
  /** Its Runs that failed and why, oldest first (`Proposal.failures`). */
  failures: FailedAttempt[];
  /** A human may start it over (`ProposalView.restartable`). */
  restartable: boolean;
}

/**
 * GET /api/iterations items (newest first) and GET /api/iterations/:id: an iteration with its
 * repo's name, each step with its Runs, and what it got done and used so far.
 */
export interface IterationView extends Omit<Iteration, 'children'> {
  /** Name of its repo as registered on the dashboard. */
  repo: string;
  children: IterationChildView[];
  /** Its steps that are done, of all of them; replaced ones not counted (`iterationProgress`). */
  progress: { done: number; total: number };
  /** Over every Run of every step, failed attempts and replaced steps included. */
  totals: {
    runs: number;
    costUsd: number;
    /** Some attempts have no known cost, so `costUsd` is a lower bound. */
    costUnknown: boolean;
    /** From its acceptance to its end, or to when it was read; null while not accepted. */
    elapsedMs: number | null;
    /** The agents' executions in all of its Runs. */
    agentMs: number;
  };
}

/** GET /api/upgrade: the Master upgrading itself. */
export interface UpgradeStatus {
  /** `upgrade.auto` in config.yaml. */
  auto: boolean;
  /** The git checkout the Master runs from; null = not from a build, cannot upgrade itself. */
  installDir: string | null;
  /** Commit running now and the latest one of its origin, as of the last check. */
  current: string | null;
  latest: string | null;
  /**
   * idle: not checked yet; off: auto upgrade off; unavailable: no install dir; up_to_date;
   * waiting: behind, waits for running work or the work switch; upgrading: handed over to the
   * script; skipped: this commit failed before; blocked: needs a human (see message).
   */
  state:
    | 'idle'
    | 'off'
    | 'unavailable'
    | 'up_to_date'
    | 'waiting'
    | 'upgrading'
    | 'skipped'
    | 'blocked';
  message: string | null;
  checkedAt: string | null;
}

/** Time ranges of GET /api/stats: today, the last 7 / 30 days (whole local days), everything. */
export type StatsRange = 'today' | '7d' | '30d' | 'all';

/** One agent and model in GET /api/stats. */
export interface StatsAgent {
  agentId: string;
  /**
   * The model the CLI reported, else the configured one (scouts: the configured one); null for
   * attempts recorded before models were tracked.
   */
  model: string | null;
  /** Agent executions in Runs. */
  attempts: number;
  /** Scouts run by this agent. */
  scouts: number;
  /** Known costs of both; unknown ones are left out and counted in `costUnknown`. */
  costUsd: number;
  costUnknown: number;
  /** Tokens of the executions in Runs (scouts do not record tokens). */
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Start to end of every finished execution and scout. */
  durationMs: number;
}

/** Times Runs got blocked for one reason (BlockKind), from the `run.blocked` events. */
export interface StatsBlocks {
  kind: BlockKind;
  count: number;
  /** Blocks a human has handled already (retried or terminated). */
  handled: number;
  /** Blocked to handled, summed over the handled ones. */
  waitMs: number;
}

/**
 * GET /api/stats?range=today|7d|30d|all&repo=<id or name>: totals summed by the Master for
 * the Stats page. Each record counts by when it happened: Runs and Tasks by creation, executions and
 * scouts by start, agents' trials by end, approvals by request, blocks by when the Run got
 * blocked. Per-Run figures (rounds, durations, average cost) cover the whole life of the Runs
 * created in the range.
 */
export interface StatsView {
  range: StatsRange;
  /** The repo filtered on; null = every repo. */
  repoId: string | null;
  /** Start of the range (local midnight, ISO); null = from the beginning. */
  since: string | null;
  /** When the figures were taken (ISO). */
  at: string;
  runs: {
    total: number;
    /** Current status of the Runs created in the range; statuses without Runs are left out. */
    byStatus: Partial<Record<RunStatus, number>>;
    /** Created from GitHub issues. */
    fromIssues: number;
    /** Of those, accepted by the Master without a human. */
    autoAccepted: number;
    /** Of those, completed with the issue closed. */
    issuesClosed: number;
    /** Completed ones, with their total cost (known part) and created → finished times. */
    completed: {
      count: number;
      costUsd: number;
      avgMs: number | null;
      medianMs: number | null;
    };
  };
  tasks: number;
  /** Agent executions in Runs. */
  attempts: number;
  scouts: {
    total: number;
    /** Issues proposed. */
    proposals: number;
    /** Proposals accepted without a human. */
    autoAccepted: number;
  };
  cost: {
    /** Known cost of the agent executions in Runs. */
    runsUsd: number;
    scoutsUsd: number;
    /** Finished executions in Runs without a known cost (e.g. cursor-agent without a configured price). */
    unknownAttempts: number;
    /** Completed scouts without a known cost. */
    unknownScouts: number;
    /**
     * Known cost of the agents' trial runs from the dashboard (`agent.trialed` events, by when
     * they ended). A trial is no repo's: it is left out of `byRepo`, and 0 when a repo is chosen.
     */
    trialsUsd: number;
    /**
     * Trials that started their CLI without a known cost (neither reported nor estimated from a
     * price); one whose CLI is not installed cost nothing. 0 when a repo is chosen.
     */
    unknownTrials: number;
    /**
     * Local days ("YYYY-MM-DD") that had any execution, scout or trial, oldest first. `trialsUsd`
     * is 0 when a repo is chosen.
     */
    byDay: { day: string; runsUsd: number; scoutsUsd: number; trialsUsd: number }[];
    /** Repos with any execution or scout, by name; trials are no repo's and left out. */
    byRepo: { repoId: string; repo: string; runsUsd: number; scoutsUsd: number }[];
  };
  /** Per agent and model, most expensive first. */
  agents: StatsAgent[];
  /** Tokens of the executions in Runs. */
  tokens: { input: number; output: number; cached: number };
  time: {
    /** Start to end of the finished executions in Runs. */
    attemptsMs: number;
    scoutsMs: number;
    /** Approvals decided by a human: requested → decided. */
    approvals: { count: number; waitMs: number };
  };
  quality: {
    /** Runs created in the range; the per-Run averages divide by it. */
    runs: number;
    /** Rounds of agent stages (StageRuns of stages of kind agent, e.g. Coding). */
    agentRounds: number;
    /** Rounds sent back by the review (StageRun failReason review). */
    reviewFails: number;
    /** Rounds whose check commands failed (failReason check). */
    checkFails: number;
    /** Approvals rejected (failReason rejected). */
    rejections: number;
    /** Executions whose result was sent back to the agent for rework. */
    reworks: number;
  };
  /** By reason, most frequent first. */
  blocks: StatsBlocks[];
}
