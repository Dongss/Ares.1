// Whether an agent is out of quota or rate-limited across its Runs and scouts, and when its quota
// is expected back: for the engine, the scouts and the API to ask of an agent rather than of each
// Run or scout waiting for it. The rule is in src/config/flow.ts (`agentQuotaLimit`); this reads
// what it goes by from the store each time, nothing kept in memory, so a Master restart loses
// nothing.

import {
  type AgentQuotaLimit,
  agentQuotaLimit,
  agentWaitEvent,
  quotaAnsweredAt,
} from '../config/flow.js';
import type { Store } from '../store/store.js';

export class AgentQuotas {
  constructor(
    private readonly store: Store,
    /** The engine's clock (tests set it). */
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Whether `agentId` is out of quota or rate-limited now: since when, and when the quota is
   * expected back; null when it is not, as far as its latest attempts and scouts tell.
   */
  limit(agentId: string): AgentQuotaLimit | null {
    const { attempts, scouts } = this.store.agentApiRecords(agentId);
    // Only limits after the latest attempt or scout that completed count, and their events are
    // recorded after them.
    const answeredAt = quotaAnsweredAt(attempts, scouts);
    const from = Number.isFinite(answeredAt) ? new Date(answeredAt).toISOString() : '';
    const events = [
      ...this.store
        .listEventsOfType(agentWaitEvent('rate_limited'), from)
        .filter((e) => e.data.agentId === agentId),
      ...this.store.listEventsOfType('scout.rate_limited', from),
    ];
    return agentQuotaLimit(attempts, scouts, events, this.now());
  }
}
