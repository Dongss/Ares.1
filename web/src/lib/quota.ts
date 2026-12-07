import type { AgentQuotaView, AgentSummary } from '../../../src/api/types.js';
import { RATE_LIMIT_WAIT } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { EventRow } from '../../../src/store/types.js';
import { formatClock, formatMinutes } from './format.js';

// Agents out of quota or rate-limited (GET /api/agents' `quota`): the line on the Agent page and
// the Home page panel.

/** Whether the agent is still out of quota at `now`: its quota is not expected back yet. */
export function quotaOut(quota: AgentQuotaView | null, now = new Date()): quota is AgentQuotaView {
  return quota !== null && Date.parse(quota.until) > now.getTime();
}

/**
 * The Agent page's line for an agent out of quota: 「额度用尽（从 13:25 起），预计 15:01 恢复」,
 * with the date for a time of another day. null when it is not, or its quota is back by now.
 */
export function agentQuotaText(quota: AgentQuotaView | null, now = new Date()): string | null {
  if (!quotaOut(quota, now)) return null;
  const since = formatClock(quota.since, now);
  const until = formatClock(quota.until, now);
  return t({
    zh: `额度用尽（从 ${since} 起），预计 ${until} 恢复`,
    en: `Out of quota since ${since}; expected back at ${until}`,
  });
}

/** An agent out of quota, as the Home page lists it. */
export interface QuotaRow {
  agentId: string;
  quota: AgentQuotaView;
}

/**
 * The agents out of quota at `now`, the longest first (then by id). An agent no longer in
 * agents.yaml has none.
 */
export function agentsOutOfQuota(
  agents: readonly Pick<AgentSummary, 'id' | 'quota'>[],
  now = new Date(),
): QuotaRow[] {
  return agents
    .flatMap((a) => (quotaOut(a.quota, now) ? [{ agentId: a.id, quota: a.quota }] : []))
    .sort(
      (a, b) => a.quota.since.localeCompare(b.quota.since) || a.agentId.localeCompare(b.agentId),
    );
}

/** The Home page panel's title: the agents out of quota, counted. */
export function quotasTitle(count: number): string {
  return t({
    zh: count === 1 ? 'Agent 额度用尽' : `${count} 个 Agent 额度用尽`,
    en: count === 1 ? 'An agent is out of quota' : `${count} agents are out of quota`,
  });
}

/** One agent's line in the panel: 「Agent coder 额度用尽（从 13:25 起），预计 15:01 恢复」. */
export function quotaTitle(row: QuotaRow, now = new Date()): string {
  const since = formatClock(row.quota.since, now);
  const until = formatClock(row.quota.until, now);
  return t({
    zh: `Agent ${row.agentId} 额度用尽（从 ${since} 起），预计 ${until} 恢复`,
    en: `Agent ${row.agentId} has been out of quota since ${since}; expected back at ${until}`,
  });
}

/**
 * What the panel says of every agent out of quota: nobody needs to act, the Runs and scouts of
 * the agent wait for it in place (or, where the template says so, go on with another agent) and
 * go on by themselves once it is back.
 */
export function quotasNote(): string {
  const margin = formatMinutes(RATE_LIMIT_WAIT.marginMs / 60_000);
  return t({
    zh: `Agent 的额度用尽或被限流。用它的 Run 和侦察在原地等，到预计恢复的时间再试，在那之前不再启动它；模板设了 on_rate_limit: switch_agent 的阶段先换到额度还在的 Agent 接着做，没有可换的才等。不算出错，不消耗重试和重做次数，也不计入侦察找不到需求或失败时的退避；挑 Agent 时也先跳过它。预计时间是 CLI 给的重置时间再加 ${margin}，CLI 没给时按退避估计；之后它有一次执行或侦察正常结束，就算恢复了。不用人处理，额度恢复后会自动接着做。`,
    en: `The agent is out of quota or rate-limited. The Runs and scouts that need it wait in place and try again when it is expected back, not starting it before then; stages whose template sets on_rate_limit: switch_agent go on with another agent that has quota, and wait only when there is none. That is not an error: no retry or redo is used up, and it does not count toward the scout's backing off after scouts that found nothing or failed; picking an agent passes it over too. It is expected back ${margin} after the reset time the CLI gave, or after a backoff when it gave none, and counts as back once one of the agent's executions or scouts ends normally. Nobody needs to act; the work goes on by itself once the quota is back.`,
  });
}

/**
 * Whether an event may begin or end an agent's quota running out: an attempt or a scout that
 * ended (hit a limit, or completed; a task that left its agent for its quota records when that
 * agent is expected back with the switch), or agents.yaml changed.
 */
export function quotasOutdatedBy(e: Pick<EventRow, 'type'>): boolean {
  return (
    e.type === 'attempt.finished' ||
    e.type === 'task.rate_limited' ||
    e.type === 'task.agent_switched' ||
    e.type.startsWith('scout.') ||
    e.type === 'config.reloaded' ||
    e.type === 'agents.changed'
  );
}
