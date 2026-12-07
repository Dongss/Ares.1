import type { AgentSummary, AgentTrialKind, AgentTrialResult } from '../../../src/api/types.js';
import { AGENT_TRIAL_TIMEOUT_MS } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import { formatCost, formatDuration, formatMinutes, type Tone } from './format.js';

// Trial runs of an agent on the 「Agent」 page (POST /api/agents/:id/trial): which agents can be
// tried, and how a trial went, with what to do about a failure.

/** How long a trial may take, in words: "3 分钟" / "3 minutes". */
export function trialTimeLimit(): string {
  return formatMinutes(AGENT_TRIAL_TIMEOUT_MS / 60_000);
}

/**
 * Each way a trial can fail, in the language in use when read: a short label, and what a human
 * does about it.
 */
export const AGENT_TRIAL_KIND: Record<
  AgentTrialKind,
  { readonly label: string; readonly advice: string }
> = {
  not_installed: {
    get label() {
      return t({ zh: '没有安装 CLI', en: 'CLI not installed' });
    },
    get advice() {
      return t({
        zh: '安装这个 CLI，或者在 config.yaml 的 bins 里写对它的可执行文件。',
        en: "Install the CLI, or point config.yaml's bins at its executable.",
      });
    },
  },
  auth: {
    get label() {
      return t({ zh: '没有登录或没有权限', en: 'Not logged in or not allowed' });
    },
    get advice() {
      return t({
        zh: '在本机用这个 CLI 登录，或者检查 API key 和账号的权限。',
        en: "Log in with the CLI on this machine, or check the API key and the account's permissions.",
      });
    },
  },
  rate_limited: {
    get label() {
      return t({ zh: '额度用完或被限流', en: 'Out of quota or rate-limited' });
    },
    get advice() {
      return t({
        zh: '等额度恢复，或者换一个 Agent。',
        en: 'Wait for the quota to come back, or use another agent.',
      });
    },
  },
  unreachable: {
    get label() {
      return t({ zh: '连不上 API', en: 'Cannot reach the API' });
    },
    get advice() {
      return t({
        zh: '检查网络、代理，以及所在地区是否被拦。',
        en: 'Check the network and the proxy, and whether your region is blocked.',
      });
    },
  },
  timeout: {
    get label() {
      return t({ zh: '超时', en: 'Timed out' });
    },
    get advice() {
      const limit = trialTimeLimit();
      return t({
        zh: `${limit}内没有答完，检查网络或模型名。`,
        en: `No answer within ${limit}: check the network or the model name.`,
      });
    },
  },
  failed: {
    get label() {
      return t({ zh: '其他错误', en: 'Another error' });
    },
    get advice() {
      return t({ zh: '看错误信息找原因。', en: 'See the error message for why.' });
    },
  },
};

/**
 * Whether the agent can be tried: an entry of agents.yaml that is enabled (the Master refuses a
 * disabled or invalid one, and an agent no longer configured has nothing to run).
 */
export function agentTrialable(agent: Pick<AgentSummary, 'state' | 'entry'>): boolean {
  return agent.state === 'enabled' && agent.entry !== null;
}

/** What the page shows of a trial that is over. */
export interface AgentTrialSummary {
  /** Succeeded or failed. */
  status: { label: string; tone: Tone };
  /** "用时 12 秒" / "Took 12s". */
  duration: string;
  /** "费用 $0.0123" / "Cost $0.0123"; unknown when the CLI reported none and no price tells. */
  cost: string;
  /** "模型 claude-sonnet-4" / "Model claude-sonnet-4"; null when nothing was started. */
  model: string | null;
  /** Why it failed and what to do; null when it succeeded. */
  kind: { kind: AgentTrialKind; label: string; advice: string } | null;
  /** The CLI's error or what went wrong, as the Master sent it; null without one. */
  message: string | null;
}

/** The cost of a trial: as reported or estimated, $0 when its CLI was never started, else unknown. */
export function trialCostText(costUsd: number | null | undefined, kind: unknown): string {
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) return formatCost(costUsd);
  // Nothing ran, so nothing was spent.
  if (kind === 'not_installed') return formatCost(0);
  return t({ zh: '未知', en: 'unknown' });
}

/** How a trial went, in the language in use. */
export function agentTrialSummary(result: AgentTrialResult): AgentTrialSummary {
  const kind = result.ok ? null : (result.kind ?? 'failed');
  const cost = trialCostText(result.costUsd, kind);
  return {
    status: result.ok
      ? { label: t({ zh: '成功', en: 'Succeeded' }), tone: 'success' }
      : { label: t({ zh: '失败', en: 'Failed' }), tone: 'danger' },
    duration: t({
      zh: `用时 ${formatDuration(result.durationMs)}`,
      en: `Took ${formatDuration(result.durationMs)}`,
    }),
    cost: t({ zh: `费用 ${cost}`, en: `Cost ${cost}` }),
    model: result.model ? t({ zh: `模型 ${result.model}`, en: `Model ${result.model}` }) : null,
    kind: kind ? { kind, ...trialKindText(kind) } : null,
    message: result.message?.trim() || null,
  };
}

/** The label and advice of `kind`, read now. */
function trialKindText(kind: AgentTrialKind): { label: string; advice: string } {
  const { label, advice } = AGENT_TRIAL_KIND[kind];
  return { label, advice };
}

/** Whether `v` is a kind of failure a trial can have. */
export function isAgentTrialKind(v: unknown): v is AgentTrialKind {
  return typeof v === 'string' && Object.hasOwn(AGENT_TRIAL_KIND, v);
}

/**
 * Where each agent's trial on the page stands: under way, over (how it went), or the request
 * failed (refused with a 409 or 404, or the Master could not be reached), with why.
 */
export type AgentTrialState =
  | { status: 'running' }
  | { status: 'done'; result: AgentTrialResult }
  | { status: 'error'; error: string };

/** `trials` with agent `id`'s trial at `state`; undefined forgets it (dismissed). */
export function withAgentTrial(
  trials: Readonly<Record<string, AgentTrialState>>,
  id: string,
  state: AgentTrialState | undefined,
): Record<string, AgentTrialState> {
  const next = { ...trials };
  if (state) next[id] = state;
  else delete next[id];
  return next;
}
