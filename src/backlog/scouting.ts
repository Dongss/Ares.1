// The AI scout of a repo, whatever source its requirements come from: starting and running the
// scout's agent read-only, recording how it went, and when the automatic scout waits. Without an
// iteration under way the scout plans one; with one, it follows it (see keptReport). Where the
// proposals and iterations go, and what the prompt says of the requirements there are already,
// is up to the source (`ProposalSource`): GitHub issues (IssueBridge) or the local backlog.

import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { prepareAgentEnv } from '../adapters/process.js';
import {
  type AgentAdapter,
  type AgentExecution,
  type AgentResult,
  readOnlyClis,
} from '../adapters/types.js';
import type { ProposalSourceStatus } from '../api/types.js';
import {
  autoAcceptsL,
  DISK_HEALTH_EVENTS,
  hostTokenEnvNames,
  ITERATION_OPEN_STATUSES,
  type LowDisk,
  limitedScout,
  lowDisks,
  requirementSource,
  type ScoutAgentState,
  scoutAgentChoice,
  scoutAgentsWait,
  scoutBackoff,
  scoutFailureStreak,
  scoutStartAgent,
  scoutWaitKind,
  splitUnfinishedRuns,
  templateSplits,
} from '../config/flow.js';
import {
  findTemplate,
  type HomePaths,
  type LoadedConfig,
  scoutSnapshotsDir,
  scoutSnapshotsRoot,
} from '../config/load.js';
import type { AgentConfig, ProposalSourceConfig, ScoutConfig } from '../config/schema.js';
import { type Engine, estimateCost, InvalidStateError } from '../engine/engine.js';
import {
  type IterationUpdate,
  iterationDigest,
  keptReport,
  type PlannedIteration,
  type ProposalRun,
  parseScoutReport,
  relatedRunDigest,
  runDigest,
  type ScoutRelatedRepo,
  type ScoutRelatedRequirements,
  type ScoutSource,
  scoutPrompt,
  scoutReportJsonSchema,
} from '../github/scout.js';
import { join as joinList, t } from '../i18n.js';
import { NotFoundError, type Store } from '../store/store.js';
import type { Iteration, Repo, Scout, ScoutProposal } from '../store/types.js';
import { isMasterSource, type MasterOrigin } from '../upgrade/source.js';
import { lastUpgradeFailure, type UpgradeFailure } from '../upgrade/upgrader.js';
import { errorMessage, nowIso } from '../util.js';
import {
  addDetachedWorktree,
  commitTime,
  dropWorktree,
  pruneWorktrees,
  revParse,
} from '../workspace/git.js';
import {
  removeSnapshotDir,
  type SyncedSnapshot,
  snapshotReadme,
  syncRelatedSnapshots,
  type WantedSnapshot,
} from '../workspace/related.js';
import { autoAcceptedToday, overBudget, spentToday } from './guard.js';

/** Error of a scout cut short by the Master stopping. */
export const stoppedWhileScouting = () =>
  t({ zh: 'Master 在侦察过程中停止了', en: 'The Master stopped during the scout' });

/** Why a repo of config.yaml gets no requirements worked on: it is not on the dashboard. */
export const notRegistered = (name: string) =>
  t({
    zh: `仓库 ${name} 没有在看板上登记`,
    en: `Repo ${name} is not registered on the dashboard`,
  });

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-11-23 14:05", in the Master's local time. */
function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Error of a scout whose agent ran out of quota or was rate-limited, with when the quota is
 * expected back if the CLI said, and what the CLI said.
 */
export function scoutLimitedText(
  resetAt: number | undefined,
  cliError: string | undefined,
): string {
  const head =
    resetAt === undefined
      ? t({
          zh: '侦察的 Agent 额度用尽或被限流',
          en: "The scout's agent is out of quota or rate-limited",
        })
      : t({
          zh: `侦察的 Agent 额度用尽或被限流，预计 ${localTime(resetAt)} 恢复`,
          en: `The scout's agent is out of quota or rate-limited; the quota is expected back at ${localTime(resetAt)}`,
        });
  return cliError?.trim() ? t({ zh: `${head}：${cliError}`, en: `${head}: ${cliError}` }) : head;
}

/** Error of a scout whose agent could not reach its API and gave no error of its own. */
export const scoutUnreachableText = () =>
  t({ zh: '侦察的 Agent 连不上 API', en: "The scout's agent could not reach its API" });

/**
 * Why the automatic scout waits while disks are low (`low`, from `lowDisks`, the one found low
 * first first): 「磁盘空间偏低（~/.ares1 所在的磁盘只剩 1.20 GB），等空间恢复」, the room its
 * `master.disk_low` found left; with more disks low, how many besides.
 */
export function lowDiskScoutText(low: readonly Pick<LowDisk, 'path' | 'freeBytes'>[]): string {
  const [first] = low;
  if (!first) return '';
  const free = `${(first.freeBytes / 1024 ** 3).toFixed(2)} GB`;
  const others = low.length - 1;
  if (others === 0) {
    return t({
      zh: `磁盘空间偏低（${first.path} 所在的磁盘只剩 ${free}），等空间恢复`,
      en: `Low on disk space (only ${free} left on the disk of ${first.path}); waiting for room`,
    });
  }
  return t({
    zh: `磁盘空间偏低（${first.path} 所在的磁盘只剩 ${free}，还有 ${others} 个磁盘也偏低），等空间恢复`,
    en: `Low on disk space (only ${free} left on the disk of ${first.path}, and ${others} more ${others === 1 ? 'disk is' : 'disks are'} low); waiting for room`,
  });
}

/** Why an automatic scout does not start now; `until`: it may start after that time. */
export interface ScoutWait {
  reason: string;
  until?: string;
}

/** Of two waits, the one that ends later. */
export function laterWait(a: ScoutWait | null, b: (ScoutWait & { until: string }) | null) {
  if (!b) return a;
  return a?.until && Date.parse(a.until) >= Date.parse(b.until) ? a : b;
}

/**
 * Why the automatic scout waits for a human: 「有 2 条提案、1 个卡住的 Run 等你处理」. A part
 * that is 0 is left out.
 */
export function waitingForYouText(proposals: number, stuck: number): string {
  const p = `${proposals} proposal${proposals === 1 ? '' : 's'}`;
  const s = `${stuck} stuck Run${stuck === 1 ? '' : 's'}`;
  if (stuck === 0) return t({ zh: `有 ${proposals} 条提案等你处理`, en: `${p} waiting for you` });
  if (proposals === 0) {
    return t({ zh: `有 ${stuck} 个卡住的 Run 等你处理`, en: `${s} waiting for you` });
  }
  return t({
    zh: `有 ${proposals} 条提案、${stuck} 个卡住的 Run 等你处理`,
    en: `${p} and ${s} waiting for you`,
  });
}

/**
 * Why the automatic scout waits for work that goes on by itself: 「等 1 个未结束的 Run 做完，
 * 另外有 2 个 issue 在等重做」 (local proposals instead of issues in the local backlog). A part
 * that is 0 is left out; null when both are.
 */
export function busyText(
  moving: number,
  redo: number,
  source: ScoutSource = 'github',
): string | null {
  const runs = t({
    zh: `等 ${moving} 个未结束的 Run 做完`,
    en: `Waiting for ${moving} unfinished Run${moving === 1 ? '' : 's'} to finish`,
  });
  const issues =
    source === 'local'
      ? t({
          zh: `有 ${redo} 条提案在等重做`,
          en: `${redo} proposal${redo === 1 ? '' : 's'} waiting to be redone`,
        })
      : t({
          zh: `有 ${redo} 个 issue 在等重做`,
          en: `${redo} issue${redo === 1 ? '' : 's'} waiting to be redone`,
        });
  if (redo === 0) return moving === 0 ? null : runs;
  if (moving === 0) return issues;
  return t({ zh: `${runs}，另外${issues}`, en: `${runs}; ${issues}` });
}

/** What a source tells the scout's prompt of the requirements the repo has already. */
export interface KnownRequirements {
  /**
   * The requirements there are, so the scout does not propose them again, and the rejected
   * ones with their reasons as counterexamples (`issueDigest`, `localProposalDigest`).
   */
  issues: string;
  /**
   * "owner/name" of the repo on GitHub, which tells whether the repo is the Master's own source
   * (`isMasterSource`); null when it has none.
   */
  github: string | null;
}

/** What came of filing a scout's proposals. */
export interface FiledProposals {
  /** Proposals written out. */
  created: number;
  /** Of them, accepted without a human. */
  auto: number;
  /**
   * Of them, waiting for a human; an iteration the scout planned that waits for a human counts
   * as one more, accepted or turned down as a whole.
   */
  pending: number;
  /** The iteration the scout planned, once written out: `auto` when accepted without a human. */
  iteration?: FiledIteration;
}

/** An iteration a scout planned, written out by its source. */
export interface FiledIteration {
  /** `Iteration.id`. */
  id: string;
  /** Accepted without a human, within the repo's auto_accept as a whole (`iterationKind`). */
  auto: boolean;
}

/**
 * Where a repo's requirements come from, as the scout sees it: issues on GitHub, GitLab or Gitea,
 * or the local backlog. `C` is the repo's settings there.
 */
export interface ProposalSource<C extends ProposalSourceConfig> {
  /**
   * Which source it is, for what the scout's prompt says of proposals and requirements, and for
   * the scout's events: where the proposals left for a human are decided.
   */
  readonly kind: ScoutSource;
  /** Where the repo's settings are in config.yaml, for messages: `github.repos.<name>`. */
  configPath(name: string): string;
  /**
   * Minutes between the source's polls: the back-off after scouts that found nothing or failed
   * counts in them.
   */
  pollMinutes(): number;
  /**
   * Make the repo ready for a scout, before its record is created; returns the record's
   * `issuesRepo` ('' where the repo has none).
   */
  prepareScout(repo: Repo, cfg: C): Promise<string>;
  /** The requirements the repo has already, for the scout's prompt. */
  known(scout: Scout, repo: Repo, cfg: C): Promise<KnownRequirements>;
  /**
   * The requirements a repo of the source has already, as the scout of a repo it is related to
   * (`Repo.related`) is shown them, the repo scouted on its own source or another: the digest of
   * `known` without what only its own scout needs (no iteration of its own: the steps of one under
   * way are listed as requirements like the others; no search for older rejections). Only what
   * the Master trusts is in it, as in `known`. Throws when the repo is not the source's in
   * config.yaml or its requirements could not be read.
   */
  requirementsDigest?(repo: Repo): Promise<string>;
  /**
   * Write the scout's proposals out, accepting those the settings allow without a human, and
   * mark each one with where it went (`issue` or `local`) or why it could not (`error`). The
   * scout keeps them as they are once this returns.
   */
  file(scout: Scout, repo: Repo, cfg: C, proposals: ScoutProposal[]): Promise<FiledProposals>;
  /**
   * Write out the iteration the scout planned while the repo had none under way, with its steps,
   * accepting it as a whole if the settings allow; null when nothing was written out. A source
   * without it leaves planned iterations aside.
   */
  fileIteration?(
    scout: Scout,
    repo: Repo,
    cfg: C,
    iteration: PlannedIteration,
  ): Promise<FiledIteration | null>;
  /**
   * Change the plan of the repo's iteration under way (`iteration`, as it is once the scout
   * ended) as the scout says, the change checked against the plan the scout was shown
   * (`updateProblems`). Called only while it is still under way. A source without it leaves the
   * changes aside.
   */
  adjustIteration?(
    scout: Scout,
    repo: Repo,
    cfg: C,
    iteration: Iteration,
    update: IterationUpdate,
  ): Promise<void>;
  /** Called once the scout completed with its proposals filed. */
  completed?(repo: Repo, filed: FiledProposals): void;
  /**
   * How many proposals waiting for a human hold the automatic scout back (see
   * proposalsHoldingScout). `scouts`: the repo's, newest first.
   */
  holdingProposals(repo: Repo, cfg: C, scouts: Scout[]): Promise<number>;
  /**
   * How many of the repo's requirements wait to be redone that its Runs do not tell: the local
   * proposals whose failed Run is redone later (`proposalAwaitingRedo`). The automatic scout
   * waits for them as for the issues of failed Runs (splitUnfinishedRuns). A source without it
   * has none.
   */
  awaitingRedo?(repo: Repo): number;
}

/**
 * A related repo of the scouted repo (`Repo.related`) as its scout reads it: the read-only
 * snapshot of its target branch made for the scout, where it is and the commit it holds; or why
 * there is none this time.
 */
interface ScoutSnapshot {
  repo: Repo;
  snapshot: { path: string; commit: string } | { error: string };
}

/** A scout in progress: its agent once started, and the whole scout including the cleanup. */
interface ScoutEntry {
  scoutId: string;
  exec?: AgentExecution;
  done?: Promise<void>;
}

export interface ScoutingDeps {
  store: Store;
  engine: Engine;
  paths: HomePaths;
  config: () => LoadedConfig;
  adapters: Map<string, AgentAdapter>;
  /**
   * The install directory the Master runs from and its origin, to tell which repo is the
   * Master's own source; null when it does not run from one (then no repo is).
   */
  masterOrigin?: MasterOrigin | null;
  /**
   * The requirements a registered repo has already on its own source of requirements
   * (`requirementSource`: GitHub's, GitLab's or Gitea's issues, or the local backlog), whatever
   * the source of the repo scouted, for the scout of a repo it is related to (`Repo.related`),
   * so that the scout sees the rest of the project and does not propose what is being done there
   * already: the source's `requirementsDigest`, trusted authors only. null: the repo has no
   * source of requirements in config.yaml, so there are none to show. Throws (rejects) when they
   * could not be read; the scout goes on without them. Without it, no related repo's requirements
   * are shown.
   */
  relatedRequirements?: (repo: Repo) => Promise<string | null>;
}

/**
 * The scouts of every repo: at most one per repo at a time, each reading the repo's target
 * branch in a temporary worktree, and its related repos' in read-only snapshots, with its agent
 * read-only; an agent out of quota gives way to the repo's next scout agent (`fallback_agents`,
 * see scoutAgentChoice). The automatic scout waits while the repo has work that goes on by
 * itself, while the Master waits to upgrade, past the day's budget, within the set interval,
 * while it backs off after scouts that found nothing or failed, while its agent's quota is out or
 * its agent cannot reach its API, and while enough proposals and stuck Runs wait for a human.
 */
export class Scouting {
  private readonly scouting = new Map<string, ScoutEntry>();
  private stopping = false;
  /** Aborted as the Master stops: an export of a scout's snapshots stops with it. */
  private readonly stopped = new AbortController();

  constructor(private readonly deps: ScoutingDeps) {}

  private get cfg() {
    return this.deps.config();
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * Record the scouts a previous Master left running as interrupted, and delete the temporary
   * worktrees and snapshots of related repos it did not get to.
   */
  async start(): Promise<void> {
    for (const s of this.deps.store.listScouts({ limit: 1000 })) {
      if (s.status === 'running') {
        this.deps.store.updateScout(s.id, {
          status: 'interrupted',
          error: stoppedWhileScouting(),
          endedAt: nowIso(),
        });
      }
    }
    await this.removeLeftoverScoutDirs();
  }

  /**
   * Stop the scouts in progress; resolves once they recorded it and deleted their worktrees and
   * snapshots.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopped.abort();
    await Promise.all(
      [...this.scouting.values()].map(async (s) => {
        await s.exec?.stop();
        await s.done;
      }),
    );
  }

  /** Where a scout reads the repo: a temporary worktree, deleted when the scout ends. */
  private scoutDir(scoutId: string): string {
    return join(this.deps.paths.worktreesDir, 'scouts', scoutId);
  }

  /**
   * Remove the scout's snapshots of related repos (`prepareScoutSnapshots`), if it has any. One
   * that cannot be removed now is left for the next start's cleanup.
   */
  private async removeScoutSnapshots(scoutId: string): Promise<void> {
    const dir = scoutSnapshotsDir(this.deps.paths, scoutId);
    try {
      await removeSnapshotDir(dir);
    } catch (err) {
      console.warn(
        t({
          zh: `[侦察] 删除侦察的相关仓库快照 ${dir} 失败：${errorMessage(err)}`,
          en: `[scout] Could not remove the scout's snapshots of related repos ${dir}: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /**
   * Temporary worktrees and snapshots of related repos of scouts that a previous Master did not
   * get to delete. No scout runs yet, so every scout's snapshots there are left over.
   */
  private async removeLeftoverScoutDirs(): Promise<void> {
    const snapshots = scoutSnapshotsRoot(this.deps.paths);
    let entries: string[] = [];
    try {
      entries = readdirSync(snapshots);
    } catch {
      // no scout has had snapshots yet
    }
    for (const entry of entries) {
      // Read-only, which rmSync cannot remove: tried again at the next start if this fails too.
      await removeSnapshotDir(join(snapshots, entry)).catch(() => {});
    }
    let ids: string[];
    try {
      ids = readdirSync(join(this.deps.paths.worktreesDir, 'scouts'));
    } catch {
      return; // no scout has run yet
    }
    const repos = new Set<string>();
    for (const id of ids) {
      try {
        rmSync(this.scoutDir(id), { recursive: true, force: true });
      } catch {
        continue; // tried again at the next start
      }
      const repo = this.scoutRepo(id);
      // Without the scout's record the worktree may belong to any repo.
      const paths = repo ? [repo.path] : this.deps.store.listRepos().map((r) => r.path);
      for (const p of paths) repos.add(p);
    }
    // Git forgets the worktrees whose directory is gone.
    for (const repo of repos) await pruneWorktrees(repo);
  }

  private scoutRepo(scoutId: string): Repo | undefined {
    try {
      return this.deps.store.findRepo(this.deps.store.getScout(scoutId).repoId);
    } catch (err) {
      if (err instanceof NotFoundError) return undefined;
      throw err;
    }
  }

  // ---- state -----------------------------------------------------------------

  /** Some repo is being scouted (an upgrade waits for it). */
  get running(): boolean {
    return this.scouting.size > 0;
  }

  /** The repo is being scouted. */
  isScouting(repoId: string): boolean {
    return this.scouting.has(repoId);
  }

  /**
   * What the dashboard shows of a repo alike whatever its source: the template and `problems`,
   * the scout (`waiting`: why the automatic one did not start at the source's last poll), the
   * auto-accept settings with today's count, and today's spend against the budget. `repo`:
   * undefined when it is not registered on the dashboard.
   */
  sourceStatus(
    name: string,
    cfg: ProposalSourceConfig,
    repo: Repo | undefined,
    problems: string[],
    waiting: ScoutWait | null | undefined,
  ): ProposalSourceStatus {
    const store = this.deps.store;
    const last = repo ? store.listScouts({ repoId: repo.id, limit: 1 })[0] : undefined;
    const spent = repo ? spentToday(store, repo.id) : 0;
    const running = repo ? this.isScouting(repo.id) : false;
    const open = repo ? this.openIteration(repo.id) : null;
    return {
      name,
      template: cfg.template,
      problems,
      scout: cfg.scout
        ? {
            agent: cfg.scout.agent,
            fallbackAgents: cfg.scout.fallback_agents,
            fallback: last ? this.scoutFallback(last) : null,
            auto: cfg.scout.auto,
            intervalMinutes: cfg.scout.interval_minutes,
            maxProposals: cfg.scout.max_proposals,
            running,
            lastAt: last?.startedAt ?? null,
            waiting: running ? null : (waiting ?? null),
            openIteration: open ? { id: open.id, title: open.title } : null,
          }
        : null,
      autoAccept: {
        maxRisk: cfg.auto_accept.max_risk,
        maxSize: cfg.auto_accept.max_size,
        maxPerDay: cfg.auto_accept.max_per_day ?? null,
        usedToday: autoAcceptedToday(store, name),
      },
      autoMerge: cfg.auto_merge,
      budget: {
        dailyUsd: cfg.daily_budget_usd ?? null,
        spentToday: spent,
        reached: cfg.daily_budget_usd !== undefined && spent >= cfg.daily_budget_usd,
      },
      maxRunAttempts: cfg.max_run_attempts,
    };
  }

  // ---- the automatic scout -----------------------------------------------------

  /**
   * Why the automatic scout of the repo does not start now; null when it may. It scouts by
   * itself when there is nothing to do: the repo has no Run that goes on by itself and no
   * requirement waiting to be redone (see splitUnfinishedRuns), the proposals that hold it back
   * (`holdingProposals`) and the Runs stuck waiting for a human are fewer than max_proposals
   * together, no disk the Master writes to is low on room and the day's budget is not spent
   * (`autoScoutHeld`), the configured interval since the last scout has
   * passed, it is not backing off after scouts that found nothing or failed (see scoutBackoff:
   * the wait doubles with each such scout in a row, and ends once a scout files a proposal or the
   * target branch gets a new commit), and it is not waiting for the quota of an agent that ran
   * out of it (with fallback agents, of all of them), nor for the API of an agent that could not
   * reach it (see scoutAgentsWait).
   */
  async autoScoutWaiting<C extends ProposalSourceConfig>(
    source: ProposalSource<C>,
    repo: Repo,
    cfg: C,
  ): Promise<ScoutWait | null> {
    const scout = cfg.scout;
    if (!scout?.auto) {
      return {
        reason: t({ zh: '只在看板上手动触发', en: 'Only started from the dashboard' }),
      };
    }
    if (this.scouting.has(repo.id)) return { reason: t({ zh: '正在侦察', en: 'Scouting' }) };
    const store = this.deps.store;
    const runs = splitUnfinishedRuns(
      store.listRuns({ repoId: repo.id }),
      (id) => store.getStageRun(id).stageId,
    );
    const redo = runs.redo.length + (source.awaitingRedo?.(repo) ?? 0);
    const busy = busyText(runs.moving.length, redo, source.kind);
    if (busy) return { reason: busy };
    const held = this.autoScoutHeld(repo, cfg);
    if (held) return held;
    // The set interval, the back-off and the wait for the agent's quota or API all hold it; it
    // waits for the latest of them.
    const scouts = store.listScouts({ repoId: repo.id, limit: 200 });
    let wait: ScoutWait | null = null;
    // A scout whose agent hit a limit or could not reach its API did nothing, so it takes up no
    // interval.
    const last = scouts.find((s) => !scoutWaitKind(s.status));
    if (last && scout.interval_minutes > 0) {
      const next = Date.parse(last.startedAt) + scout.interval_minutes * 60_000;
      if (next > Date.now()) {
        wait = {
          reason: t({
            zh: '离上次侦察不到设定的间隔',
            en: 'Less than the set interval since the last scout',
          }),
          until: new Date(next).toISOString(),
        };
      }
    }
    wait = laterWait(wait, await this.scoutBackoffWait(repo, scouts, source.pollMinutes()));
    wait = laterWait(wait, this.scoutAgentWait(scouts, scout));
    if (wait) return wait;
    // Do not pile up work nobody has looked at: proposals and Runs stuck waiting for a human.
    const pending = await source.holdingProposals(repo, cfg, scouts);
    const stuck = runs.stuck.length;
    if (pending + stuck >= scout.max_proposals) {
      return { reason: waitingForYouText(pending, stuck) };
    }
    return null;
  }

  /**
   * What holds the automatic scout of the repo back now, whatever its Runs and scouts: the Master
   * waiting to upgrade, a disk the Master writes to low on room (`lowDisks`: its worktree, its log
   * and the Runs its proposals become would most likely fail for want of room, as queued Runs wait
   * for it), or today's automatic spending at its limit; null when none does. Asked before an
   * automatic scout starts (`autoScoutWaiting`) and before it goes on with a fallback agent
   * (`scoutWithFallbacks`). A scout started by hand is held by none of them.
   */
  private autoScoutHeld(repo: Repo, cfg: ProposalSourceConfig): ScoutWait | null {
    if (this.deps.engine.held) {
      return { reason: t({ zh: '等 Master 升级', en: 'Waiting for the Master to upgrade' }) };
    }
    const store = this.deps.store;
    const low = lowDisks(DISK_HEALTH_EVENTS.flatMap((type) => store.listGlobalEventsOfType(type)));
    if (low.length > 0) return { reason: lowDiskScoutText(low) };
    if (overBudget(this.deps.store, repo, cfg)) {
      return {
        reason: t({
          zh: '今天的自动花费已达上限',
          en: "Today's automatic spending reached its limit",
        }),
      };
    }
    return null;
  }

  /**
   * The wait for the quota after the scout's agent ran out of it or was rate-limited (with fallback
   * agents, until the first of them is back once every one is out), or for its API after it could
   * not reach it, if it holds the scout now (see scoutAgentsWait). `scouts`: the repo's, newest
   * first.
   */
  private scoutAgentWait(
    scouts: Scout[],
    scoutCfg: ScoutConfig,
  ): (ScoutWait & { until: string }) | null {
    const limited = limitedScout(scouts);
    if (!limited) return null;
    const resetAt = limited.status === 'rate_limited' ? this.scoutResetAt(limited) : undefined;
    const limit = scoutAgentsWait(scouts, scoutCfg, (id) => this.agentState(id), resetAt);
    if (!limit || Date.parse(limit.until) <= Date.now()) return null;
    const agents = limit.agents;
    return {
      reason:
        limit.kind === 'unreachable'
          ? t({
              zh: '侦察的 Agent 连不上 API，等它恢复',
              en: "The scout's agent could not reach its API; waiting for it to come back",
            })
          : agents
            ? t({
                zh: `侦察的 Agent（${joinList(agents)}）额度都用尽了，等最早恢复的那个`,
                en: `The scout's agents (${joinList(agents)}) are all out of quota; waiting for the first to come back`,
              })
            : t({
                zh: '侦察遇到额度用尽或限流，等额度恢复',
                en: 'The scout ran out of quota or was rate-limited; waiting for the quota to come back',
              }),
      until: limit.until,
    };
  }

  /**
   * What the choice of a scout's agent goes by (`scoutAgentChoice`): whether the agent can scout
   * (enabled, of a CLI that runs read-only), and when its quota is expected back while it is out
   * of it, across its Runs and scouts (the engine's `quotas`).
   */
  private agentState(agentId: string): ScoutAgentState {
    const usable = this.scoutRunner(agentId) !== null;
    const limit = usable ? this.deps.engine.quotas.limit(agentId) : null;
    return { usable, quotaUntil: limit ? Date.parse(limit.until) : null };
  }

  /** The agent and its adapter when it can scout: enabled, of a CLI that runs read-only. */
  private scoutRunner(agentId: string): { agent: AgentConfig; adapter: AgentAdapter } | null {
    const agent = this.cfg.agents.get(agentId);
    const adapter = agent ? this.deps.adapters.get(agent.cli) : undefined;
    return agent && adapter?.supportsReadOnly ? { agent, adapter } : null;
  }

  /**
   * The fallback agent the scout ran with, and the agents it switched from, as its `scout.started`
   * event records them; null when it ran with the repo's `scout.agent`.
   */
  private scoutFallback(scout: Scout): { agent: string; from: string[] } | null {
    const event = this.deps.store
      .listEventsOfType('scout.started', scout.startedAt)
      .find((e) => e.data.scoutId === scout.id);
    const from = event?.data.fallbackFrom;
    if (!Array.isArray(from) || from.length === 0) return null;
    return { agent: scout.agentId, from: from.filter((a): a is string => typeof a === 'string') };
  }

  /**
   * When the quota of the rate-limited scout's agent comes back (epoch ms), if the CLI said: from
   * the scout's `scout.rate_limited` event, so that the wait holds across Master restarts.
   */
  private scoutResetAt(scout: Scout): number | undefined {
    const event = this.deps.store
      .listEventsOfType('scout.rate_limited', scout.startedAt)
      .find((e) => e.data.scoutId === scout.id);
    const retryAt = event?.data.retryAt;
    const resetAt = typeof retryAt === 'string' ? Date.parse(retryAt) : Number.NaN;
    return Number.isNaN(resetAt) ? undefined : resetAt;
  }

  /**
   * The back-off after scouts that found nothing or failed, if it holds the scout now.
   * `scouts`: the repo's, newest first.
   */
  private async scoutBackoffWait(
    repo: Repo,
    scouts: Scout[],
    pollMinutes: number,
  ): Promise<(ScoutWait & { until: string }) | null> {
    const planned = this.iterationScouts(repo.id);
    let backoff = scoutBackoff(scouts, pollMinutes, undefined, planned);
    if (!backoff || Date.parse(backoff.until) <= Date.now()) return null;
    // Scouts that ran before the target branch's latest commit do not count: they did not see it.
    // When git cannot tell, the back-off stays as counted.
    const changedAt = await commitTime(repo.path, repo.targetBranch).catch(() => undefined);
    if (changedAt !== undefined) backoff = scoutBackoff(scouts, pollMinutes, changedAt, planned);
    if (!backoff || Date.parse(backoff.until) <= Date.now()) return null;
    const k = backoff.count;
    return {
      reason: t({
        zh: `最近 ${k} 次侦察没有找到需求或失败，退避中`,
        en:
          k === 1
            ? 'The last scout found nothing or failed; backing off'
            : `The last ${k} scouts found nothing or failed; backing off`,
      }),
      until: backoff.until,
    };
  }

  // ---- scouting ------------------------------------------------------------

  /**
   * Start a scout of the repo; it runs in the background. `goal`: the direction a human gave a
   * scout started by hand, trimmed, which it plans its iteration around; refused while the repo
   * has an iteration under way, when the scout plans none and only proposes problems.
   */
  async startScout<C extends ProposalSourceConfig>(
    source: ProposalSource<C>,
    repo: Repo,
    cfg: C,
    trigger: Scout['trigger'],
    goal?: string,
  ): Promise<Scout> {
    const name = repo.name;
    const scoutCfg = cfg.scout;
    if (!scoutCfg) {
      const path = `${source.configPath(name)}.scout`;
      throw new InvalidStateError(
        t({
          zh: `仓库 ${name} 没有配置侦察（${path}）`,
          en: `Repo ${name} has no scout configured (${path})`,
        }),
      );
    }
    if (this.scouting.has(repo.id)) {
      throw new InvalidStateError(
        t({ zh: `仓库 ${name} 正在侦察`, en: `Repo ${name} is being scouted already` }),
      );
    }
    const agent = this.cfg.agents.get(scoutCfg.agent);
    if (!agent) {
      throw new InvalidStateError(
        t({
          zh: `侦察用的 Agent ${scoutCfg.agent} 不存在或未启用`,
          en: `The scout's agent ${scoutCfg.agent} does not exist or is disabled`,
        }),
      );
    }
    const adapter = this.deps.adapters.get(agent.cli);
    if (!adapter?.supportsReadOnly) {
      const readOnly = joinList(readOnlyClis(this.deps.adapters.values()));
      throw new InvalidStateError(
        readOnly
          ? t({
              zh: `侦察要以只读方式运行，${agent.cli} 不支持，请换用 ${readOnly} 的 Agent`,
              en: `The scout runs read-only, which ${agent.cli} does not support; use an agent of ${readOnly}`,
            })
          : t({
              zh: `侦察要以只读方式运行，${agent.cli} 不支持，请换用支持只读的 CLI 的 Agent`,
              en: `The scout runs read-only, which ${agent.cli} does not support; use an agent of a CLI that supports read-only`,
            }),
      );
    }
    const open = goal ? this.openIteration(repo.id) : null;
    if (open) {
      throw new InvalidStateError(
        t({
          zh: `仓库 ${name} 有进行中的迭代「${open.title}」：迭代结束之前侦察不规划新的迭代，只提让系统停转的问题，方向无处可用。请等它完成或终止它，再带方向侦察；不带方向的侦察照常可以发起`,
          en: `Repo ${name} has an iteration under way, "${open.title}": until it is over, a scout plans no other iteration and only proposes problems that stop the system, so a direction has nothing to go into. Wait until it is done or cancel it, then scout with the direction; a scout without one can start as usual`,
        }),
      );
    }
    // With fallback agents, an agent known to be out of quota gives way to the next one.
    const start = scoutStartAgent(scoutCfg, (id) => this.agentState(id));
    const runner = this.scoutRunner(start.agentId) ?? { agent, adapter };
    this.scouting.set(repo.id, { scoutId: '' });
    try {
      const issuesRepo = await source.prepareScout(repo, cfg);
      const fallbackFrom = runner.agent.id === agent.id ? [] : start.fallbackFrom;
      const scout = this.createScout(repo, issuesRepo, trigger, goal ?? null, runner.agent, {
        fallbackFrom,
      });
      const entry: ScoutEntry = { scoutId: scout.id };
      this.scouting.set(repo.id, entry);
      entry.done = this.scoutWithFallbacks(source, scout, repo, cfg, runner.adapter, entry).finally(
        () => {
          this.scouting.delete(repo.id);
        },
      );
      return scout;
    } catch (err) {
      this.scouting.delete(repo.id);
      throw err;
    }
  }

  /**
   * Record a scout of the repo with `agent`, and its `scout.started` event, which names the agent
   * and, for a fallback agent, the agents the scout switched from, out of quota (`fallbackFrom`).
   */
  private createScout(
    repo: Repo,
    issuesRepo: string,
    trigger: Scout['trigger'],
    goal: string | null,
    agent: AgentConfig,
    { fallbackFrom }: { fallbackFrom: string[] },
  ): Scout {
    const store = this.deps.store;
    return store.tx(() => {
      const s = store.createScout({
        repoId: repo.id,
        issuesRepo,
        trigger,
        goal,
        agentId: agent.id,
        model: agent.model,
        logPath: '',
      });
      const logPath = join(this.deps.paths.logsDir, 'scouts', `${s.id}.jsonl`);
      store.event(null, 'scout.started', {
        scoutId: s.id,
        repo: repo.name,
        trigger,
        goal: s.goal,
        agent: agent.id,
        ...(fallbackFrom.length > 0 ? { fallbackFrom } : {}),
      });
      return store.updateScout(s.id, { logPath });
    });
  }

  /**
   * Run the scout; while its agent hits a limit, go on at once with the next of the repo's scout
   * agents that is usable and not out of quota (`scoutAgentChoice`), as a new scout with the same
   * trigger and direction, until one ends otherwise or none is left. Each scout keeps its own
   * record, so that each agent's quota is told by its own (`agentQuotaLimit`); the one that hit
   * the limit ends `rate_limited` as ever. The repo stays being scouted throughout (`entry`), so no
   * other scout of it starts in between. Without fallback agents, a limit ends it. An automatic
   * scout goes on only as a new automatic one would start: not once the work switch is off (the
   * sources start one only while it is on), the Master waits to upgrade, a disk is low on room or
   * today's automatic spending reached its limit (`autoScoutHeld`); it ends at the limit then, and
   * the automatic scout starts with the next agent once nothing holds it. A scout started by hand
   * is held by none of them when it starts, and goes on all the same.
   */
  private async scoutWithFallbacks<C extends ProposalSourceConfig>(
    source: ProposalSource<C>,
    first: Scout,
    repo: Repo,
    cfg: C,
    adapter: AgentAdapter,
    entry: ScoutEntry,
  ): Promise<void> {
    let scout = first;
    let runWith = adapter;
    const tried: string[] = [];
    while ((await this.runScout(source, scout, repo, cfg, runWith, entry)) === 'rate_limited') {
      tried.push(scout.agentId);
      // The order is the settings' the scout started with; whether each agent can take over is
      // told by the agents and quotas of now.
      const scoutCfg = cfg.scout;
      if (this.stopping || !scoutCfg) return;
      if (scout.trigger === 'auto') {
        if (!this.deps.store.working || this.autoScoutHeld(repo, cfg)) return;
      }
      const next = scoutAgentChoice(scoutCfg, (id) => this.agentState(id), tried);
      const runner = next.agentId === null ? null : this.scoutRunner(next.agentId);
      if (!runner) return;
      scout = this.createScout(repo, scout.issuesRepo, scout.trigger, scout.goal, runner.agent, {
        fallbackFrom: next.outOfQuota,
      });
      runWith = runner.adapter;
      entry.scoutId = scout.id;
      entry.exec = undefined;
    }
  }

  /**
   * The repo's iteration under way (pending, active or blocked), if any; a repo has at most one.
   */
  private openIteration(repoId: string): Iteration | null {
    const open = this.deps.store.listIterations({
      repoId,
      status: ITERATION_OPEN_STATUSES,
      limit: 1,
    });
    return open[0] ?? null;
  }

  /**
   * The scouts of the repo that wrote out an iteration, which found work though they may have
   * filed no proposal: on GitHub once its issue was created, in the local backlog once recorded.
   */
  private iterationScouts(repoId: string): Set<string> {
    const planned = new Set<string>();
    for (const it of this.deps.store.listIterations({ repoId })) {
      if (it.scoutId && (it.issue || it.source === 'local')) planned.add(it.scoutId);
    }
    return planned;
  }

  /** What the iteration's digest reads of a Run of its steps; undefined once it is gone. */
  private runOf(runId: string): ProposalRun | undefined {
    try {
      return this.deps.store.getRun(runId);
    } catch (err) {
      if (err instanceof NotFoundError) return undefined;
      throw err;
    }
  }

  /**
   * The Master's last failed upgrade if `repo` is the Master's own source, so that its scout
   * proposes fixing what the stable copy cannot build or start; null for every other repo.
   */
  private upgradeFailureFor(repo: Repo, github: string | null): UpgradeFailure | null {
    const failure = lastUpgradeFailure(this.deps.store);
    if (!failure) return null;
    const origin = this.deps.masterOrigin ?? null;
    return isMasterSource(origin, { path: repo.path, github }) ? failure : null;
  }

  /**
   * Run one scout with its agent (`scout.agentId`) and record how it ended; `rate_limited` when
   * its agent hit a limit (`scoutRateLimited`), so that the next agent may take over.
   */
  private async runScout<C extends ProposalSourceConfig>(
    source: ProposalSource<C>,
    scout: Scout,
    repo: Repo,
    cfg: C,
    adapter: AgentAdapter,
    entry: ScoutEntry,
  ): Promise<'rate_limited' | 'ended'> {
    const store = this.deps.store;
    const scoutCfg = cfg.scout;
    const agent = scoutCfg ? this.cfg.agents.get(scout.agentId) : undefined;
    let cost: number | null = null;
    let workdir: string | undefined;
    try {
      if (!scoutCfg || !agent) {
        throw new Error(
          t({
            zh: '侦察配置在启动后被移除了',
            en: 'The scout configuration was removed after the scout started',
          }),
        );
      }
      const known = await source.known(scout, repo, cfg);
      // With an iteration under way the scout follows it rather than planning another.
      const open = this.openIteration(repo.id);
      // Read the target branch as committed, like a Run does, not whatever the main worktree has
      // checked out or left uncommitted. A detached worktree creates no branch.
      workdir = this.scoutDir(scout.id);
      try {
        const base = await revParse(repo.path, repo.targetBranch);
        await addDetachedWorktree(repo.path, workdir, base);
      } catch (err) {
        throw new Error(
          t({
            zh: `在目标分支 ${repo.targetBranch} 上建侦察的临时工作目录失败：${errorMessage(err)}`,
            en: `Creating the scout's temporary workspace on the target branch ${repo.targetBranch} failed: ${errorMessage(err)}`,
          }),
        );
      }
      if (this.stopping) throw new Interrupted();
      const related = await this.prepareScoutSnapshots(scout, repo);
      const addDirs = related.flatMap((r) => ('path' in r.snapshot ? [r.snapshot.path] : []));
      const relatedRepos = await this.relatedRepos(related);
      if (this.stopping) throw new Interrupted();
      // A repo whose template is gone gets no Runs anyway; such a scout is told nothing splits.
      const template = findTemplate(this.cfg, repo.name, cfg.template)?.template;
      const prompt = scoutPrompt({
        repoName: repo.name,
        source: source.kind,
        max: scoutCfg.max_proposals,
        runs: runDigest(store, repo.id, this.cfg.master.concurrency.per_repo),
        issues: known.issues,
        splits: template ? templateSplits(template) : false,
        autoAcceptsL: autoAcceptsL(cfg.auto_accept),
        upgrade: this.upgradeFailureFor(repo, known.github),
        iteration: open ? iterationDigest(open, (id) => this.runOf(id)) : null,
        goal: scout.goal,
        // Without related repos, none: the prompt is as it was before there were any.
        related: relatedRepos,
      });
      const exec = adapter.start({
        workdir,
        prompt,
        model: agent.model,
        effort: agent.effort,
        permission: 'safe',
        readOnly: true,
        // Its CLI gets to read them as it takes directories outside its workdir (`extraDirs`).
        ...(addDirs.length > 0 ? { addDirs } : {}),
        outputSchema: scoutReportJsonSchema(),
        timeoutMs: (agent.timeout_minutes ?? this.cfg.master.defaults.timeout_minutes) * 60_000,
        extraArgs: agent.args,
        // Read-only, but it still must not get to what untrusted people wrote on a code host.
        env: prepareAgentEnv(
          this.deps.paths.agentGhConfigDir,
          {},
          { dropEnv: hostTokenEnvNames(this.cfg.master) },
        ),
        logPath: scout.logPath,
      });
      entry.exec = exec;
      const result = await exec.result;
      cost = result.costUsd ?? estimateCost(agent, result.usage) ?? null;
      store.updateScout(scout.id, { costUsd: cost });
      if (this.stopping) throw new Interrupted();
      if (result.status !== 'completed' && result.errorKind === 'rate_limited') {
        this.scoutRateLimited(scout, repo, result, cost);
        return 'rate_limited';
      }
      if (result.status !== 'completed' && result.errorKind === 'unreachable') {
        this.scoutUnreachable(scout, repo, result, cost);
        return 'ended';
      }
      if (result.status !== 'completed') {
        throw new Error(
          result.error ??
            t({
              zh: `侦察没有正常结束（${result.status}）`,
              en: `The scout did not end normally (${result.status})`,
            }),
        );
      }
      // Taken by the rules of what the scout was shown: with an iteration under way, only
      // problems and a change to its plan that fits it; without one, a new iteration, problems
      // and defects, and no change. A change that does not fit is dropped, not the scout: the
      // problems it found are filed all the same, and the event says why the change was not.
      const { report, updateProblems: dropped } = keptReport(
        parseScoutReport(result.structured, result.finalMessage),
        open,
        scoutCfg.max_proposals,
      );
      const proposals = report.proposals;
      // Kept before the proposals are filed, so that a scout cut short there still shows them.
      store.updateScout(scout.id, { gaps: report.gaps });
      let filed = await source.file(scout, repo, cfg, proposals);
      if (report.iteration && source.fileIteration) {
        const iteration = await source.fileIteration(scout, repo, cfg, report.iteration);
        // Accepted or turned down as a whole: one more for a human to decide while it waits.
        if (iteration) {
          filed = { ...filed, iteration, pending: filed.pending + (iteration.auto ? 0 : 1) };
        }
      }
      if (open && report.iterationUpdate && source.adjustIteration) {
        // Changed only while it is still under way: it may have ended while the scout ran.
        const current = this.openIteration(repo.id);
        if (current?.id === open.id) {
          await source.adjustIteration(scout, repo, cfg, current, report.iterationUpdate);
        }
      }
      const iteration = filed.iteration;
      store.tx(() => {
        store.updateScout(scout.id, { status: 'completed', proposals, endedAt: nowIso() });
        // The API answered: the end of an outage of the agent a human was told of.
        this.deps.engine.outages.answered(scout.agentId, 'scout');
        // And in full: the end of a time out of quota a human was told of.
        this.deps.engine.quotas.answered(scout.agentId);
        if (dropped.length > 0) {
          store.event(null, 'scout.update_dropped', {
            scoutId: scout.id,
            repo: repo.name,
            // In the Master's language, like the message of scout.failed.
            problems: dropped,
          });
        }
        store.event(null, 'scout.completed', {
          scoutId: scout.id,
          repo: repo.name,
          created: filed.created,
          auto: filed.auto,
          /** Proposals that wait for a human, an iteration waiting to be accepted included. */
          pending: filed.pending,
          // The iteration the scout planned, once written out.
          ...(iteration ? { iteration: { id: iteration.id, auto: iteration.auto } } : {}),
          // Decided on GitLab, Gitea or the dashboard rather than on GitHub (see noticeFor).
          ...(source.kind === 'gitlab' || source.kind === 'gitea' ? { platform: source.kind } : {}),
          ...(source.kind === 'local' ? { backlog: true } : {}),
        });
      });
      source.completed?.(repo, filed);
    } catch (err) {
      const interrupted = err instanceof Interrupted || this.stopping;
      store.tx(() => {
        store.updateScout(scout.id, {
          status: interrupted ? 'interrupted' : 'failed',
          error: interrupted ? stoppedWhileScouting() : errorMessage(err),
          costUsd: cost,
          endedAt: nowIso(),
        });
        store.event(null, 'scout.failed', {
          scoutId: scout.id,
          repo: repo.name,
          message: errorMessage(err),
          // The failures in a row so far, this one included, so that a scout that keeps failing
          // is notified (see noticeFor). A scout the Master cut short did not fail: no streak,
          // or it would repeat the count of the failures before it.
          ...(interrupted
            ? {}
            : {
                streak: scoutFailureStreak(store.listScouts({ repoId: repo.id, limit: 200 })),
              }),
        });
      });
    } finally {
      if (workdir) await dropWorktree(repo.path, workdir);
      await this.removeScoutSnapshots(scout.id);
    }
    return 'ended';
  }

  /**
   * The read-only snapshots of the repo's related repos still registered, for its scout to read,
   * in the order the repo lists them (`Repo.related`): each one's target branch as committed,
   * exported into the scout's own directory of snapshots (`scoutSnapshotsDir`), which goes when
   * the scout ends. A related repo whose target branch cannot be read or exported has no
   * snapshot, with why; the scout goes on without it. Without related repos, nothing: no
   * directory either. Throws `Interrupted` once the Master stops meanwhile.
   */
  private async prepareScoutSnapshots(scout: Scout, repo: Repo): Promise<ScoutSnapshot[]> {
    // Still registered: removing a repo takes it out of every repo's related repos anyway.
    const related = repo.related.flatMap((id) => {
      const rel = this.deps.store.findRepo(id);
      return rel && rel.id === id ? [rel] : [];
    });
    if (related.length === 0) return [];
    const wanted: WantedSnapshot[] = [];
    const unread = new Map<string, string>();
    for (const rel of related) {
      try {
        const commit = await revParse(rel.path, rel.targetBranch);
        wanted.push({ repoId: rel.id, name: rel.name, repoPath: rel.path, commit });
      } catch (err) {
        unread.set(rel.id, errorMessage(err));
      }
      if (this.stopping) throw new Interrupted();
    }
    // Only the related repos' git objects are read, without their merge locks, as a Run's round
    // does: a merge into one meanwhile leaves the scout the commit before it.
    let synced: SyncedSnapshot[];
    try {
      synced = await syncRelatedSnapshots(scoutSnapshotsDir(this.deps.paths, scout.id), wanted, {
        signal: this.stopped.signal,
      });
    } catch (err) {
      if (this.stopping) throw new Interrupted();
      // The scout's directory of snapshots itself could not be made or read: none this time.
      const error = errorMessage(err);
      synced = wanted.map((w) => ({ repoId: w.repoId, name: w.name, commit: w.commit, error }));
    }
    if (this.stopping) throw new Interrupted();
    const byRepo = new Map(synced.map((s) => [s.repoId, s]));
    return related.map((rel): ScoutSnapshot => {
      const s = byRepo.get(rel.id);
      if (s && s.error === undefined) {
        return { repo: rel, snapshot: { path: s.path, commit: s.commit } };
      }
      return { repo: rel, snapshot: { error: s?.error ?? unread.get(rel.id) ?? '' } };
    });
  }

  /**
   * What the scout's prompt says of each of the repo's related repos, in their order: its
   * snapshot (`prepareScoutSnapshots`) and the README there, the requirements it has already on
   * its own source of requirements (`requirementSource`, whichever the scouted repo's is), and
   * its recent Runs. Requirements that could not be read say why; the scout goes on without them.
   */
  private async relatedRepos(related: readonly ScoutSnapshot[]): Promise<ScoutRelatedRepo[]> {
    return Promise.all(
      related.map(async ({ repo: rel, snapshot }): Promise<ScoutRelatedRepo> => {
        const readme = 'path' in snapshot ? await snapshotReadme(snapshot.path) : null;
        return {
          name: rel.name,
          snapshot,
          readme,
          requirements: await this.relatedRequirements(rel),
          runs: relatedRunDigest(this.deps.store, rel.id),
        };
      }),
    );
  }

  /**
   * The requirements a related repo has already, as its own source gives them
   * (`ScoutingDeps.relatedRequirements`): none without a source in config.yaml, or without the
   * dependency; why not when they could not be read.
   */
  private async relatedRequirements(rel: Repo): Promise<ScoutRelatedRequirements> {
    const where = requirementSource(this.cfg.master, rel.name);
    const read = this.deps.relatedRequirements;
    if (where === null || !read) return { kind: 'none' };
    const source: ScoutSource = where === 'backlog' ? 'local' : where;
    try {
      const text = await read(rel);
      return text === null ? { kind: 'none' } : { kind: 'digest', source, text };
    } catch (err) {
      return { kind: 'failed', source, error: errorMessage(err) };
    }
  }

  /**
   * The scout's agent ran out of quota or was rate-limited. That passes on its own and says
   * nothing about the repo, so the scout has not failed and does not count toward the back-off;
   * the next of the repo's scout agents takes over if one can (`scoutWithFallbacks`), else the
   * automatic scout waits for the quota (see scoutAgentsWait). The CLI's reset time is in the
   * `scout.rate_limited` event, which the wait reads it from (`scoutResetAt`). A time out of quota
   * that lasts with work waiting for it, across the agent's scouts and Runs, is told to a human
   * once, and once more when it is over (the engine's `checkQuotas`).
   */
  private scoutRateLimited(
    scout: Scout,
    repo: Repo,
    result: AgentResult,
    cost: number | null,
  ): void {
    const parsed = result.retryAt ? Date.parse(result.retryAt) : Number.NaN;
    const resetAt = Number.isNaN(parsed) ? undefined : parsed;
    const store = this.deps.store;
    store.tx(() => {
      store.updateScout(scout.id, {
        status: 'rate_limited',
        error: scoutLimitedText(resetAt, result.error),
        costUsd: cost,
        endedAt: nowIso(),
      });
      // A limit is an answer of the API: it ends an outage of the agent a human was told of.
      this.deps.engine.outages.answered(scout.agentId, 'scout');
      store.event(null, 'scout.rate_limited', {
        scoutId: scout.id,
        repo: repo.name,
        // When the quota is expected back, if the CLI said.
        ...(resetAt === undefined ? {} : { retryAt: new Date(resetAt).toISOString() }),
      });
    });
    // The automatic scout waits for the quota now: told once the agent has been out of it long
    // enough.
    this.deps.engine.checkQuotas();
  }

  /**
   * The scout's agent could not reach its API: the network refused or dropped the request, or the
   * API was overloaded. Like a limit, that passes on its own and says nothing about the repo, so
   * the scout has not failed: it neither counts toward the back-off nor toward the failures in a
   * row a human is notified of (no `scout.failed`), and the automatic scout tries again with the
   * backoff of an unreachable API (see scoutLimitWait). The error is the CLI's own, as it said it.
   * An outage of the agent that lasts, across its scouts and Runs, is told to a human once, and
   * once more when it is over (the engine's `outages`).
   */
  private scoutUnreachable(
    scout: Scout,
    repo: Repo,
    result: AgentResult,
    cost: number | null,
  ): void {
    const error = result.error?.trim() ? result.error : scoutUnreachableText();
    const store = this.deps.store;
    store.tx(() => {
      store.updateScout(scout.id, {
        status: 'unreachable',
        error,
        costUsd: cost,
        endedAt: nowIso(),
      });
      store.event(null, 'scout.unreachable', {
        scoutId: scout.id,
        repo: repo.name,
        agentId: scout.agentId,
        error,
      });
      // Told once the agent's outage lasts, across its Runs and scouts.
      this.deps.engine.outages.unreachable(scout.agentId, 'scout');
    });
  }
}

class Interrupted extends Error {}
