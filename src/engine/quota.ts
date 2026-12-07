// Whether an agent is out of quota or rate-limited across its Runs and scouts, and when its quota
// is expected back: for the engine, the scouts and the API to ask of an agent rather than of each
// Run or scout waiting for it. And the two global events that tell a human of one that holds work
// up: `agent.quota_exhausted` once it has been out AGENT_QUOTA_NOTIFY_AFTER_MS with Runs or scouts
// waiting for it, `agent.quota_restored` once it is back. The rules are in src/config/flow.ts
// (`agentQuotaLimit`, `quotaEventDue`); this reads what they go by from the store each time,
// nothing kept in memory, so a Master restart loses nothing and records nothing twice.

import {
  AGENT_QUOTA_NOTIFY_AFTER_MS,
  type AgentQuotaEvent,
  type AgentQuotaLimit,
  agentQuotaLimit,
  agentWaitEvent,
  attemptLimitEvent,
  limitedScout,
  type QuotaWaiting,
  quotaAnsweredAt,
  quotaEventDue,
  quotaLimitEventsFrom,
  quotaNotifyAt,
  quotaRestoredAt,
  quotaTold,
  type ScoutAgentState,
  scoutAgentOrder,
  scoutAgentsWait,
  scoutWaitingSince,
} from '../config/flow.js';
import type { ScoutConfig } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { EventRow, Repo } from '../store/types.js';

/** Nothing waiting: an answer of the API can end a time out of quota, never begin to tell one. */
const NOTHING_WAITING: QuotaWaiting = { runs: 0, scouts: 0, since: null };

export class AgentQuotas {
  constructor(
    private readonly store: Store,
    /** The engine's clock (tests set it). */
    private readonly now: () => number = Date.now,
    /** How long work waits for a quota before it is told (tests shorten it). */
    private readonly notifyAfterMs = AGENT_QUOTA_NOTIFY_AFTER_MS,
  ) {}

  /**
   * Whether `agentId` is out of quota or rate-limited now: since when, and when the quota is
   * expected back; null when it is not, as far as its latest attempts and scouts tell.
   */
  limit(agentId: string): AgentQuotaLimit | null {
    return this.read(agentId).limit;
  }

  /**
   * Record the event the quota of `agentId` is due (`quotaEventDue`), `waitingNow` telling the
   * work waiting for it now (only asked when the agent is out of quota, or was told to be); call
   * in a transaction. Returns when to look again (epoch ms): when `agent.quota_exhausted` will be
   * due if nothing changes meanwhile; null when it will not be.
   */
  settle(agentId: string, waitingNow: () => QuotaWaiting): number | null {
    // Neither out of quota nor told to be: nothing can be due, whatever waits.
    if (quotaTold(this.events(agentId)) === null && !this.read(agentId).limit) return null;
    const waiting = waitingNow();
    // At most twice: the end of a time out of quota that was not recorded yet, then a new one.
    for (let i = 0; i < 2; i++) {
      if (!this.record(agentId, waiting)) break;
    }
    const { limit } = this.read(agentId);
    const at = quotaNotifyAt(limit, this.events(agentId), waiting, this.notifyAfterMs);
    return at !== null && at > this.now() ? at : null;
  }

  /**
   * An attempt or a scout of `agentId` completed, as just recorded. Call in the transaction that
   * recorded it, so that the event goes with it: `agent.quota_restored` when that ended a time out
   * of quota a human was told of. Most completions end no such time, which its events tell without
   * reading the records.
   */
  answered(agentId: string): void {
    if (quotaTold(this.events(agentId)) === null) return;
    this.record(agentId, NOTHING_WAITING);
  }

  /**
   * How many registered repos' automatic scouts wait for the quota of `agentId` now: the repo
   * scouts by itself (`scoutOf` gives its scout settings, null when it does not), its newest scout
   * that counts (`limitedScout`) hit a limit, and the wait after it (`scoutAgentsWait`, with the
   * reset time its `scout.rate_limited` gives) has not ended and is for that agent: the newest
   * scout's, or with fallback agents, any of the repo's scout agents, all out of quota, it waits
   * for the first of. A repo whose scout can go on with a fallback agent waits for none.
   * `usable`: whether an agent can scout (enabled, of a CLI that runs read-only). `since`: when
   * the first of them began to wait (`scoutWaitingSince`), null when none does.
   */
  waitingScouts(
    agentId: string,
    scoutOf: (repo: Repo) => Pick<ScoutConfig, 'agent' | 'fallback_agents'> | null,
    usable: (agentId: string) => boolean,
  ): { count: number; since: number | null } {
    const now = this.now();
    // What the scout itself chooses its agent by (the Scouting's `agentState`).
    const state = (id: string): ScoutAgentState => {
      if (!usable(id)) return { usable: false, quotaUntil: null };
      const limit = this.limit(id);
      return { usable: true, quotaUntil: limit ? Date.parse(limit.until) : null };
    };
    let count = 0;
    let since: number | null = null;
    for (const repo of this.store.listRepos()) {
      const scoutCfg = scoutOf(repo);
      if (!scoutCfg) continue;
      const scouts = this.store.listScouts({ repoId: repo.id, limit: 200 });
      const limited = limitedScout(scouts);
      if (limited?.status !== 'rate_limited') continue;
      if (limited.agentId !== agentId && !scoutAgentOrder(scoutCfg).includes(agentId)) continue;
      const event = this.store
        .listEventsOfType('scout.rate_limited', limited.startedAt)
        .find((e) => e.data.scoutId === limited.id);
      const retryAt = event?.data.retryAt;
      const reset = typeof retryAt === 'string' ? Date.parse(retryAt) : Number.NaN;
      const wait = scoutAgentsWait(
        scouts,
        scoutCfg,
        state,
        Number.isNaN(reset) ? undefined : reset,
      );
      if (!wait || Date.parse(wait.until) <= now) continue;
      if (!(wait.agents ?? [limited.agentId]).includes(agentId)) continue;
      count++;
      const began = scoutWaitingSince(scouts);
      if (began !== null && !Number.isNaN(began)) {
        since = since === null ? began : Math.min(since, began);
      }
    }
    return { count, since };
  }

  /** Record the event due, if any; whether one was. */
  private record(agentId: string, waiting: QuotaWaiting): boolean {
    const { attempts, scouts, limit, answeredAt } = this.read(agentId);
    const events = this.events(agentId);
    const due = quotaEventDue(limit, answeredAt, events, waiting, this.now(), this.notifyAfterMs);
    if (due === 'agent.quota_exhausted' && limit) {
      this.store.event(null, due, {
        agentId,
        since: limit.since,
        until: limit.until,
        waitingRuns: waiting.runs,
        waitingScouts: waiting.scouts,
      });
      return true;
    }
    const since = quotaTold(events);
    if (due === 'agent.quota_restored' && since !== null) {
      this.store.event(null, due, {
        agentId,
        since,
        // When it was over: the end of the first attempt or scout that completed after.
        restoredAt: quotaRestoredAt(attempts, scouts, since),
      });
      return true;
    }
    return false;
  }

  /** The agent's records and its quota now, as agentQuotaLimit counts it. */
  private read(agentId: string) {
    const { attempts, scouts } = this.store.agentApiRecords(agentId);
    const answeredAt = quotaAnsweredAt(attempts, scouts);
    // Only limits after the latest attempt or scout that completed count, and their events are
    // recorded once they ended: an agent that hit none since needs no event read, and one that
    // did only those from the first of them on, however long its history.
    const from = quotaLimitEventsFrom(attempts, scouts);
    const scoutIds = new Set(scouts.map((s) => s.id));
    const events =
      from === null
        ? []
        : [
            ...this.store
              .listEventsOfType(agentWaitEvent('rate_limited'), from)
              .filter((e) => e.data.agentId === agentId && attemptLimitEvent(e)),
            // A task whose agent hit its limit and was handed to another one (`on_rate_limit:
            // switch_agent`) records when the agent it left is expected back there.
            ...this.store
              .listEventsOfType('task.agent_switched', from)
              .filter((e) => e.data.from === agentId && attemptLimitEvent(e)),
            ...this.store
              .listEventsOfType('scout.rate_limited', from)
              .filter((e) => typeof e.data.scoutId === 'string' && scoutIds.has(e.data.scoutId)),
          ].sort((x, y) => x.id - y.id);
    const limit = agentQuotaLimit(attempts, scouts, events, this.now());
    return { attempts, scouts, answeredAt, limit };
  }

  /** The agent's `agent.quota_exhausted` and `agent.quota_restored` events, in recorded order. */
  private events(agentId: string): EventRow[] {
    const types: AgentQuotaEvent[] = ['agent.quota_exhausted', 'agent.quota_restored'];
    return types
      .flatMap((type) => this.store.listGlobalEventsOfType(type))
      .filter((e) => e.data.agentId === agentId)
      .sort((a, b) => a.id - b.id);
  }
}
