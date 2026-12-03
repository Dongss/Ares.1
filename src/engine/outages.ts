// An agent's outages (times it could not reach its API) across its Runs and scouts, and the two
// global events that tell a human of one: `agent.unreachable` once it has lasted
// AGENT_UNREACHABLE_NOTIFY_AFTER_MS, `agent.reachable` once it is over. The rules are in
// src/config/flow.ts (`agentOutage`, `outageEventDue`); this reads what they go by from the store
// each time, so a Master restart loses nothing and records nothing twice.

import {
  AGENT_UNREACHABLE_NOTIFY_AFTER_MS,
  type AgentOutage,
  type AgentOutageEvent,
  agentOutage,
  outageEventDue,
  outageTold,
} from '../config/flow.js';
import type { Store } from '../store/store.js';
import type { EventRow } from '../store/types.js';

/** Where the attempt or scout just recorded ran: in a Run, or as a scout. */
export type OutageScope = 'run' | 'scout';

export class AgentOutages {
  constructor(
    private readonly store: Store,
    /** How long an outage lasts before it is told (tests shorten it). */
    private readonly notifyAfterMs = AGENT_UNREACHABLE_NOTIFY_AFTER_MS,
  ) {}

  /**
   * An attempt or a scout of `agentId` could not reach its API, as just recorded (`scope`: which).
   * Call in the transaction that recorded it, so that the event goes with it: `agent.unreachable`
   * once the outage has lasted long enough and was not told yet.
   */
  unreachable(agentId: string, scope: OutageScope): void {
    this.settle(agentId, scope, this.events(agentId));
  }

  /**
   * An attempt or a scout of `agentId` got an answer from its API, as just recorded (`scope`:
   * which). Call in the transaction that recorded it: `agent.reachable` when that ended an outage
   * a human was told of. Most answers end no such outage, which its events tell without reading
   * the records.
   */
  answered(agentId: string, scope: OutageScope): void {
    const events = this.events(agentId);
    if (!outageTold(events)) return;
    this.settle(agentId, scope, events);
  }

  /**
   * The outage of `agentId` going on (`agentOutage` with no end yet), with whether a human was
   * told of it; null when it reaches its API, as far as its latest attempts and scouts tell.
   */
  ongoing(agentId: string): AgentOutage | null {
    const outage = this.latest(agentId, this.events(agentId));
    return outage && outage.endedAt === null ? outage : null;
  }

  /** Record the event the agent's latest outage is due, if any. */
  private settle(agentId: string, scope: OutageScope, events: EventRow[]): void {
    const outage = this.latest(agentId, events);
    const due = outageEventDue(outage, this.notifyAfterMs);
    if (!outage || !due) return;
    if (due === 'agent.unreachable') {
      this.store.event(null, due, {
        agentId,
        since: outage.since,
        // The CLI's error, as it said it: what tells a refused network from a provider down.
        error: outage.error,
        scope,
      });
      return;
    }
    this.store.event(null, due, {
      agentId,
      since: outage.since,
      // When it was over: the end of the first attempt or scout that got an answer again.
      reachableAt: outage.endedAt,
    });
  }

  /** The agent's latest outage (`events`: its outage events), from its attempts and scouts. */
  private latest(agentId: string, events: EventRow[]): AgentOutage | null {
    const { attempts, scouts } = this.store.agentApiRecords(agentId);
    return agentOutage(attempts, scouts, events);
  }

  /** The agent's `agent.unreachable` and `agent.reachable` events, in the order recorded. */
  private events(agentId: string): EventRow[] {
    const types: AgentOutageEvent[] = ['agent.unreachable', 'agent.reachable'];
    return types
      .flatMap((type) => this.store.listGlobalEventsOfType(type))
      .filter((e) => e.data.agentId === agentId)
      .sort((a, b) => a.id - b.id);
  }
}
