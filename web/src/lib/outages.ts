import type { AgentOutageView } from '../../../src/api/types.js';
import { AGENT_UNREACHABLE_NOTIFY_AFTER_MS } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import { formatMinutes, formatSpan, formatTime } from './format.js';
import { agentWaitError, unreachableBackoffText } from './runs.js';

/** The Home page panel's title: the agents that cannot reach their API, counted. */
export function outagesTitle(count: number): string {
  return t({
    zh: count === 1 ? 'Agent 连不上 API' : `${count} 个 Agent 连不上 API`,
    en: count === 1 ? 'An agent cannot reach its API' : `${count} agents cannot reach their API`,
  });
}

/**
 * What the panel says of every outage: nobody needs to act, the Runs and scouts of the agent wait
 * for it in place and go on by themselves once it is over.
 */
export function outagesNote(): string {
  const backoff = unreachableBackoffText();
  return t({
    zh: `Agent 的请求没有到达它的 API（网络或地区被拒、连不上），或者 API 过载没有处理。相关的 Run 和侦察在原地等它恢复，按退避再试（${backoff}）：不算出错，不消耗重试和重做次数，不换 Agent，也不计入侦察找不到需求或失败时的退避。不用人处理，API 恢复后会自动接着做。`,
    en: `The agent's requests do not get to its API (refused for the network or region they come from, or the connection fails), or the API is too overloaded to handle them. The Runs and scouts that need it wait in place and try again ${backoff}. That is not an error: no retry or redo is used up, no other agent takes over, and it does not count toward the scout's backing off after scouts that found nothing or failed. Nobody needs to act; the work goes on by itself once the API answers.`,
  });
}

/** An outage's line: 「Agent coder 从 13:25 起连不上 API」. */
export function outageTitle(
  outage: Pick<AgentOutageView, 'agentId' | 'since'>,
  now = new Date(),
): string {
  const since = formatTime(outage.since, now);
  return t({
    zh: `Agent ${outage.agentId} 从 ${since} 起连不上 API`,
    en: `Agent ${outage.agentId} has not reached its API since ${since}`,
  });
}

/**
 * How long the outage has lasted, when the agent last failed to reach its API, and whether a human
 * was told (`notified`) or will be once it lasts AGENT_UNREACHABLE_NOTIFY_AFTER_MS.
 */
export function outageStatusText(
  outage: Pick<AgentOutageView, 'since' | 'lastAt' | 'notified'>,
  now = new Date(),
): string {
  const lasted = formatSpan(outage.since, null, now.getTime());
  const last = formatTime(outage.lastAt, now);
  const after = formatMinutes(AGENT_UNREACHABLE_NOTIFY_AFTER_MS / 60_000);
  return outage.notified
    ? t({
        zh: `已持续 ${lasted}，最后一次在 ${last} 连不上；已通知，恢复时会再通知一次`,
        en: `For ${lasted} now, the latest failure at ${last}; you were told, and will be again once it is over`,
      })
    : t({
        zh: `已持续 ${lasted}，最后一次在 ${last} 连不上；持续满 ${after}时通知一次`,
        en: `For ${lasted} now, the latest failure at ${last}; you will be told once it has lasted ${after}`,
      });
}

/** How many characters of the latest error the line under an outage shows. */
const ERROR_SUMMARY_WIDTH = 200;

/**
 * The latest error's summary, for the line under the outage: its first line with text, cut short
 * past ERROR_SUMMARY_WIDTH characters; `more` when the whole error (`outageError`) says more than
 * that. null when the CLI gave no error.
 */
export function outageErrorSummary(
  outage: Pick<AgentOutageView, 'lastError'>,
): { text: string; more: boolean } | null {
  const error = outageError(outage);
  if (!error) return null;
  const lines = error.split('\n').filter((line) => line.trim() !== '');
  const first = (lines[0] ?? '').trim();
  const cut = first.length > ERROR_SUMMARY_WIDTH;
  return {
    text: cut ? `${first.slice(0, ERROR_SUMMARY_WIDTH).trimEnd()}…` : first,
    more: cut || lines.length > 1,
  };
}

/**
 * The latest error as the CLI gave it, with terminal colors and lines a carriage return wrote over
 * taken out; null when it gave none.
 */
export function outageError(outage: Pick<AgentOutageView, 'lastError'>): string | null {
  return agentWaitError({ error: outage.lastError });
}

/**
 * Whether an event may begin or end an agent's outage, or tell of one: an attempt or a scout that
 * ended (could not reach the API, waits for its quota, got an answer) and the outage's own events.
 */
export function outagesOutdatedBy(type: string): boolean {
  return (
    type === 'agent.unreachable' ||
    type === 'agent.reachable' ||
    type === 'attempt.finished' ||
    type === 'task.unreachable' ||
    type === 'task.rate_limited' ||
    type.startsWith('scout.')
  );
}
