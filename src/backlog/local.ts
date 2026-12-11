// The local backlog: where the requirements of a repo without GitHub come from (backlog.repos).
// The scout's proposals are kept in the Master (the proposals table) instead of as issues; those
// within the repo's auto_accept become Runs right away, the others wait for a human, who accepts
// them on the dashboard or rejects them with a reason the next scouts are shown. A human writes
// requirements of their own into it too (POST /api/proposals), started at once or kept pending
// until they accept them, and edits a pending proposal before deciding it (PATCH
// /api/proposals/:id). A proposal of its own whose Run failed is redone, told why, until
// max_run_attempts is used up, as an issue is.
// An iteration a scout plans is kept the same way: its record (source local) and one proposal per
// step, accepted or rejected as a whole, its steps started in the order of their dependencies,
// redone the same way when their Runs fail, and the iteration summed up once every step is done
// (the rules shared with GitHub are in iterations.ts and flow.ts). Nothing here calls GitHub.
// A repo with `push` keeps its target branch in step with a plain git remote of its clone
// instead, through this machine's git and its credentials (target-sync.ts): pulled at the start of
// each round, pushed at its end. When the two diverge, what is done is what the GitHub side does
// (remote-merge.ts): the Master merges the remote's commits in by itself, else hands the merge to
// a Run of no proposal.

import type { BacklogRemoteSync, BacklogStatus } from '../api/types.js';
import {
  attemptsAllowed,
  authorDecides,
  childReady,
  effectiveDependencies,
  holdsScout,
  ITERATION_OPEN_STATUSES,
  isAutoAcceptable,
  issueRunOverrides,
  iterationKind,
  iterationStatusOf,
  type ProposalKind,
  proposalAwaitingRedo,
  proposalEditable,
  proposalRedoAllowed,
  proposalRedoDueAt,
  proposalRestartable,
  REPO_SOURCE_DEFAULTS,
  requirementSource,
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_DUE_EVENTS,
  TARGET_REPAIR_FILED_EVENT,
  type TargetRepairClosedEventData,
  type TargetRepairFiledEventData,
  targetBrokenStart,
  targetCiDetails,
  targetFixedOf,
  targetRepairDue,
  targetRepairObsolete,
  targetRepairProposalOpen,
} from '../config/flow.js';
import {
  backlogConfigKey,
  findTemplate,
  type HomePaths,
  type LoadedConfig,
} from '../config/load.js';
import { repoSecretValues } from '../config/repo-env.js';
import type { BacklogRepoConfig } from '../config/schema.js';
import { type Engine, InvalidInputError, InvalidStateError } from '../engine/engine.js';
import { goalWithEarlierAttempts } from '../engine/prompts.js';
import { failedAttempt, LABELS } from '../github/issues.js';
import { secretMasker } from '../github/redact.js';
import {
  type IterationUpdate,
  localProposalDigest,
  type PlannedIteration,
  type ProposalRun,
  plannedChildren,
  proposalGoal,
} from '../github/scout.js';
import { t } from '../i18n.js';
import { enRemote, zhRemote } from '../notify/notice.js';
import { ConflictError, NotFoundError, type Store } from '../store/store.js';
import {
  type EventRow,
  FINISHED_RUN_STATUSES,
  type Iteration,
  type IterationChild,
  type IterationChildStatus,
  type IterationStatus,
  PROPOSAL_EDIT_FIELDS,
  type Proposal,
  type ProposalEditField,
  type Repo,
  type Run,
  type Scout,
  type ScoutProposal,
} from '../store/types.js';
import { errorMessage, nowIso } from '../util.js';
import { RemoteMerges } from '../workspace/remote-merge.js';
import { gitTransport, repoMerging, TargetSync } from '../workspace/target-sync.js';
import { mayAutoAccept, overBudget } from './guard.js';
import {
  type ChildOutcome,
  closeoutSuggestions,
  followChildren,
  iterationSummary,
  recordAccepted,
  recordAdjustment,
  recordCancelled,
  recordDone,
} from './iterations.js';
import {
  type FiledIteration,
  type FiledProposals,
  notRegistered,
  type ProposalSource,
  type Scouting,
  type ScoutWait,
} from './scouting.js';
import { targetRepairRequirement } from './target-repair.js';

export interface LocalBacklogDeps {
  store: Store;
  engine: Engine;
  paths: HomePaths;
  config: () => LoadedConfig;
  /** The scouts of every repo, which this source's scouts run in. */
  scouting: Scouting;
  /**
   * Whether the node the Master runs on is gone: the checks of a merge of the commits of a repo's
   * git remote then wait, as they would fail for the environment, not for the code.
   */
  nodeMissing?: () => boolean;
  /**
   * Read the templates the repos keep in .ares1/workflows/ again where their target branch
   * moved (`RepoWorkflows.refresh`); never rejects. Each poll does it before it creates Runs.
   */
  refreshTemplates?: () => Promise<void>;
}

/** A requirement a human writes into a repo's local backlog (`LocalBacklog.write`). */
export interface HumanRequirement {
  /** One line; whitespace is folded. */
  title: string;
  what: string;
  why?: string;
  evidence?: string[];
  acceptance?: string[];
  /** feature unless said. */
  category?: ScoutProposal['category'];
  /** M unless said. */
  size?: ScoutProposal['size'];
  /** mid unless said. */
  risk?: ScoutProposal['risk'];
  /**
   * Accept it at once, a Run created from it (the default); false keeps it pending until the
   * human accepts it.
   */
  start?: boolean;
}

/**
 * What a human changes of a pending proposal of its own (`LocalBacklog.edit`): the fields of a
 * requirement they write, each left out to keep it as it is.
 */
export type RequirementEdit = Partial<Omit<HumanRequirement, 'start'>>;

/** The error of a repo not in backlog.repos of config.yaml. */
const notInBacklog = (name: string) =>
  new NotFoundError(
    t({
      zh: `config.yaml 的 backlog.repos 里没有 ${name}`,
      en: `${name} is not in backlog.repos of config.yaml`,
    }),
  );

/** The items of a list a human wrote, each trimmed, the empty ones left out. */
const items = (list: readonly string[] | undefined): string[] =>
  (list ?? []).map((s) => s.trim()).filter((s) => s !== '');

/** A title a human wrote: one line, its whitespace folded. */
const oneLine = (title: string): string => title.replace(/\s+/g, ' ').trim();

/** Whether a field of a proposal holds the same before and after an edit. */
function sameValue(a: string | readonly string[], b: string | readonly string[]): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/**
 * Why a proposal cannot be edited (`proposalEditable` says it cannot): it is decided already, or
 * a step of an iteration.
 */
function notEditable(p: Proposal): string {
  if (p.iterationId !== null) {
    return t({
      zh: `提案 ${p.id} 是迭代 ${p.iterationId} 的子项，要按迭代整体决定，不能单独修改`,
      en: `Proposal ${p.id} is a step of iteration ${p.iterationId}, which is decided as a whole; its steps cannot be edited on their own`,
    });
  }
  return t({
    zh: `${decidedAlready(p)}；只有待处理的提案能修改`,
    en: `${decidedAlready(p)}; only a pending proposal can be edited`,
  });
}

/**
 * What a human who wrote a requirement to start at once is told when its Run could not be
 * created: the requirement is kept, pending, under its id. An error the API answers with a
 * conflict (it says why the Run could not be created, and the proposal can be accepted later)
 * becomes one again; any other keeps answering as an internal error.
 */
function notStarted(p: Proposal, err: unknown): Error {
  const message = t({
    zh: `需求已经写成提案 ${p.id}，留在待处理；但没能建 Run：${errorMessage(err)}`,
    en: `The requirement was written as proposal ${p.id} and left pending, but its Run could not be created: ${errorMessage(err)}`,
  });
  const known =
    err instanceof NotFoundError ||
    err instanceof InvalidStateError ||
    err instanceof InvalidInputError ||
    err instanceof ConflictError;
  return known ? new InvalidStateError(message) : new Error(message);
}

/**
 * A requirement written or edited with a blank title or what to do: the request is wrong, so the
 * API answers 400 (InvalidInputError), not 409, whoever calls it.
 */
function incomplete(): InvalidInputError {
  return new InvalidInputError(
    t({
      zh: '需求的标题和要做什么都不能为空',
      en: 'A requirement needs a title and what to do',
    }),
  );
}

/** Why a proposal cannot be decided again. */
function decidedAlready(p: Proposal): string {
  if (p.status === 'rejected') {
    return t({ zh: `提案 ${p.id} 已经被拒绝了`, en: `Proposal ${p.id} was rejected already` });
  }
  if (p.status === 'failed') {
    return t({
      zh: `提案 ${p.id} 已经采纳过，Run 失败 ${p.attempt} 次后不再重做了`,
      en: `Proposal ${p.id} was accepted already, and given up after its Runs failed ${p.attempt === 1 ? 'once' : `${p.attempt} times`}`,
    });
  }
  if (p.status === 'obsolete') return noLongerNeeded(p);
  return t({ zh: `提案 ${p.id} 已经采纳过了`, en: `Proposal ${p.id} was accepted already` });
}

/** A proposal to fix the target branch closed as no longer needed (obsolete). */
function noLongerNeeded(p: Proposal): string {
  return t({
    zh: `提案 ${p.id} 要修的目标分支已经被别的方式修好，这条提案不再需要了`,
    en: `The target branch proposal ${p.id} was to fix was fixed another way, so it is no longer needed`,
  });
}

/** Why a proposal cannot be started over: `proposalRestartable` says it cannot. */
function notRestartable(p: Proposal, iteration: Iteration | null): string {
  if (p.status === 'pending') {
    return t({
      zh: `提案 ${p.id} 还没有采纳，不用重新开始`,
      en: `Proposal ${p.id} is not accepted yet, so there is nothing to start over`,
    });
  }
  if (p.status === 'rejected') {
    return t({
      zh: `提案 ${p.id} 已经被拒绝了，不能重新开始`,
      en: `Proposal ${p.id} was rejected, so it cannot be started over`,
    });
  }
  if (p.status === 'accepted') {
    return t({
      zh: `提案 ${p.id} 没有失败：只有 Run 用完尝试次数、标为已失败的提案能重新开始`,
      en: `Proposal ${p.id} has not failed: only a proposal whose Runs used up their attempts can be started over`,
    });
  }
  if (p.status === 'obsolete') return noLongerNeeded(p);
  // Failed, but a step its iteration no longer wants.
  if (!iteration || (iteration.status !== 'active' && iteration.status !== 'blocked')) {
    return t({
      zh: `提案 ${p.id} 所在的迭代 ${p.iterationId} 已经结束了，不能再重新开始它`,
      en: `Iteration ${p.iterationId}, which proposal ${p.id} is a step of, is over, so the step cannot be started over`,
    });
  }
  const child = iteration.children.find((c) => c.proposalId === p.id);
  if (child?.replacedBy !== undefined) {
    return t({
      zh: `提案 ${p.id} 这一步已经由第 ${child.replacedBy} 步换个做法接替，不能再重新开始`,
      en: `Proposal ${p.id} was taken over by step ${child.replacedBy} with another approach, so it cannot be started over`,
    });
  }
  return t({
    zh: `提案 ${p.id} 这一步已经不做了，不能再重新开始`,
    en: `Proposal ${p.id} is a step that was dropped, so it cannot be started over`,
  });
}

/** Why an iteration that is no longer pending cannot be accepted or rejected. */
function iterationDecidedAlready(it: Pick<Iteration, 'id' | 'status'>): string {
  if (it.status === 'done') {
    return t({ zh: `迭代 ${it.id} 已经完成了`, en: `Iteration ${it.id} is done already` });
  }
  if (it.status === 'cancelled') {
    return t({ zh: `迭代 ${it.id} 已经不做了`, en: `Iteration ${it.id} was turned down already` });
  }
  return t({ zh: `迭代 ${it.id} 已经采纳过了`, en: `Iteration ${it.id} was accepted already` });
}

/** Statuses of a child that is over: its dependencies are not rewritten any more. */
const CHILD_OVER: readonly IterationChildStatus[] = ['done', 'failed', 'dropped'];

/**
 * What the local backlog keeps of a repo whose target branch it keeps in step with a git remote
 * (`push`), besides what `TargetSync` and `RemoteMerges` keep, and shows on the dashboard
 * (`remoteSync`). In memory only: after a restart the first round fetches and pushes again, and
 * tells a divergence or a failure again.
 */
interface RemoteState {
  /**
   * The repo as it was when its remote was first reached: `TargetSync` keys by its id and path,
   * `RemoteMerges` by its id.
   */
  repo: Repo;
  /** The name of the git remote (`remote`). Another one starts over. */
  remote: string;
  /**
   * The last fetch or push failed, and why: a failure now goes on the streak (`repeated`).
   * Cleared by a round that reached the remote with no failure.
   */
  error?: { op: 'pull' | 'push'; message: string; at: string };
  /**
   * The round's fetch moved the target branch: fast-forwarded to the remote's commit
   * (`github.pulled`) or to the Master's merge of it (`github.merged_remote`).
   */
  pulled: boolean;
  /** The last fetch that reached the remote, and the commit of the target branch there. */
  lastPull?: { at: string; commit: string | null };
  /** The last push (`github.pushed`), and the commit pushed. */
  lastPush?: { at: string; commit: string };
}

/** The repos (by id) whose git remote a round reached, and those it failed to. */
interface RemoteRound {
  reached: Set<string>;
  failed: Set<string>;
}

/**
 * The local backlog of every repo of backlog.repos:
 * - scout: an AI reads the repo and its Run history and proposes requirements, on demand or by
 *   itself whenever the repo is idle (see Scouting.autoScoutWaiting); its prompt lists the
 *   repo's proposals, the rejected ones with their reasons as counterexamples, and the iteration
 *   under way if any;
 * - accept: a proposal within `auto_accept` is accepted without a human while the work switch is
 *   on, within today's count and budget (`mayAutoAccept`); the others wait for a human, who
 *   accepts or rejects them on the dashboard. An accepted proposal becomes a Run whose goal is the
 *   proposal's text;
 * - write: a human writes a requirement of their own (`write`), accepted at once as on the
 *   dashboard or kept pending for them to accept later; such a draft is never auto-accepted and
 *   does not hold the automatic scout back (`authorDecides`);
 * - edit: a human changes a pending proposal of its own before deciding it (`edit`), a scout's
 *   whose direction is right but details are not, or their own draft; a scout's so edited into
 *   auto_accept is accepted as at a poll;
 * - redo: a proposal whose Run failed, of its own or a step of an iteration that still wants it
 *   (`proposalRedoAllowed`), is redone as a new Run whose goal tells why the earlier attempts
 *   failed, after the wait an issue's redo waits (`proposalRedoDueAt`), up to `max_run_attempts`
 *   Runs and within the day's budget, while the work switch is on; after that the proposal
 *   failed. A Run a human terminated is not redone. Once a Run of the proposal completed, the
 *   worktrees and branches its failed attempts kept are removed; once it failed for good, those
 *   of every attempt but the last (`Engine.removeProposalAttempts`);
 * - restart: a human may start a failed proposal over on the dashboard, a step of an iteration
 *   that still wants it included: its attempts count from 1 again, the new Run told why the
 *   earlier ones failed, and its iteration goes on unless another step still blocks it;
 * - iterations: one a scout planned is accepted as a whole, by its riskiest and largest step
 *   (`iterationKind`) and counting once toward today's limit, or by a human on the dashboard, or
 *   rejected as a whole with a reason. Accepted, each step becomes a Run once every step it
 *   depends on completed; a step whose Run failed keeps running while it is redone, and blocks
 *   the iteration once its attempts are used up, its Run was terminated or dropped, until a scout
 *   replaces that step; a human may cancel it, terminating the Runs of its steps not done, and its
 *   steps are not redone any more. Once every step is done its summary is recorded and it is
 *   done;
 * - remote: a repo with `push` keeps its target branch in step with the git remote `remote` of
 *   its clone (`TargetSync`, through `gitTransport`): each round first fetches it and
 *   fast-forwards the target branch to the remote's new commits (`github.pulled`; refused while
 *   the branch is checked out with uncommitted changes, `github.pull_blocked`), and last pushes
 *   the target branch where it moved (`github.pushed`), creating the branch on a remote without
 *   it. Neither while a Run of the repo merges. When the two have diverged nothing is pushed
 *   until they are merged, as on GitHub (`RemoteMerges`): the Master merges the remote's commits
 *   in by itself and, once the repo's checks pass on the merge, fast-forwards the target branch to
 *   it (`github.merged_remote`), pushed in the same round; when the merge conflicts or a check
 *   fails, the merge is handed to a Run (`github.diverged`, `github.diverged_run`) with the
 *   repo's template and `auto_merge`, of no proposal, so that it counts toward no proposal's
 *   attempts, pushed in the round after it merged; or left to a human when no Run can take it. The
 *   same pair of commits is not tried again. A fetch or a push that fails is recorded
 *   (`github.error`, `repeated` from the second failure in a row of the repo) and tried again next
 *   round; a round whose fetch failed does not push. The events carry `platform: 'git'` and the remote's name (`remoteName`). The dashboard
 *   shows the last pull and push, a divergence not merged yet and the latest failure (`status`,
 *   its `remoteSync`);
 * - target repair: once the repo's target branch is found broken by itself, the Master files one
 *   proposal to fix it (`fileTargetRepair`, author master, told by its `targetRepair`), accepted
 *   at once under the repo's auto-accept whatever its limits on risk, size and today's count;
 *   its Runs fix the target branch (`Run.fixesTarget`): they do not wait for the fix, and go
 *   before the repo's other Runs. Once the branch is found fixed another way, one not done is
 *   marked as no longer needed (obsolete) and its Run cancelled (`closeTargetRepairs`).
 * Polls on its own timer (`backlog.poll_minutes`), whether or not GitHub is configured. Accepting
 * without a human, starting the next steps of iterations and automatic scouts only happen while
 * the work switch is on; the pulling and pushing happen either way.
 */
export class LocalBacklog {
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  /** Why no automatic scout started at the last poll, per repo name. */
  private readonly scoutWaiting = new Map<string, ScoutWait | null>();
  private lastPollAt: string | null = null;
  private lastError: { message: string; at: string } | null = null;
  private stopping = false;
  /**
   * The pulling and pushing of the target branches of the repos with `push`; what happens when
   * one diverges from its remote's is `merges`'.
   */
  private readonly target: TargetSync;
  /**
   * The repos with `push` whose target branch and the remote's diverged, and their merges: by the
   * Master, by a Run, or by a human (`RemoteMerges`). Nothing is pushed while one lasts.
   */
  private readonly merges: RemoteMerges;
  /** What is kept of the git remote of each repo with `push`, by repo id (`RemoteState`). */
  private readonly remotes = new Map<string, RemoteState>();
  private readonly onEvent = (e: EventRow) => {
    // What waited for the switch goes on at once, not at the next poll.
    if (e.type === 'master.working' && e.data.on === true) void this.poll();
    if (e.type === 'run.status' && e.data.status === 'completed' && e.runId) {
      this.removeSupersededAttempts(e.runId).catch((err) => this.report(err));
    }
  };

  constructor(private readonly deps: LocalBacklogDeps) {
    this.target = new TargetSync({
      event: (type, data, repo) => this.remoteEvent(repo, type, data),
      merging: (repo) => repoMerging(deps.store, repo),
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
      event: (type, data, repo) => this.remoteEvent(repo, type, data),
      // Read when said, in the Master's language then: 「远端仓库 origin」, "the remote origin".
      hostName: (repo) => {
        const remoteName = this.remoteName(repo);
        return t({ zh: zhRemote(remoteName), en: enRemote(remoteName) });
      },
      runSettings: (_repo, name) => {
        const cfg = this.cfg.master.backlog?.repos[name];
        if (!cfg?.push) return null;
        const template = findTemplate(this.cfg, name, cfg.template)?.template;
        if (!template?.stages.some((s) => s.kind === 'agent')) return null;
        return { templateId: cfg.template, template, autoMerge: cfg.auto_merge };
      },
    });
  }

  private get cfg() {
    return this.deps.config();
  }

  /** How often the Master looks at the local backlog (`backlog.poll_minutes`). */
  private get pollMinutes(): number {
    return this.cfg.master.backlog?.poll_minutes ?? 5;
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * The scouts' own records and leftovers are taken care of by `Scouting.start`, and the temporary
   * worktrees of merges of a remote's commits a previous Master left by `removeLeftoverMergeDirs`
   * (for every registered repo), both of which the Master runs before this.
   * `poll`: poll on a timer (tests call `poll()` themselves). The timer runs without a `backlog`
   * section too, so that one added to config.yaml later takes effect.
   */
  start(opts: { poll: boolean } = { poll: true }): void {
    this.deps.store.bus.on('event', this.onEvent);
    if (opts.poll) this.schedulePoll(2_000);
  }

  /**
   * The scouts in progress are stopped by `Scouting.stop`, which the Master runs alongside. The
   * checks of a merge of a remote's commits going on are ended.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.merges.stop();
    this.deps.store.bus.off('event', this.onEvent);
    clearTimeout(this.pollTimer);
    await this.chain;
  }

  private schedulePoll(delayMs: number): void {
    clearTimeout(this.pollTimer);
    if (this.stopping) return;
    this.pollTimer = setTimeout(() => {
      void this.poll().finally(() => this.schedulePoll(this.pollMinutes * 60_000));
    }, delayMs);
  }

  /** Run `fn` after everything queued before it; polls never overlap. */
  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  /** Record what a poll could not do: the latest one, for the dashboard. */
  private report(err: unknown): void {
    this.lastError = { message: errorMessage(err), at: nowIso() };
  }

  // ---- poll ------------------------------------------------------------------

  /**
   * One round. First the repos with `push` pull their remote's new commits into their target
   * branch (`pullRemote`), and the templates are read again where that moved one. Then repo by
   * repo: mark the proposals to fix the target branch no longer needed as such
   * (`closeTargetRepairs`), record the failed Runs of proposals and (while the work switch is on)
   * redo those whose wait is over, follow the iterations (and, while the work switch is on, start
   * the steps whose dependencies are done), then file the proposal to fix the target branch if
   * one is due (`fileTargetRepair`), then accept the pending proposals and iterations auto-accept
   * takes, then start a scout where the repo is idle. Last the repos with `push` push their
   * target branch to their remote (`pushRemote`), the Runs merged this round included. A repo
   * that is misconfigured or not registered on the dashboard is skipped, with the reason kept as
   * why it does not scout; with the work switch off, only the pulling, the proposals no longer
   * needed, the failed Runs, the iterations and the pushing are followed.
   */
  poll(): Promise<void> {
    return this.serial(async () => {
      if (this.stopping) return;
      const backlog = this.cfg.master.backlog;
      if (!backlog) {
        this.forgetRemotes();
        return;
      }
      // The templates of commits a human made on a target branch, and of repos registered since.
      await this.deps.refreshTemplates?.();
      const working = this.deps.store.working;
      let failed = false;
      const round: RemoteRound = { reached: new Set(), failed: new Set() };
      // First, so that the Runs created this round start from the remote's latest commits.
      let pulled = false;
      for (const setup of this.pushingRepos()) {
        if (this.stopping) return;
        const result = await this.pullRemote(setup.repo, setup.cfg, round);
        if (result === 'failed') failed = true;
        if (result === 'pulled') pulled = true;
      }
      // And of the commits just pulled, for the Runs created this round.
      if (pulled) await this.deps.refreshTemplates?.();
      for (const name of Object.keys(backlog.repos)) {
        if (this.stopping) return;
        let setup: { repo: Repo; cfg: BacklogRepoConfig };
        try {
          setup = this.repoSetup(name);
        } catch (err) {
          this.scoutWaiting.set(name, { reason: errorMessage(err) });
          continue;
        }
        try {
          // With the work switch off too, as it starts nothing. Before the redos, so that a
          // proposal to fix the target branch no longer needed is not redone; before
          // fileTargetRepair, so that the proposal of a time broken that is over is closed before
          // the next one's is filed.
          await this.closeTargetRepairs(setup.repo);
        } catch (err) {
          failed = true;
          this.report(err);
        }
        try {
          // Before following the iterations: a step whose Run failed with attempts left is seen
          // as waiting for its redo, never as failed. Before auto-accepting: a requirement already
          // taken on goes first within the budget.
          await this.redoFailedProposals(setup.repo, setup.cfg, working);
        } catch (err) {
          failed = true;
          this.report(err);
        }
        try {
          // A step whose Run just completed lets the next one start before the scout looks at
          // whether the repo is idle.
          await this.followIterations(setup.repo, setup.cfg, working);
        } catch (err) {
          failed = true;
          this.report(err);
        }
        if (!working) {
          this.scoutWaiting.set(name, {
            reason: t({ zh: '工作开关已关闭', en: 'The work switch is off' }),
          });
          continue;
        }
        try {
          // Before accepting: under auto-accept it gets its Run this round, before the scouts'
          // proposals.
          this.fileTargetRepair(setup.repo, setup.cfg);
        } catch (err) {
          failed = true;
          this.report(err);
        }
        try {
          this.acceptWithinLimits(setup.repo, setup.cfg);
          await this.maybeAutoScout(setup.repo, setup.cfg);
        } catch (err) {
          failed = true;
          this.report(err);
        }
      }
      // Last, so that the target branch as the round leaves it reaches the remote, with what the
      // Runs merged since the last round.
      for (const setup of this.pushingRepos()) {
        if (this.stopping) return;
        // Its fetch failed this round: the push would most likely fail the same way, one more
        // error in the events and nothing gained. The next round tries both again.
        if (round.failed.has(setup.repo.id)) continue;
        if (!(await this.pushRemote(setup.repo, setup.cfg, round))) failed = true;
      }
      // A failure in a row no more once a round reached the remote with no failure.
      for (const [id, state] of this.remotes) {
        if (round.reached.has(id) && !round.failed.has(id)) state.error = undefined;
      }
      this.forgetRemotes();
      // Repos taken out of backlog.repos.
      for (const name of [...this.scoutWaiting.keys()]) {
        if (!Object.hasOwn(backlog.repos, name)) this.scoutWaiting.delete(name);
      }
      this.lastPollAt = nowIso();
      if (!failed) this.lastError = null;
    });
  }

  // ---- the git remote of repos with push ---------------------------------------

  /**
   * The repos of backlog.repos with `push` that the Master can work on (`repoSetup`), with their
   * settings; the others are left to the round's steps, which keep why.
   */
  private pushingRepos(): { repo: Repo; cfg: BacklogRepoConfig }[] {
    const pushing: { repo: Repo; cfg: BacklogRepoConfig }[] = [];
    for (const name of Object.keys(this.cfg.master.backlog?.repos ?? {})) {
      try {
        const setup = this.repoSetup(name);
        if (setup.cfg.push) pushing.push(setup);
      } catch {
        // Misconfigured (a remote missing among the reasons) or not registered.
      }
    }
    return pushing;
  }

  /**
   * What is kept of the repo's git remote (`RemoteState`), started over when the repo is not as
   * it was (registered again elsewhere, or with another target branch) or `remote` names another
   * remote: what `TargetSync` remembers of it, the commit pushed above all, and what
   * `RemoteMerges` saw diverge would be another remote's or branch's.
   */
  private remoteState(repo: Repo, cfg: BacklogRepoConfig): RemoteState {
    const current = this.keptRemote(repo, cfg);
    if (current) return current;
    const kept = this.remotes.get(repo.id);
    if (kept) {
      this.target.forget(kept.repo);
      this.merges.forget(kept.repo.id);
    }
    const state: RemoteState = { repo, remote: cfg.remote, pulled: false };
    this.remotes.set(repo.id, state);
    return state;
  }

  /**
   * What is kept of the repo's git remote, as long as it is still that of the repo as it is and of
   * the remote `remote` names (see `remoteState`); undefined otherwise.
   */
  private keptRemote(
    repo: Pick<Repo, 'id' | 'path' | 'targetBranch'>,
    cfg: BacklogRepoConfig,
  ): RemoteState | undefined {
    const kept = this.remotes.get(repo.id);
    if (
      kept?.remote === cfg.remote &&
      kept.repo.path === repo.path &&
      kept.repo.targetBranch === repo.targetBranch
    ) {
      return kept;
    }
    return undefined;
  }

  /**
   * Forget the git remotes of the repos that no longer push: taken out of backlog.repos (all of
   * them, without a `backlog` section), set to push: false, or no longer registered on the
   * dashboard under the same id. One that pushes again starts over.
   */
  private forgetRemotes(): void {
    const repos = this.cfg.master.backlog?.repos ?? {};
    for (const [id, state] of this.remotes) {
      const name = state.repo.name;
      if (Object.hasOwn(repos, name) && repos[name]?.push === true) {
        if (this.deps.store.findRepo(name)?.id === id) continue;
      }
      this.target.forget(state.repo);
      this.merges.forget(id);
      this.remotes.delete(id);
    }
  }

  /**
   * Bring the commits others pushed to the repo's target branch on its git remote into the local
   * one (`TargetSync.sync`), so that the Runs created this round build on them and the push at the
   * end of the round fast-forwards. Not while a Run of the repo merges (`repoMerging`). When the
   * two have diverged, what is done is what the GitHub side does (`RemoteMerges.diverged`): the
   * Master merges the remote's commits in, and once the repo's checks pass on the merge the target
   * branch is fast-forwarded to it here, for the push at the end of the round to take it to the
   * remote; else the merge goes to a Run, or to a human, and nothing is pushed until it is merged.
   * A failure is recorded (`remoteFailed`). Returns whether the target branch was moved (to the
   * remote's commit or to the merge of it), the remote reached without it, or the fetch failed.
   */
  private async pullRemote(
    repo: Repo,
    cfg: BacklogRepoConfig,
    round: RemoteRound,
  ): Promise<'pulled' | 'reached' | 'skipped' | 'failed'> {
    const state = this.remoteState(repo, cfg);
    state.pulled = false;
    try {
      const fetched = await this.target.sync(repo, gitTransport(repo, cfg.remote));
      // Nothing was fetched: a Run of the repo merges.
      if (fetched === undefined) return 'skipped';
      round.reached.add(repo.id);
      state.lastPull = { at: nowIso(), commit: fetched };
      return state.pulled ? 'pulled' : 'reached';
    } catch (err) {
      this.remoteFailed(repo, state, round, 'pull', err);
      return 'failed';
    }
  }

  /**
   * Push the repo's target branch to its git remote when it moved since the last push
   * (`TargetSync.push`): the Runs merged since and the Master's merge of the remote's commits
   * included. Not while the two have diverged, not merged yet (`RemoteMerges.has`), as on the
   * GitHub side: once a Run or a human merged them, the next round finds the target branch ahead
   * and pushes. A failure is recorded (`remoteFailed`), and the push tried again next round.
   * Returns false when it failed.
   */
  private async pushRemote(
    repo: Repo,
    cfg: BacklogRepoConfig,
    round: RemoteRound,
  ): Promise<boolean> {
    const state = this.remoteState(repo, cfg);
    // The remote would refuse it as not a fast-forward, every round.
    if (this.merges.has(repo.id)) return true;
    try {
      if (await this.target.push(repo, gitTransport(repo, cfg.remote))) round.reached.add(repo.id);
      return true;
    } catch (err) {
      this.remoteFailed(repo, state, round, 'push', err);
      return false;
    }
  }

  /** The name of the repo's git remote, as this round reaches it. */
  private remoteName(repo: Repo): string {
    return this.remotes.get(repo.id)?.remote ?? REPO_SOURCE_DEFAULTS.remote;
  }

  /**
   * Record an event about the repo's git remote (`github.*`), with `platform: 'git'` and the
   * remote's name in its data, so that the dashboard and the notifications name the remote. A
   * fast-forward of the target branch, to the remote's commit (`github.pulled`) or to the
   * Master's merge of it (`github.merged_remote`), is kept for the round too
   * (`RemoteState.pulled`): the templates are read again before the round creates Runs. A push
   * (`github.pushed`) is kept for the dashboard (`RemoteState.lastPush`).
   */
  private remoteEvent(repo: Repo, type: string, data: Record<string, unknown>): void {
    const state = this.remotes.get(repo.id);
    if (state && (type === 'github.pulled' || type === 'github.merged_remote')) {
      state.pulled = true;
    }
    if (state && type === 'github.pushed' && typeof data.head === 'string') {
      state.lastPush = { at: nowIso(), commit: data.head };
    }
    const remoteName = this.remoteName(repo);
    this.deps.store.event(null, type, { ...data, platform: 'git', remoteName });
  }

  /**
   * Record that fetching from (`op: 'pull'`) or pushing to the repo's git remote failed
   * (`github.error`), and keep it as the repo's error (`RemoteState.error`) and the latest error of
   * the round for the dashboard. `repeated` from the second failure in a row of the repo, which
   * notifies no more; the streak ends with a round that reached the remote with no failure.
   */
  private remoteFailed(
    repo: Repo,
    state: RemoteState,
    round: RemoteRound,
    op: 'pull' | 'push',
    err: unknown,
  ): void {
    round.failed.add(repo.id);
    const message = errorMessage(err);
    this.remoteEvent(repo, 'github.error', {
      repo: repo.name,
      message,
      ...(state.error ? { repeated: true } : {}),
    });
    state.error = { op, message, at: nowIso() };
    this.report(err);
  }

  /** A repo of backlog.repos and its settings; throws why the Master cannot work on it. */
  private repoSetup(name: string): { repo: Repo; cfg: BacklogRepoConfig } {
    const cfg = this.cfg.master.backlog?.repos[name];
    if (!cfg) throw notInBacklog(name);
    const problems = this.cfg.errors[backlogConfigKey(name)];
    if (problems) {
      throw new InvalidStateError(
        t({
          zh: `backlog.repos.${name} 配置有误：${problems.join('；')}`,
          en: `backlog.repos.${name} is misconfigured: ${problems.join('; ')}`,
        }),
      );
    }
    const repo = this.deps.store.findRepo(name);
    if (!repo) throw new NotFoundError(notRegistered(name));
    return { repo, cfg };
  }

  /**
   * Accept, oldest first, the pending proposals and iterations auto-accept takes, as far as
   * today's count and spend allow: those left when the work switch was off or the day's count was
   * used up, and those the settings take since they were loosened. Uses the risk and size the
   * scout gave them; an iteration goes by its riskiest and largest step (`iterationKind`), and is
   * accepted as a whole, counting once. The steps of an iteration are not proposals of their own,
   * and a human's draft is theirs to start (`authorDecides`). The proposals to fix the target
   * branch go first, by their own rule (`acceptTargetRepairs`).
   */
  private acceptWithinLimits(repo: Repo, cfg: BacklogRepoConfig): void {
    if (cfg.auto_accept.max_risk === 'none') return;
    this.acceptTargetRepairs(repo, cfg);
    const store = this.deps.store;
    const waiting: { at: string; kind: ProposalKind; accept: () => void }[] = [
      // Newest first as listed.
      ...store
        .listProposals({ repoId: repo.id, status: 'pending' })
        .filter((p) => p.iterationId === null && p.targetRepair === null && !authorDecides(p))
        .reverse()
        .map((p) => ({
          at: p.createdAt,
          kind: p,
          accept: () => {
            this.acceptProposal(p, repo, cfg, true);
          },
        })),
      ...this.localIterations(repo, 'pending')
        .reverse()
        .map((it) => ({
          at: it.createdAt,
          kind: iterationKind(it.children),
          accept: () => {
            this.acceptWhole(it.id, repo, cfg, true);
          },
        })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    for (const w of waiting) {
      if (!isAutoAcceptable(w.kind, cfg.auto_accept)) continue;
      if (!mayAutoAccept(store, repo, cfg)) return;
      w.accept();
    }
  }

  // ---- the target branch broken by itself ------------------------------------

  /**
   * File the proposal to fix the target branch of the repo named `name` if one is due, and accept
   * it if auto-accept takes it, now rather than at the next poll: the Master calls it when
   * `repo.target_broken` is recorded. The proposal of an earlier time broken no longer needed is
   * closed first (`closeTargetRepairs`), as in a poll. Nothing while the work switch is off
   * (turning it on polls, which files it), nor for a repo not in backlog.repos or that the Master
   * cannot work on (the poll keeps why). A failure is reported, and the next poll tries again.
   */
  fileTargetRepairNow(name: string): Promise<void> {
    return this.serial(async () => {
      if (this.stopping || !this.deps.store.working) return;
      let setup: { repo: Repo; cfg: BacklogRepoConfig };
      try {
        setup = this.repoSetup(name);
      } catch {
        return;
      }
      try {
        await this.closeTargetRepairs(setup.repo);
        this.fileTargetRepair(setup.repo, setup.cfg);
        this.acceptTargetRepairs(setup.repo, setup.cfg);
      } catch (err) {
        this.report(err);
      }
    });
  }

  /**
   * Close the proposals of the repo named `name` to fix its target branch that are no longer
   * needed now rather than at the next poll: the Master calls it when `repo.target_fixed` is
   * recorded. Nothing for a repo not in backlog.repos or that the Master cannot work on; a
   * failure is reported, and the next poll tries again.
   */
  closeTargetRepairsNow(name: string): Promise<void> {
    return this.serial(async () => {
      if (this.stopping) return;
      let repo: Repo;
      try {
        repo = this.repoSetup(name).repo;
      } catch {
        return;
      }
      try {
        await this.closeTargetRepairs(repo);
      } catch (err) {
        this.report(err);
      }
    });
  }

  /**
   * Mark the repo's proposals to fix its target branch that are no longer needed
   * (`targetRepairObsolete`) as such (obsolete): the time broken each was filed for is over, the
   * branch found fixed on some commit, and not by the proposal's Run: pending, never accepted; or
   * accepted, its latest Run unfinished, failed (its redo not due yet) or cancelled, neither past
   * its merge stage nor merging, with no commits of its own in the fix. One whose Run completed
   * stays accepted, and one whose Runs failed for good stays failed. An unfinished Run is
   * cancelled first (`Engine.cancelTargetRepair`, which records run.target_repair_cancelled with
   * it); then, in one transaction, the proposal is marked obsolete, decided now, and
   * repo.target_repair_closed is recorded, with the Run cancelled for it, if any. Obsolete, it is
   * neither redone (only an accepted one is) nor taken for a failure, and the scout sees it as no
   * longer needed. With the work switch off too: it starts nothing.
   */
  private async closeTargetRepairs(repo: Repo): Promise<void> {
    const store = this.deps.store;
    const repairs = store
      .listProposals({ repoId: repo.id, status: ['pending', 'accepted'] })
      .filter((p) => p.targetRepair !== null);
    if (repairs.length === 0) return;
    const events = TARGET_HEALTH_EVENTS.flatMap((type) => store.listEventsOfType(type, ''));
    for (const found of repairs) {
      if (this.stopping) return;
      const brokenAt = found.targetRepair?.brokenAt;
      if (brokenAt === undefined) continue;
      const fixed = targetFixedOf(events, repo.name, brokenAt);
      if (!fixed) continue;
      const run = this.latestRun(found);
      const state = run ? await this.deps.engine.targetRepairRunState(run, fixed.commit) : null;
      if (!targetRepairObsolete(brokenAt, this.brokenSince(repo), state)) continue;
      if (run && !FINISHED_RUN_STATUSES.includes(run.status)) {
        await this.deps.engine.cancelTargetRepair(run.id, fixed);
      }
      store.tx(() => {
        // Read again: a human may have decided it, or its Run moved on, while git answered.
        const p = store.getProposal(found.id);
        if (p.status !== found.status || p.runId !== found.runId) return;
        const latest = this.latestRun(p);
        if (latest && !FINISHED_RUN_STATUSES.includes(latest.status)) return;
        if (latest?.status === 'completed' || latest?.status === 'dropped') return;
        const cancelled =
          latest?.status === 'cancelled' &&
          store.listEvents(latest.id).some((e) => e.type === TARGET_REPAIR_CANCELLED_EVENT);
        store.updateProposal(p.id, { status: 'obsolete', decidedAt: nowIso() });
        const data: TargetRepairClosedEventData = {
          repo: repo.name,
          brokenAt,
          commit: fixed.commit,
          proposalId: p.id,
          ...(cancelled && latest ? { runId: latest.id } : {}),
        };
        store.event(null, TARGET_REPAIR_CLOSED_EVENT, { ...data });
      });
    }
  }

  /** Since when the repo's target branch has been broken now (`targetBrokenStart`); null if ok. */
  private brokenSince(repo: Repo): string | null {
    const store = this.deps.store;
    return targetBrokenStart(
      TARGET_HEALTH_EVENTS.flatMap((type) => store.listEventsOfType(type, '')),
      repo.name,
    );
  }

  /**
   * File the proposal to fix the repo's target branch, broken by itself, when one is due
   * (`targetRepairDue`): one per time broken, and none while the repo has one still open
   * (`targetRepairProposalOpen`). Its title and texts are `targetRepairRequirement`'s, with the
   * values of the repo's variables and what its secret files hold masked; it is of author master
   * and no scout, so that auto-accept may take it (`authorDecides` keeps only a human's drafts
   * back), and its `targetRepair` records the time broken, commit, phase and command it is for. In
   * one transaction with `proposal.created` (`targetRepair: true`) and repo.target_repair_filed
   * (source backlog, the proposal's id, and whether auto-accept takes it: the repo's max_risk is
   * not none and the day's budget not spent). It is left pending: `acceptTargetRepairs` accepts it
   * right after, under that rule, or a human on the dashboard. Whether one was filed for this time
   * broken is read from the store, so a Master restart files none twice.
   */
  private fileTargetRepair(repo: Repo, cfg: BacklogRepoConfig): void {
    const store = this.deps.store;
    const open = store
      .listProposals({ repoId: repo.id, status: ['pending', 'accepted'] })
      .some((p) => p.targetRepair !== null && targetRepairProposalOpen(p, this.latestRun(p)));
    const events = TARGET_REPAIR_DUE_EVENTS.flatMap((type) => store.listEventsOfType(type, ''));
    const basis = targetRepairDue(events, repo.name, open);
    if (!basis) return;
    const auto = cfg.auto_accept.max_risk !== 'none' && !overBudget(store, repo, cfg);
    const mask = secretMasker(repoSecretValues(this.deps.paths, repo.id));
    const text = targetRepairRequirement(
      basis,
      { repo: repo.name, targetBranch: repo.targetBranch },
      mask,
    );
    const { brokenAt, commit, phase, command } = basis;
    store.tx(() => {
      const p = store.createProposal({
        repoId: repo.id,
        scoutId: null,
        author: 'master',
        title: mask(text.title),
        category: text.category,
        size: text.size,
        risk: text.risk,
        why: mask(text.why),
        evidence: text.evidence.map(mask),
        what: mask(text.what),
        acceptance: text.acceptance.map(mask),
        targetRepair: { brokenAt, commit, phase, command },
      });
      store.event(null, 'proposal.created', {
        repo: repo.name,
        proposalId: p.id,
        author: p.author,
        targetRepair: true,
      });
      const filed: TargetRepairFiledEventData = {
        repo: repo.name,
        brokenAt,
        commit,
        phase,
        command,
        source: 'backlog',
        proposalId: p.id,
        auto,
        ...targetCiDetails(basis),
      };
      store.event(null, TARGET_REPAIR_FILED_EVENT, { ...filed });
    });
  }

  /**
   * Accept, oldest first, the repo's proposals to fix its target branch still pending
   * (`targetRepair` set), while its auto-accept is on (max_risk not none) and the day's budget is
   * not spent: whatever the limits on risk, size and today's count, which they do not count
   * toward (their `proposal.auto_accepted` has `targetRepair: true`, which `autoAcceptedToday`
   * skips), so that the repo does not stand still waiting for a human. Those filed while it was
   * off, or with the budget spent, are accepted once the settings or the next day allow.
   */
  private acceptTargetRepairs(repo: Repo, cfg: BacklogRepoConfig): void {
    if (cfg.auto_accept.max_risk === 'none') return;
    const store = this.deps.store;
    const waiting = store
      .listProposals({ repoId: repo.id, status: 'pending' })
      .filter((p) => p.targetRepair !== null && p.iterationId === null)
      // Newest first as listed.
      .reverse();
    for (const p of waiting) {
      if (overBudget(store, repo, cfg)) return;
      this.acceptProposal(p, repo, cfg, true);
    }
  }

  /** The latest Run of a proposal (`runId`); null for none, or once it is gone. */
  private latestRun(p: Pick<Proposal, 'runId'>): Run | null {
    if (!p.runId) return null;
    try {
      return this.deps.store.getRun(p.runId);
    } catch (err) {
      if (err instanceof NotFoundError) return null;
      throw err;
    }
  }

  /**
   * Scout by itself when there is nothing to do (see Scouting.autoScoutWaiting). Records why it
   * waits, for the dashboard.
   */
  private async maybeAutoScout(repo: Repo, cfg: BacklogRepoConfig): Promise<void> {
    const waiting = await this.deps.scouting.autoScoutWaiting(this.source, repo, cfg);
    this.scoutWaiting.set(repo.name, waiting);
    if (waiting === null) await this.deps.scouting.startScout(this.source, repo, cfg, 'auto');
  }

  // ---- requirements a human writes -----------------------------------------------

  /**
   * The repo a human writes a requirement into, with its settings: its requirements must come from
   * the local backlog (`requirementSource`). One of GitHub, GitLab or Gitea is refused
   * (ConflictError), saying where its requirements are written; one of no source is not found.
   * Then as repoSetup:
   * its settings without problems (InvalidStateError), registered on the dashboard (NotFoundError).
   */
  private writable(name: string): { repo: Repo; cfg: BacklogRepoConfig } {
    switch (requirementSource(this.cfg.master, name)) {
      case 'backlog':
        return this.repoSetup(name);
      case 'github':
        throw new ConflictError(
          t({
            zh: `仓库 ${name} 的需求来自 GitHub（config.yaml 的 github.repos）：在它的 GitHub issue 里写需求，加上标签 ${LABELS.ready} 开工`,
            en: `The requirements of ${name} come from GitHub (github.repos of config.yaml): write them as GitHub issues and add the ${LABELS.ready} label to start one`,
          }),
        );
      case 'gitlab':
        throw new ConflictError(
          t({
            zh: `仓库 ${name} 的需求来自 GitLab（config.yaml 的 gitlab.repos）：在它的 GitLab issue 里写需求，加上标签 ${LABELS.ready} 开工`,
            en: `The requirements of ${name} come from GitLab (gitlab.repos of config.yaml): write them as GitLab issues and add the ${LABELS.ready} label to start one`,
          }),
        );
      case 'gitea':
        throw new ConflictError(
          t({
            zh: `仓库 ${name} 的需求来自 Gitea（config.yaml 的 gitea.repos）：在它的 Gitea issue 里写需求，加上标签 ${LABELS.ready} 开工`,
            en: `The requirements of ${name} come from Gitea (gitea.repos of config.yaml): write them as Gitea issues and add the ${LABELS.ready} label to start one`,
          }),
        );
      default:
        throw new NotFoundError(
          t({
            zh: `config.yaml 的 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都没有 ${name}`,
            en: `${name} is in none of github.repos, gitlab.repos, gitea.repos and backlog.repos of config.yaml`,
          }),
        );
    }
  }

  /**
   * Write a human's requirement into the local backlog of repo `name` (see `writable` for the
   * repos that take one; a blank title or what to do is refused, `incomplete`): a proposal of
   * author human and no scout, recorded with a
   * `proposal.created` event in one transaction (`started`: whether the human asked to start it).
   * With `start` (the default) it is then accepted as a human accepts one on the dashboard
   * (acceptProposal, in its own transaction: neither today's auto-accepts nor the day's automatic
   * spending count it), a Run created whose goal is its text (`proposalGoal`); a failed Run is
   * redone up to `max_run_attempts` as any proposal's. When the Run cannot be created, the
   * proposal stays pending, kept, and the error says so (`notStarted`). Without `start` it stays
   * pending until the human accepts it: never auto-accepted, and not counted among the proposals
   * that hold the automatic scout back (`authorDecides`). Returns the proposal as recorded then.
   */
  write(name: string, input: HumanRequirement): Proposal {
    const { repo, cfg } = this.writable(name);
    const title = oneLine(input.title);
    const what = input.what.trim();
    if (!title || !what) throw incomplete();
    const start = input.start ?? true;
    const store = this.deps.store;
    const written = store.tx(() => {
      const p = store.createProposal({
        repoId: repo.id,
        scoutId: null,
        author: 'human',
        title,
        category: input.category ?? 'feature',
        size: input.size ?? 'M',
        risk: input.risk ?? 'mid',
        why: input.why?.trim() ?? '',
        evidence: items(input.evidence),
        what,
        acceptance: items(input.acceptance),
      });
      store.event(null, 'proposal.created', {
        repo: repo.name,
        proposalId: p.id,
        author: p.author,
        started: start,
      });
      return p;
    });
    if (!start) return written;
    try {
      return this.acceptProposal(written, repo, cfg, false);
    } catch (err) {
      throw notStarted(written, err);
    }
  }

  // ---- deciding proposals --------------------------------------------------------

  /**
   * The repo of a proposal or iteration a human accepts, of a proposal a human starts over
   * (`restart`) or of one a human edits (`edit`), with its settings: it must still be in
   * backlog.repos, without problems. `what`: the proposal or iteration, for messages.
   */
  private deciding(
    repoId: string,
    what: { kind: 'proposal' | 'restart' | 'edit' | 'iteration'; id: string },
  ): { repo: Repo; cfg: BacklogRepoConfig } {
    const repo = this.deps.store.findRepo(repoId);
    if (!repo) {
      throw new NotFoundError(
        what.kind === 'iteration'
          ? t({
              zh: `迭代 ${what.id} 的仓库不存在`,
              en: `The repo of iteration ${what.id} not found`,
            })
          : t({
              zh: `提案 ${what.id} 的仓库不存在`,
              en: `The repo of proposal ${what.id} not found`,
            }),
      );
    }
    if (!this.cfg.master.backlog?.repos[repo.name]) {
      const name = repo.name;
      throw new InvalidStateError(
        what.kind === 'proposal'
          ? t({
              zh: `仓库 ${name} 已经不在 config.yaml 的 backlog.repos 里，不能再采纳它的提案`,
              en: `Repo ${name} is no longer in backlog.repos of config.yaml, so its proposals cannot be accepted`,
            })
          : what.kind === 'restart'
            ? t({
                zh: `仓库 ${name} 已经不在 config.yaml 的 backlog.repos 里，不能再重新开始它的提案`,
                en: `Repo ${name} is no longer in backlog.repos of config.yaml, so its proposals cannot be started over`,
              })
            : what.kind === 'edit'
              ? t({
                  zh: `仓库 ${name} 已经不在 config.yaml 的 backlog.repos 里，不能再修改它的提案；拒绝还可以`,
                  en: `Repo ${name} is no longer in backlog.repos of config.yaml, so its proposals cannot be edited; they can still be rejected`,
                })
              : t({
                  zh: `仓库 ${name} 已经不在 config.yaml 的 backlog.repos 里，不能再采纳它的迭代`,
                  en: `Repo ${name} is no longer in backlog.repos of config.yaml, so its iterations cannot be accepted`,
                }),
      );
    }
    return this.repoSetup(repo.name);
  }

  /** A step of an iteration is decided with its iteration, never on its own. */
  private refuseStep(p: Proposal): void {
    if (p.iterationId === null) return;
    throw new ConflictError(
      t({
        zh: `提案 ${p.id} 是迭代 ${p.iterationId} 的子项，要和迭代一起整体采纳或拒绝`,
        en: `Proposal ${p.id} is a step of iteration ${p.iterationId}: accept or reject the iteration as a whole`,
      }),
    );
  }

  /**
   * Accept a pending proposal by hand: a Run is created from it. The repo must still be in
   * backlog.repos, without problems. A step of an iteration is refused: it goes with its
   * iteration.
   */
  accept(id: string): Proposal {
    const p = this.deps.store.getProposal(id);
    this.refuseStep(p);
    if (p.status !== 'pending') throw new InvalidStateError(decidedAlready(p));
    const { repo, cfg } = this.deciding(p.repoId, { kind: 'proposal', id });
    return this.acceptProposal(p, repo, cfg, false);
  }

  /**
   * Reject a pending proposal; the reason is shown to the repo's next scouts. A step of an
   * iteration is refused: it goes with its iteration.
   */
  reject(id: string, reason: string): Proposal {
    const why = reason.trim();
    if (!why) {
      throw new InvalidInputError(
        t({ zh: '拒绝提案时必须填写理由', en: 'Rejecting a proposal needs a reason' }),
      );
    }
    const store = this.deps.store;
    const p = store.getProposal(id);
    this.refuseStep(p);
    if (p.status !== 'pending') throw new InvalidStateError(decidedAlready(p));
    const repo = store.findRepo(p.repoId);
    return store.tx(() => {
      const rejected = store.updateProposal(id, {
        status: 'rejected',
        rejectReason: why,
        decidedAt: nowIso(),
      });
      store.event(null, 'proposal.rejected', {
        repo: repo?.name ?? p.repoId,
        proposalId: id,
        reason: why,
      });
      return rejected;
    });
  }

  /**
   * A human edits a proposal before it is decided, as one edits an issue before adding
   * ares1:ready: its title, why, evidence, what to do, acceptance criteria, category, size or
   * risk, each left out to keep it. Only a pending proposal of its own may be edited; a decided
   * one or a step of an iteration (decided with its iteration as a whole) is refused
   * (ConflictError, saying why), and so is one whose repo left backlog.repos or has problems
   * (`deciding`). The texts are tidied as `write` tidies them: the title on one line, every text
   * trimmed, empty list items left out; a blank title or what to do is refused (`incomplete`).
   *
   * Only the fields whose value changes count: those are written, with `editedAt` and a
   * `proposal.edited` event (`{ repo, proposalId, fields }`, the names of the changed fields,
   * never their text) in one transaction. When nothing changes, nothing is recorded.
   *
   * A scout's proposal edited into the repo's auto_accept is then accepted as at a poll, while
   * the work switch is on (`acceptWithinLimits`: the oldest pending ones first, within today's
   * count and budget); a human's draft stays theirs to start (`authorDecides`). A failure there
   * leaves the edit recorded and the proposal pending, for the next poll to try again, and is
   * reported as a poll's. Returns the proposal as recorded then, accepted already if so.
   */
  edit(id: string, patch: RequirementEdit): Proposal {
    const store = this.deps.store;
    const p = store.getProposal(id);
    if (!proposalEditable(p)) throw new ConflictError(notEditable(p));
    const { repo, cfg } = this.deciding(p.repoId, { kind: 'edit', id });
    const next: Partial<Pick<Proposal, ProposalEditField>> = {
      ...(patch.title !== undefined ? { title: oneLine(patch.title) } : {}),
      ...(patch.what !== undefined ? { what: patch.what.trim() } : {}),
      ...(patch.why !== undefined ? { why: patch.why.trim() } : {}),
      ...(patch.evidence !== undefined ? { evidence: items(patch.evidence) } : {}),
      ...(patch.acceptance !== undefined ? { acceptance: items(patch.acceptance) } : {}),
      ...(patch.category !== undefined ? { category: patch.category } : {}),
      ...(patch.size !== undefined ? { size: patch.size } : {}),
      ...(patch.risk !== undefined ? { risk: patch.risk } : {}),
    };
    if (next.title === '' || next.what === '') throw incomplete();
    const fields = PROPOSAL_EDIT_FIELDS.filter((f) => {
      const value = next[f];
      return value !== undefined && !sameValue(value, p[f]);
    });
    if (fields.length === 0) return p;
    const changes = Object.fromEntries(fields.map((f) => [f, next[f]])) as typeof next;
    const edited = store.tx(() => {
      const updated = store.updateProposal(id, { ...changes, editedAt: nowIso() });
      store.event(null, 'proposal.edited', { repo: repo.name, proposalId: id, fields });
      return updated;
    });
    if (authorDecides(edited) || !store.working) return edited;
    try {
      this.acceptWithinLimits(repo, cfg);
    } catch (err) {
      this.report(err);
    }
    return store.getProposal(id);
  }

  /**
   * Every proposal of its own is accepted here, by a human or not: a Run whose goal is the
   * proposal's text (createProposalRun), recorded on the proposal. The event of one to fix the
   * target branch says so (`targetRepair: true`): accepted without a human, it does not count
   * toward today's auto-accepts (`autoAcceptedToday`).
   */
  private acceptProposal(p: Proposal, repo: Repo, cfg: BacklogRepoConfig, auto: boolean): Proposal {
    const fixesTarget = p.targetRepair !== null;
    const run = this.createProposalRun(repo, cfg, proposalGoal(p), fixesTarget);
    const store = this.deps.store;
    return store.tx(() => {
      const accepted = store.updateProposal(p.id, {
        status: 'accepted',
        runId: run.id,
        auto,
        decidedAt: nowIso(),
      });
      store.event(null, auto ? 'proposal.auto_accepted' : 'proposal.accepted', {
        repo: repo.name,
        proposalId: p.id,
        runId: run.id,
        ...(fixesTarget ? { targetRepair: true } : {}),
      });
      return accepted;
    });
  }

  /**
   * The Run of a proposal, of its own or a step of an iteration: the repo's template, the goal
   * (the proposal's text, `proposalGoal`, with why the earlier attempts failed for a redo), and no
   * approval before merging when `auto_merge` is on (the other gates of the template stay).
   * `fixesTarget`: the proposal is the one the Master filed to fix the repo's target branch
   * (`Proposal.targetRepair`), so the Run does not wait for the fix and goes before the repo's
   * other Runs (`Run.fixesTarget`); its redos and restarts too.
   */
  private createProposalRun(
    repo: Repo,
    cfg: BacklogRepoConfig,
    goal: string,
    fixesTarget: boolean,
  ): Run {
    return this.deps.engine.createRun({
      repo: repo.name,
      template: cfg.template,
      goal,
      overrides: issueRunOverrides(
        findTemplate(this.cfg, repo.name, cfg.template)?.template,
        cfg.auto_merge,
      ),
      fixesTarget,
    });
  }

  // ---- redoing failed Runs -----------------------------------------------------------

  /**
   * Follow the repo's proposals whose latest Run failed, oldest first: those of their own, and
   * the steps of iterations that still want them (`proposalRedoAllowed`: accepted and not over,
   * the step neither replaced nor dropped; the others are left as they are). A failure not
   * recorded yet is recorded (recordFailure), which gives the proposal up once its attempts are
   * used up (a step so given up blocks its iteration); then, while the work switch is on, each one
   * waiting whose wait is over (`proposalRedoDueAt`) is redone (redo) as long as the day's budget
   * is not spent. Neither wait costs an attempt, and each proposal waits on its own. A Run a human
   * terminated is cancelled, not failed, so it is not redone. A proposal that could not be redone
   * (its Run not created) leaves the others to go on, and the error is thrown afterwards. Of a
   * proposal given up only the last attempt keeps its worktree and branch, as for an issue closed
   * after its last attempt: the earlier ones are removed once it is given up
   * (removeEarlierAttempts), after the redos.
   */
  private async redoFailedProposals(
    repo: Repo,
    cfg: BacklogRepoConfig,
    working: boolean,
  ): Promise<void> {
    const store = this.deps.store;
    let failure: { err: unknown } | undefined;
    const givenUp: Proposal[] = [];
    for (const found of store.proposalsWithFailedRun(repo.id)) {
      if (this.stopping) break;
      const iteration = this.iterationOf(found);
      if (!proposalRedoAllowed(found, iteration)) continue;
      const failed = store.getRun(found.runId ?? '');
      const p =
        found.redo === null ? this.recordFailure(repo, cfg, found, failed, iteration) : found;
      if (p.redo === 'exhausted') {
        givenUp.push(p);
        continue;
      }
      if (!working) continue;
      const due = proposalRedoDueAt(p, iteration, failed, this.pollMinutes);
      if (due === null || due > Date.now()) continue;
      // Over budget the redos wait for the next day; the other failures are still recorded.
      if (overBudget(store, repo, cfg)) continue;
      try {
        this.redo(repo, cfg, p, failed);
      } catch (err) {
        failure ??= { err };
      }
    }
    // After the redos, which the removals do not hold up.
    for (const p of givenUp) await this.removeEarlierAttempts(p.id);
    if (failure) throw failure.err;
  }

  /**
   * Once the latest Run of a proposal completed, the worktrees and branches its failed attempts
   * kept are of no more use, as the engine finds for an issue's when a redo completes: removed
   * after what is queued before (`serial`), so that `stop` waits for it. What the Master stopped
   * before, or failed to remove, the engine's sweep at start and daily removes.
   */
  private removeSupersededAttempts(runId: string): Promise<void> {
    return this.serial(async () => {
      if (this.stopping) return;
      const p = this.deps.store.proposalOfRun(runId);
      if (p && p.failures.length > 0) await this.removeEarlierAttempts(p.id);
    });
  }

  /**
   * Remove the worktrees and branches of a proposal's earlier attempts nobody needs any more
   * (`Engine.removeProposalAttempts`): those before a Run that completed, or every one but the
   * last once its attempts are used up. Each failed removal is recorded on its Run by the engine;
   * anything else going wrong is only warned about, so that nothing else waits for it.
   */
  private async removeEarlierAttempts(proposalId: string): Promise<void> {
    try {
      await this.deps.engine.removeProposalAttempts(proposalId);
    } catch (err) {
      console.warn(
        t({
          zh: `没能删除提案 ${proposalId} 之前几次失败尝试的工作目录：${errorMessage(err)}`,
          en: `Could not remove the working directories of the earlier failed attempts of proposal ${proposalId}: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /**
   * Record that the latest Run of a proposal failed (`failedAttempt`: which attempt, in which
   * stage, why) and what follows, decided once as for an issue: while attempts are left
   * (`max_run_attempts`) it waits to be redone, with a `proposal.redo_scheduled` event saying
   * when; otherwise the proposal failed, with a `proposal.failed` event listing every attempt.
   * In one transaction. `iteration`: the one it is a step of, null for a proposal of its own.
   * Returns the proposal as recorded then.
   */
  private recordFailure(
    repo: Repo,
    cfg: BacklogRepoConfig,
    p: Proposal,
    run: Run,
    iteration: Iteration | null,
  ): Proposal {
    const store = this.deps.store;
    const failures = [
      ...p.failures,
      failedAttempt(run, store.currentStageName(run) ?? null, p.attempt),
    ];
    const maxAttempts = attemptsAllowed(cfg.max_run_attempts, p.attempt);
    return store.tx(() => {
      if (p.attempt < cfg.max_run_attempts) {
        const pending = store.updateProposal(p.id, { failures, redo: 'pending' });
        const redoAt = proposalRedoDueAt(pending, iteration, run, this.pollMinutes) ?? Date.now();
        store.event(null, 'proposal.redo_scheduled', {
          repo: repo.name,
          proposalId: p.id,
          runId: run.id,
          attempt: p.attempt + 1,
          maxAttempts,
          redoAt: new Date(redoAt).toISOString(),
        });
        return pending;
      }
      const given = store.updateProposal(p.id, { failures, redo: 'exhausted', status: 'failed' });
      store.event(null, 'proposal.failed', {
        repo: repo.name,
        proposalId: p.id,
        runId: run.id,
        attempts: p.attempt,
        maxAttempts,
        failures,
      });
      return given;
    });
  }

  /**
   * Redo a proposal whose failed Run waited long enough: a new Run, the next attempt, whose goal
   * is the proposal's text as kept (for a closing step, with the review suggestions it was given
   * when it started) followed by why each earlier attempt failed
   * (`goalWithEarlierAttempts`), recorded on the proposal with a `proposal.redone` event in one
   * transaction. The Run counts toward the day's automatic spending, whoever accepted the
   * proposal. When the Run cannot be created nothing is recorded: a later poll tries again.
   */
  private redo(repo: Repo, cfg: BacklogRepoConfig, p: Proposal, failed: Run): void {
    const store = this.deps.store;
    const attempt = p.attempt + 1;
    const run = this.createProposalRun(
      repo,
      cfg,
      goalWithEarlierAttempts(proposalGoal(p), p.failures),
      p.targetRepair !== null,
    );
    store.tx(() => {
      store.updateProposal(p.id, { runId: run.id, attempt, redo: null });
      store.event(null, 'proposal.redone', {
        repo: repo.name,
        proposalId: p.id,
        runId: run.id,
        failedRunId: failed.id,
        attempt,
        maxAttempts: attemptsAllowed(cfg.max_run_attempts, attempt),
      });
    });
  }

  /**
   * Start a failed proposal over by hand, as adding ares1:ready again does for an issue: its
   * attempts count from 1 again, and a Run is created at once whose goal is the proposal's text
   * as kept followed by why each earlier attempt failed (`goalWithEarlierAttempts`; `failures`
   * stays, for that and for the dashboard). Only a failed proposal its iteration, if any, still
   * wants (`proposalRestartable`); the repo must still be in backlog.repos, without problems. A
   * human's decision, like accepting: neither today's auto-accept count nor the day's budget hold
   * it back, and whether it was accepted without a human stays as it was. Then, in one
   * transaction: the proposal accepted again with the new Run as its latest, attempt 1 and no
   * redo; a `proposal.restarted` event; for a step, its iteration brought in line (follow): the
   * step running again, and the iteration active again unless another step still blocks it.
   * Nothing is recorded when the Run cannot be created, as for a redo. Within the transaction the
   * proposal and its iteration are read again and must still allow it: when they no longer do, or
   * recording fails otherwise, nothing is recorded and the new Run, which no proposal leads to, is
   * terminated before the error is thrown.
   */
  async restart(id: string): Promise<Proposal> {
    const store = this.deps.store;
    const p = store.getProposal(id);
    const iteration = this.iterationOf(p);
    if (!proposalRestartable(p, iteration)) {
      throw new InvalidStateError(notRestartable(p, iteration));
    }
    const { repo, cfg } = this.deciding(p.repoId, { kind: 'restart', id });
    const run = this.createProposalRun(
      repo,
      cfg,
      goalWithEarlierAttempts(proposalGoal(p), p.failures),
      p.targetRepair !== null,
    );
    try {
      return store.tx(() => {
        // What creating the Run set off may have decided the proposal or ended its iteration.
        const current = store.getProposal(id);
        const currentIteration = this.iterationOf(current);
        if (!proposalRestartable(current, currentIteration)) {
          throw new InvalidStateError(notRestartable(current, currentIteration));
        }
        const restarted = store.updateProposal(id, {
          status: 'accepted',
          runId: run.id,
          attempt: 1,
          redo: null,
        });
        store.event(null, 'proposal.restarted', {
          repo: repo.name,
          proposalId: id,
          runId: run.id,
          ...(current.runId ? { failedRunId: current.runId } : {}),
          // The attempts it had used up before.
          attempts: current.attempt,
          maxAttempts: attemptsAllowed(cfg.max_run_attempts, 1),
          ...(currentIteration ? { iterationId: currentIteration.id } : {}),
        });
        if (currentIteration) this.follow(repo, currentIteration.id);
        return restarted;
      });
    } catch (err) {
      await this.cancelUnclaimedRun(run.id);
      throw err;
    }
  }

  /**
   * Terminate a Run created for a proposal that was not recorded on it after all, so that no
   * work goes on that nothing follows. One that finished meanwhile is left as it is.
   */
  private async cancelUnclaimedRun(runId: string): Promise<void> {
    try {
      await this.deps.engine.cancel(runId);
    } catch (err) {
      if (!(err instanceof InvalidStateError)) throw err;
    }
  }

  /**
   * The repo's proposals whose failed Run waits to be redone (`proposalAwaitingRedo`), steps of
   * iterations included.
   */
  private awaitingRedo(repo: Repo): number {
    return this.deps.store
      .listProposals({ repoId: repo.id, status: 'accepted' })
      .filter((p) => p.redo === 'pending' && proposalAwaitingRedo(p, this.iterationOf(p))).length;
  }

  /** The iteration a proposal is a step of; null for one of its own, or once it is gone. */
  private iterationOf(p: Pick<Proposal, 'iterationId'>): Iteration | null {
    if (p.iterationId === null) return null;
    try {
      return this.deps.store.getIteration(p.iterationId);
    } catch (err) {
      if (err instanceof NotFoundError) return null;
      throw err;
    }
  }

  // ---- iterations ----------------------------------------------------------------

  /** The repo's iterations of the local backlog, newest first; of `status` if given. */
  private localIterations(
    repo: Repo,
    status?: IterationStatus | readonly IterationStatus[],
  ): Iteration[] {
    return this.deps.store
      .listIterations({ repoId: repo.id, ...(status === undefined ? {} : { status }) })
      .filter((it) => it.source === 'local');
  }

  /**
   * An iteration of the local backlog, by id. One of GitHub is refused (ConflictError): it is
   * decided on GitHub, where its issues are.
   */
  private localIteration(id: string): Iteration {
    const iteration = this.deps.store.getIteration(id);
    if (iteration.source !== 'local') {
      throw new ConflictError(
        t({
          zh: `迭代 ${id} 在 GitHub 上：给迭代 issue 加上 ares1:ready 来采纳，关掉迭代 issue 来拒绝或终止`,
          en: `Iteration ${id} is on GitHub: add ares1:ready to its issue to accept it, or close the issue to turn it down`,
        }),
      );
    }
    return iteration;
  }

  /** Name of the repo an iteration belongs to, for its events; its id once the repo is gone. */
  private repoName(repoId: string): string {
    return this.deps.store.findRepo(repoId)?.name ?? repoId;
  }

  /**
   * Accept a pending iteration of the local backlog by hand, as a whole: every step's proposal is
   * accepted with it, and the steps whose dependencies are done become Runs at once. The repo
   * must still be in backlog.repos, without problems. A step that could not become a Run is
   * started by a later poll, the error reported.
   */
  acceptIteration(id: string): Iteration {
    const iteration = this.localIteration(id);
    if (iteration.status !== 'pending') {
      throw new InvalidStateError(iterationDecidedAlready(iteration));
    }
    const { repo, cfg } = this.deciding(iteration.repoId, { kind: 'iteration', id });
    return this.acceptWhole(id, repo, cfg, false);
  }

  /**
   * Reject a pending iteration of the local backlog, as a whole, with a reason: each step's
   * proposal is rejected with it, the reason recorded on each so that the repo's next scouts are
   * shown it; the iteration is cancelled (`recordCancelled`, the reason in its event).
   */
  rejectIteration(id: string, reason: string): Iteration {
    const why = reason.trim();
    if (!why) {
      throw new InvalidInputError(
        t({ zh: '拒绝迭代时必须填写理由', en: 'Rejecting an iteration needs a reason' }),
      );
    }
    const store = this.deps.store;
    const iteration = this.localIteration(id);
    if (iteration.status !== 'pending') {
      throw new InvalidStateError(
        ITERATION_OPEN_STATUSES.includes(iteration.status)
          ? t({
              zh: `迭代 ${id} 已经采纳了，不能再拒绝；不想做剩下的，就终止它`,
              en: `Iteration ${id} was accepted already and cannot be rejected; cancel it to drop the rest`,
            })
          : iterationDecidedAlready(iteration),
      );
    }
    return store.tx(() => {
      const at = nowIso();
      for (const child of iteration.children) {
        if (!child.proposalId) continue;
        if (store.getProposal(child.proposalId).status !== 'pending') continue;
        store.updateProposal(child.proposalId, {
          status: 'rejected',
          rejectReason: why,
          decidedAt: at,
        });
      }
      return recordCancelled(store, id, this.repoName(iteration.repoId), { reason: why });
    });
  }

  /**
   * Cancel an accepted iteration of the local backlog that is not over: nobody wants the rest of
   * it. It is recorded first (`recordCancelled`: every step neither done nor failed nor replaced
   * dropped), so that nothing takes the end of their Runs for a failure nor redoes a failed one
   * (`proposalRedoAllowed`), then the unfinished Runs
   * of its steps are terminated (stopDroppedRuns; a later poll finishes what a Master stopping
   * halfway left). A pending one is rejected instead, with a reason.
   */
  async cancelIteration(id: string): Promise<Iteration> {
    const store = this.deps.store;
    const iteration = this.localIteration(id);
    if (iteration.status === 'pending') {
      throw new InvalidStateError(
        t({
          zh: `迭代 ${id} 还没有采纳，要拒绝它（填写理由），而不是终止`,
          en: `Iteration ${id} is not accepted yet: reject it, with a reason, rather than cancel it`,
        }),
      );
    }
    if (!ITERATION_OPEN_STATUSES.includes(iteration.status)) {
      throw new InvalidStateError(iterationDecidedAlready(iteration));
    }
    const repo = this.repoName(iteration.repoId);
    const cancelled = recordCancelled(store, id, repo);
    await this.stopDroppedRuns(repo, cancelled);
    return store.getIteration(id);
  }

  /**
   * Accept a pending iteration as a whole, by a human or without one (`auto`, which counts once
   * toward today's limit): the iteration (`recordAccepted`) and the proposal of each step still
   * pending, accepted without a human as the iteration was (so that their Runs count toward
   * today's spend), in one transaction; then the steps whose dependencies are done become Runs
   * (advance). Throws when it is no longer pending. A step that could not become a Run is started
   * by a later poll, the error reported.
   */
  private acceptWhole(id: string, repo: Repo, cfg: BacklogRepoConfig, auto: boolean): Iteration {
    const store = this.deps.store;
    store.tx(() => {
      const accepted = recordAccepted(store, id, repo.name, auto);
      if (!accepted) throw new InvalidStateError(iterationDecidedAlready(store.getIteration(id)));
      for (const child of accepted.children) {
        if (!child.proposalId) continue;
        if (store.getProposal(child.proposalId).status !== 'pending') continue;
        store.updateProposal(child.proposalId, {
          status: 'accepted',
          auto,
          decidedAt: accepted.decidedAt ?? nowIso(),
        });
      }
    });
    try {
      return this.advance(repo, cfg, id, true);
    } catch (err) {
      this.report(err);
      return store.getIteration(id);
    }
  }

  /**
   * Follow the repo's iterations of the local backlog: each accepted one not over is brought in
   * line with its steps' Runs, its next steps started while the work switch is on, and summed up
   * once every step is done (advance); each cancelled one has the Runs of its steps stopped that
   * a Master stopping halfway through cancelling it left running (stopDroppedRuns). A failure of
   * one iteration leaves the others to go on and is thrown afterwards.
   */
  private async followIterations(
    repo: Repo,
    cfg: BacklogRepoConfig,
    working: boolean,
  ): Promise<void> {
    let failure: { err: unknown } | undefined;
    for (const iteration of this.localIterations(repo, ['active', 'blocked', 'cancelled'])) {
      if (this.stopping) break;
      try {
        if (iteration.status === 'cancelled') await this.stopDroppedRuns(repo.name, iteration);
        else this.advance(repo, cfg, iteration.id, working);
      } catch (err) {
        failure ??= { err };
      }
    }
    if (failure) throw failure.err;
  }

  /**
   * Bring an accepted iteration's steps in line with their Runs (follow); then, if `start`,
   * create a Run for each step whose dependencies are all done that has none yet (`childReady`,
   * startChild), and follow again so that they count as running. Ready steps start while the
   * iteration is blocked too: only the steps that depend on the one that blocked it wait. Returns
   * the iteration as recorded then.
   */
  private advance(repo: Repo, cfg: BacklogRepoConfig, id: string, start: boolean): Iteration {
    const iteration = this.follow(repo, id);
    if (!start || (iteration.status !== 'active' && iteration.status !== 'blocked')) {
      return iteration;
    }
    let started = false;
    for (const child of iteration.children) {
      if (!child.proposalId || !childReady(child, iteration.children)) continue;
      const p = this.deps.store.getProposal(child.proposalId);
      if (p.status !== 'accepted' || p.runId) continue;
      this.startChild(repo, cfg, iteration, child, p);
      started = true;
    }
    return started ? this.follow(repo, id) : iteration;
  }

  /**
   * Record where each step of an accepted iteration not over stands by its Runs
   * (`followChildren`): done once its Run completed; running while it goes on, and while its
   * failed Run is to be redone; failed once its attempts are used up, its Run was terminated or
   * dropped (blocking the iteration until a scout replaces the step); waiting or ready while it
   * has none. A step done or replaced is not read again. Once every step is done, the iteration
   * is summed up and done (complete). Returns the iteration as recorded then.
   */
  private follow(repo: Repo, id: string): Iteration {
    const store = this.deps.store;
    const iteration = store.getIteration(id);
    if (iteration.status !== 'active' && iteration.status !== 'blocked') return iteration;
    const outcomes = new Map<number, ChildOutcome>();
    for (const child of iteration.children) {
      if (!child.proposalId || child.status === 'done' || child.replacedBy !== undefined) continue;
      outcomes.set(child.position, this.outcomeOf(store.getProposal(child.proposalId), iteration));
    }
    const followed = followChildren(store, id, repo.name, outcomes);
    if (iterationStatusOf(followed.children) !== 'done') return followed;
    return this.complete(repo, followed);
  }

  /**
   * Where a step of `iteration` stands by its proposal's latest Run: none yet or not finished,
   * open; completed, done. Failed while the proposal is accepted, not given up and still wanted
   * (`proposalRedoAllowed`), redo: its failure not recorded yet or its redo still to come
   * (redoFailedProposals), so the step goes on. Otherwise failed: its Runs failed until the
   * attempts were used up (the proposal failed), a human terminated its Run (not redone, as for a
   * proposal of its own), or its assessment dropped the requirement.
   */
  private outcomeOf(p: Proposal, iteration: Iteration): ChildOutcome {
    if (!p.runId) return 'open';
    const status = this.deps.store.getRun(p.runId).status;
    if (status === 'completed') return 'done';
    if (!FINISHED_RUN_STATUSES.includes(status)) return 'open';
    const redone =
      status === 'failed' &&
      p.status === 'accepted' &&
      (p.redo === null || p.redo === 'pending') &&
      proposalRedoAllowed(p, iteration);
    return redone ? 'redo' : 'failed';
  }

  /**
   * Sum up an iteration whose steps are all done: its summary (`iterationSummary`, put together
   * from the Runs' records) kept on it for the dashboard, then the iteration done with an
   * `iteration.completed` event (`recordDone`), in one transaction.
   */
  private complete(repo: Repo, iteration: Iteration): Iteration {
    const store = this.deps.store;
    return store.tx(() => {
      if (!iteration.summaryPosted) {
        store.updateIteration(iteration.id, {
          summary: iterationSummary(store, iteration),
          summaryPosted: true,
        });
      }
      return recordDone(store, iteration.id, repo.name);
    });
  }

  /**
   * Create the Run of a step whose dependencies are done, recorded on its proposal. The closing
   * step's requirement gets the review suggestions the iteration's other steps left
   * (`closeoutSuggestions`) first, kept on its proposal so that it says what the Run was given;
   * a redo of the step goes by that text, the suggestions once. Nothing is recorded when the Run
   * cannot be created.
   */
  private startChild(
    repo: Repo,
    cfg: BacklogRepoConfig,
    iteration: Iteration,
    child: IterationChild,
    p: Proposal,
  ): void {
    const store = this.deps.store;
    const what = child.closeout
      ? `${p.what.trimEnd()}\n\n${closeoutSuggestions(store, iteration, child)}`
      : p.what;
    // A step of an iteration is a scout's plan, never the fix of the target branch.
    const run = this.createProposalRun(repo, cfg, proposalGoal({ ...p, what }), false);
    store.updateProposal(p.id, what === p.what ? { runId: run.id } : { runId: run.id, what });
  }

  /**
   * Terminate the unfinished Runs of a cancelled iteration's steps, each recorded as
   * `run.iteration_cancelled` so that neither the Run's page nor the scout takes it for a
   * failure. A Run that finished meanwhile is left as it is.
   */
  private async stopDroppedRuns(repo: string, iteration: Iteration): Promise<void> {
    const store = this.deps.store;
    for (const child of iteration.children) {
      if (!child.proposalId) continue;
      const runId = store.getProposal(child.proposalId).runId;
      if (!runId || FINISHED_RUN_STATUSES.includes(store.getRun(runId).status)) continue;
      try {
        await this.deps.engine.cancel(runId);
      } catch (err) {
        if (err instanceof InvalidStateError) continue;
        throw err;
      }
      store.event(runId, 'run.iteration_cancelled', { repo, iterationId: iteration.id });
    }
  }

  /**
   * Give each step of the iteration that has none its proposal, in the order of the plan, then
   * write on the proposal of every step not over the steps it really waits for, by proposal id
   * (`effectiveDependencies`: a replaced step stands for the one that replaced it). A proposal is
   * pending while its iteration is, otherwise accepted with it, without a human if the iteration
   * was. Call it within a transaction. Returns the iteration as recorded then.
   */
  private writeOutSteps(iterationId: string, scoutId: string | null): Iteration {
    const store = this.deps.store;
    const iteration = store.getIteration(iterationId);
    const accepted = iteration.status !== 'pending';
    const at = nowIso();
    const children = iteration.children.map((child) => {
      if (child.proposalId) return child;
      const p = store.createProposal({
        repoId: iteration.repoId,
        scoutId,
        title: child.title,
        category: child.category,
        size: child.size,
        risk: child.risk,
        why: child.why,
        evidence: child.evidence,
        what: child.what,
        acceptance: child.acceptance,
        iterationId,
      });
      if (accepted) {
        store.updateProposal(p.id, { status: 'accepted', auto: iteration.auto, decidedAt: at });
      }
      return { ...child, proposalId: p.id };
    });
    const ids = new Map(children.map((c) => [c.position, c.proposalId]));
    for (const child of children) {
      const own = child.proposalId;
      if (!own || child.replacedBy !== undefined || CHILD_OVER.includes(child.status)) continue;
      const dependsOn = effectiveDependencies(child, children).flatMap((position) => {
        const dep = ids.get(position);
        return dep ? [dep] : [];
      });
      if (store.getProposal(own).dependsOn.join() !== dependsOn.join()) {
        store.updateProposal(own, { dependsOn });
      }
    }
    return store.updateIteration(iterationId, { children });
  }

  /**
   * Keep the iteration a scout planned: its record and one proposal per step, with the steps each
   * depends on, in one transaction. Accepted as a whole at once while the work switch is on when
   * its riskiest and largest step is within auto_accept (`iterationKind`) and today's count and
   * spend allow; otherwise it waits for a human, or for a later poll once auto-accept may take it.
   */
  private fileIteration(
    scout: Scout,
    repo: Repo,
    cfg: BacklogRepoConfig,
    plan: PlannedIteration,
  ): FiledIteration {
    const store = this.deps.store;
    const iteration = store.tx(() => {
      const created = store.createIteration({
        repoId: repo.id,
        scoutId: scout.id,
        source: 'local',
        issuesRepo: '',
        title: plan.title,
        goal: plan.goal,
        readmeGoal: plan.readmeGoal,
        criteria: plan.criteria,
        outOfScope: plan.outOfScope,
        children: plannedChildren(plan),
      });
      return this.writeOutSteps(created.id, scout.id);
    });
    let auto = false;
    if (
      store.working &&
      isAutoAcceptable(iterationKind(iteration.children), cfg.auto_accept) &&
      mayAutoAccept(store, repo, cfg)
    ) {
      try {
        this.acceptWhole(iteration.id, repo, cfg, true);
        auto = true;
      } catch (err) {
        this.report(err);
      }
    }
    return { id: iteration.id, auto };
  }

  /**
   * Change the plan of the repo's iteration under way as a scout says (`recordAdjustment`: the
   * steps added, the ones they replace marked, the closing step waiting for them, the note kept),
   * the proposals of the steps added and the dependencies rewritten (writeOutSteps), in one
   * transaction. While the work switch is on, a step that may start now (one replacing the step
   * that blocked the iteration) becomes a Run at once; otherwise at a later poll.
   */
  private adjustIteration(
    scout: Scout,
    repo: Repo,
    cfg: BacklogRepoConfig,
    iteration: Iteration,
    update: IterationUpdate,
  ): void {
    if (iteration.source !== 'local') return;
    const store = this.deps.store;
    store.tx(() => {
      recordAdjustment(store, iteration.id, repo.name, update, scout.id);
      this.writeOutSteps(iteration.id, scout.id);
    });
    if (!store.working) return;
    try {
      this.advance(repo, cfg, iteration.id, true);
    } catch (err) {
      this.report(err);
    }
  }

  // ---- scouting ----------------------------------------------------------------

  /**
   * Start a scout of a repo of backlog.repos; it runs in the background. `goal`: the direction a
   * human gave a scout by hand (see Scouting.startScout).
   */
  async startScout(name: string, trigger: Scout['trigger'], goal?: string): Promise<Scout> {
    const { repo, cfg } = this.repoSetup(name);
    return this.deps.scouting.startScout(this.source, repo, cfg, trigger, goal);
  }

  /**
   * The local backlog as where the scouts' proposals go: each proposal becomes a row of the
   * proposals table, an iteration a record with one such row per step, and the scout is shown the
   * repo's proposals (see localProposalDigest).
   */
  private readonly source: ProposalSource<BacklogRepoConfig> = {
    kind: 'local',
    configPath: (name) => `backlog.repos.${name}`,
    pollMinutes: () => this.pollMinutes,
    // No issues repo, labels or anything else to make ready.
    prepareScout: async () => '',
    // Without a GitHub repo, the repo is the Master's own source only by its path.
    known: async (_scout, repo) => ({ issues: this.digest(repo), github: null }),
    requirementsDigest: (repo) => this.requirementsDigest(repo),
    file: async (scout, repo, cfg, proposals) => this.fileProposals(scout, repo, cfg, proposals),
    fileIteration: async (scout, repo, cfg, plan) => this.fileIteration(scout, repo, cfg, plan),
    adjustIteration: async (scout, repo, cfg, iteration, update) =>
      this.adjustIteration(scout, repo, cfg, iteration, update),
    holdingProposals: async (repo, cfg) => this.waitingForHuman(repo, cfg),
    awaitingRedo: (repo) => this.awaitingRedo(repo),
  };

  /**
   * How many proposals waiting for a human hold the automatic scout back (`holdsScout`): those of
   * their own, and each iteration waiting as a whole, as the kind auto-accept judges it by
   * (`iterationKind`). The steps of an iteration go with it and do not count, nor do the drafts
   * a human keeps (`authorDecides`).
   */
  private waitingForHuman(repo: Repo, cfg: BacklogRepoConfig): number {
    const proposals = this.deps.store
      .listProposals({ repoId: repo.id, status: 'pending' })
      .filter(
        (p) => p.iterationId === null && !authorDecides(p) && holdsScout(p, cfg.auto_accept),
      ).length;
    const iterations = this.localIterations(repo, 'pending').filter((it) =>
      holdsScout(iterationKind(it.children), cfg.auto_accept),
    ).length;
    return proposals + iterations;
  }

  /**
   * The repo's proposals for the scout's prompt, with the Runs the accepted ones became, and its
   * iterations: the steps of the one under way are left to the iteration's own digest.
   */
  private digest(repo: Repo): string {
    return localProposalDigest(
      this.deps.store.listProposals({ repoId: repo.id }),
      this.proposalRunOf,
      this.localIterations(repo),
    );
  }

  /**
   * The repo's proposals, for the scout of a repo it is related to
   * (`ProposalSource.requirementsDigest`): its own scout is shown the steps of its iteration under
   * way in the iteration's digest, which the related repo's scout is not, so they are listed here
   * as proposals like the others; those of the iterations that ended go as in `digest`. Throws
   * when the repo is not in backlog.repos of config.yaml.
   */
  async requirementsDigest(repo: Repo): Promise<string> {
    if (!this.cfg.master.backlog?.repos[repo.name]) throw notInBacklog(repo.name);
    // An iteration not passed leaves its steps listed as proposals of their own.
    const ended = this.localIterations(repo).filter(
      (it) => !ITERATION_OPEN_STATUSES.includes(it.status),
    );
    return localProposalDigest(
      this.deps.store.listProposals({ repoId: repo.id }),
      this.proposalRunOf,
      ended,
    );
  }

  /** The Run an accepted proposal became, for the digests; undefined once deleted. */
  private readonly proposalRunOf = (runId: string): ProposalRun | undefined => {
    try {
      return this.deps.store.getRun(runId);
    } catch (err) {
      if (err instanceof NotFoundError) return undefined;
      throw err;
    }
  };

  /**
   * Keep each proposal in the backlog; one within auto-accept is accepted at once while the work
   * switch is on and today's count and spend allow, the others stay pending (the next polls
   * accept those auto-accept takes once they may). A proposal whose Run could not be created
   * stays pending too, and the error is reported.
   */
  private async fileProposals(
    scout: Scout,
    repo: Repo,
    cfg: BacklogRepoConfig,
    proposals: ScoutProposal[],
  ): Promise<FiledProposals> {
    const store = this.deps.store;
    for (const p of proposals) {
      const row = store.createProposal({ ...p, repoId: repo.id, scoutId: scout.id });
      const local = { id: row.id, auto: false };
      p.local = local;
      if (
        store.working &&
        isAutoAcceptable(p, cfg.auto_accept) &&
        mayAutoAccept(store, repo, cfg)
      ) {
        try {
          this.acceptProposal(row, repo, cfg, true);
          local.auto = true;
        } catch (err) {
          this.report(err);
        }
      }
      // Keep what was filed so far even if the Master stops halfway.
      store.updateScout(scout.id, { proposals });
    }
    const filed = proposals.filter((p) => p.local);
    const auto = filed.filter((p) => p.local?.auto).length;
    return { created: filed.length, auto, pending: filed.length - auto };
  }

  // ---- status ------------------------------------------------------------------

  status(): BacklogStatus {
    const backlog = this.cfg.master.backlog;
    const store = this.deps.store;
    const repos = Object.entries(backlog?.repos ?? {}).map(([name, cfg]) => {
      const repo = store.findRepo(name);
      const problems = [...(this.cfg.errors[backlogConfigKey(name)] ?? [])];
      if (!repo) problems.push(notRegistered(name));
      return {
        ...this.deps.scouting.sourceStatus(name, cfg, repo, problems, this.scoutWaiting.get(name)),
        // An iteration waiting is one, its steps none.
        pendingProposals: repo
          ? store
              .listProposals({ repoId: repo.id, status: 'pending' })
              .filter((p) => p.iterationId === null).length +
            this.localIterations(repo, 'pending').length
          : 0,
        push: cfg.push,
        remote: cfg.remote,
        remoteSync: cfg.push ? this.remoteSync(repo, cfg) : null,
      };
    });
    return {
      enabled: backlog !== undefined,
      pollMinutes: this.pollMinutes,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      repos,
    };
  }

  /**
   * What was seen of the git remote of a repo with push (`RemoteState`, and the divergence not
   * merged yet from `RemoteMerges`): nothing yet when the repo is not registered, no round reached
   * the remote since the Master started, or what is kept is of another remote, path or target
   * branch, which the next round starts over.
   */
  private remoteSync(repo: Repo | undefined, cfg: BacklogRepoConfig): BacklogRemoteSync {
    const kept = repo ? this.keptRemote(repo, cfg) : undefined;
    const diverged = kept ? this.merges.pending(kept.repo.id) : undefined;
    return {
      lastPull: kept?.lastPull ?? null,
      lastPush: kept?.lastPush ?? null,
      diverged: diverged ?? null,
      error: kept?.error ?? null,
    };
  }
}
