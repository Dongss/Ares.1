import type { AgentState, AgentSummary, CliInfo } from '../../../src/api/types.js';
import { CLI_VERSION_TIMEOUT_MS } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { AgentLastError, EventRow } from '../../../src/store/types.js';
import { AGENT_STATE, agentRow } from './config.js';
import { formatRunCost, type Tone } from './format.js';
import { share } from './stats.js';

// The 「Agent」 page: every agent with what it did, from GET /api/agents.

/** Label and tone of an agent's state, in the language in use. */
export function agentStatus(state: AgentState): { label: string; tone: Tone } {
  if (state === 'removed') {
    return { label: t({ zh: '已不在配置中', en: 'No longer configured' }), tone: 'muted' };
  }
  return AGENT_STATE[state];
}

export interface AgentPageRow {
  id: string;
  state: AgentState;
  /** From agents.yaml; null when not given there, or when the agent is not there any more. */
  cli: string | null;
  model: string | null;
  /** null: the CLI default for a valid entry; unknown for an invalid or removed one. */
  effort: string | null;
  /** The effort is the CLI default (the entry is valid and sets none). */
  defaultEffort: boolean;
  /** Why the agent is not in use; null when it is. */
  reason: string | null;
  /** What to know about a valid agent, e.g. a setting its CLI cannot honor exactly. */
  warnings: string[];
  /** Executions in Runs, running ones included. */
  attempts: number;
  /** Passed / rework / error counts as "9 / 2 / 1"; null without executions. */
  outcomes: string | null;
  /** "Rework 17%, error 8%", of the executions that got an outcome; null if none did. */
  rates: string | null;
  /** "1 more stopped or interrupted"; null when there were none. */
  stopped: string | null;
  /** Cost of the executions in Runs (marked when some are unknown); null without any. */
  runCost: string | null;
  /** Cost of the scouts, likewise; null when the agent never scouted. */
  scoutCost: string | null;
  scouts: number;
  /** Both together. */
  totalCost: string;
  lastAt: string | null;
  lastError: (AgentLastError & { text: string }) | null;
}

/** Cost with unknown ones marked, as on Run cards (formatRunCost). */
const cost = (usd: number, unknown: number) => formatRunCost(usd, unknown > 0);

/** The latest of two ISO times, either possibly missing. */
const latest = (a: string | null, b: string | null): string | null =>
  a === null ? b : b === null ? a : a > b ? a : b;

/** An error excerpt on one line: blank space runs collapsed, "…" when it was cut. */
export function errorText(error: Pick<AgentLastError, 'message' | 'truncated'>): string {
  const text = error.message.replace(/\s+/g, ' ').trim();
  return error.truncated ? `${text}…` : text;
}

/**
 * "Rework 17%, error 8%": shares of the executions that got an outcome (passed, rework or agent
 * error); stopped and running ones have none and are left out. Null when none got one.
 */
export function outcomeRates(runs: AgentSummary['runs']): string | null {
  const decided = runs.passed + runs.rework + runs.agentError;
  if (decided === 0) return null;
  const rework = share(runs.rework, decided);
  const error = share(runs.agentError, decided);
  return t({ zh: `返工 ${rework}、出错 ${error}`, en: `Rework ${rework}, error ${error}` });
}

export function agentPageRow(agent: AgentSummary): AgentPageRow {
  const config = agent.entry ? agentRow(agent.entry) : null;
  const { runs, scouts } = agent;
  return {
    id: agent.id,
    state: agent.state,
    cli: config?.cli ?? null,
    model: config?.model ?? null,
    effort: config?.effort ?? null,
    defaultEffort: config !== null && config.state !== 'invalid' && config.effort === null,
    reason: config
      ? config.reason
      : t({
          zh: 'agents.yaml 中已经没有这一项，这里是它留下的记录',
          en: 'No longer in agents.yaml; this is the record it left behind',
        }),
    warnings: config?.warnings ?? [],
    attempts: runs.attempts,
    outcomes: runs.attempts > 0 ? `${runs.passed} / ${runs.rework} / ${runs.agentError}` : null,
    rates: outcomeRates(runs),
    stopped: runs.stopped > 0 ? stoppedText(runs.stopped) : null,
    runCost: runs.attempts > 0 ? cost(runs.costUsd, runs.costUnknown) : null,
    scoutCost: scouts.scouts > 0 ? cost(scouts.costUsd, scouts.costUnknown) : null,
    scouts: scouts.scouts,
    totalCost: cost(runs.costUsd + scouts.costUsd, runs.costUnknown + scouts.costUnknown),
    lastAt: latest(runs.lastAt, scouts.lastAt),
    lastError: runs.lastError ? { ...runs.lastError, text: errorText(runs.lastError) } : null,
  };
}

/** "1 more stopped or interrupted". */
function stoppedText(n: number): string {
  return t({
    zh: `另有 ${n} 次被停止或中断`,
    en: `${n} more ${n === 1 ? 'was' : 'were'} stopped or interrupted`,
  });
}

/** The totals row: every agent together. */
export function agentTotals(agents: AgentSummary[]): {
  attempts: number;
  scouts: number;
  runCost: string;
  scoutCost: string;
  totalCost: string;
} {
  let attempts = 0;
  let scouts = 0;
  let runsUsd = 0;
  let scoutsUsd = 0;
  let runsUnknown = 0;
  let scoutsUnknown = 0;
  for (const a of agents) {
    attempts += a.runs.attempts;
    scouts += a.scouts.scouts;
    runsUsd += a.runs.costUsd;
    scoutsUsd += a.scouts.costUsd;
    runsUnknown += a.runs.costUnknown;
    scoutsUnknown += a.scouts.costUnknown;
  }
  return {
    attempts,
    scouts,
    runCost: cost(runsUsd, runsUnknown),
    scoutCost: cost(scoutsUsd, scoutsUnknown),
    totalCost: cost(runsUsd + scoutsUsd, runsUnknown + scoutsUnknown),
  };
}

/**
 * Events after which the page reloads: an execution finished or got its outcome (outcomes are
 * recorded after the checks, with task / stage / block events), a scout ended, or agents.yaml
 * was reloaded or changed through the API (here or elsewhere).
 */
export function isAgentPageEvent(e: Pick<EventRow, 'type'>): boolean {
  return (
    /^(attempt|task|stage)\./.test(e.type) ||
    [
      'run.blocked',
      'run.status',
      'scout.completed',
      'scout.failed',
      'scout.rate_limited',
      'scout.unreachable',
      'config.reloaded',
      'agents.changed',
    ].includes(e.type)
  );
}

// ---- the CLIs on this machine (GET /api/config's `clis`) ------------------------------------

/** One row of the page's 「本机的 CLI」 table: a CLI and what the check on this machine found. */
export interface CliCheckRow {
  cli: string;
  status: { label: string; tone: Tone };
  /** The file found (the home directory as ~), else the executable looked for; null = none. */
  where: string | null;
  version: string | null;
  /** Whether its agents can run read-only, as assessments, task plans and scouts need. */
  readOnly: string;
  /** What to do about it when it cannot be used, or its version is unknown; null otherwise. */
  note: string | null;
}

/** What to do about a CLI that is not there, or cannot be executed. */
function installNote(cli: CliInfo): string {
  const bin = cli.bin ?? cli.cli;
  if (cli.problem === 'not_executable') {
    const path = cli.path ?? bin;
    return t({
      zh: `${path} 不能执行：给它加上执行权限，或在 config.yaml 的 bins 里写别的路径（键是 ${cli.cli}），改了 bins 要重启 Master。`,
      en: `${path} cannot be executed: make it executable, or write another path in config.yaml's bins (under ${cli.cli}); a change of bins needs a Master restart.`,
    });
  }
  return t({
    zh: `没找到 ${bin}：安装它，或在 config.yaml 的 bins 里写路径（键是 ${cli.cli}），改了 bins 要重启 Master。`,
    en: `${bin} was not found: install it, or write its path in config.yaml's bins (under ${cli.cli}); a change of bins needs a Master restart.`,
  });
}

/** The row of one CLI, in the language in use. */
export function cliCheckRow(cli: CliInfo): CliCheckRow {
  const row = {
    cli: cli.cli,
    where: cli.path ?? cli.bin,
    version: cli.version,
    readOnly: cli.readOnly ? t({ zh: '能', en: 'Yes' }) : t({ zh: '不能', en: 'No' }),
  };
  if (cli.bin === null) {
    return {
      ...row,
      status: { label: t({ zh: '不检查', en: 'Not checked' }), tone: 'muted' },
      note: t({
        zh: '它的适配器不启动可执行文件，没有可检查的。',
        en: 'Its adapter starts no executable, so there is nothing to check.',
      }),
    };
  }
  if (cli.found === null) {
    return {
      ...row,
      status: { label: t({ zh: '检查中…', en: 'Checking…' }), tone: 'active' },
      note: null,
    };
  }
  if (!cli.found) {
    const label =
      cli.problem === 'not_executable'
        ? t({ zh: '不能执行', en: 'Not executable' })
        : t({ zh: '没找到', en: 'Not found' });
    return { ...row, status: { label, tone: 'danger' }, note: installNote(cli) };
  }
  if (cli.problem === 'version_failed') {
    const seconds = CLI_VERSION_TIMEOUT_MS / 1000;
    return {
      ...row,
      status: {
        label: t({ zh: '找到了，读不到版本', en: 'Found, no version' }),
        tone: 'attention',
      },
      note: t({
        zh: `${cli.bin} --version 出错或超过 ${seconds} 秒没有结束，这个 CLI 可能没装好，Agent 用它时也可能出错。`,
        en: `${cli.bin} --version failed or did not end within ${seconds} seconds: the CLI may be broken, and so may the agents using it.`,
      }),
    };
  }
  return {
    ...row,
    status: { label: t({ zh: '找到了', en: 'Found' }), tone: 'success' },
    note: null,
  };
}

/** How often a page asks again while the Master checks the CLIs (`clisChecking`). */
export const CLI_CHECK_POLL_MS = 1000;

/** Whether a check of the CLIs is going on, so that the page asks again shortly. */
export function clisChecking(clis: readonly CliInfo[]): boolean {
  return clis.some((c) => c.checking);
}

/** When the last check of the CLIs ended (the latest of theirs); null before any has. */
export function clisCheckedAt(clis: readonly CliInfo[]): string | null {
  return clis.reduce<string | null>((at, c) => latest(at, c.checkedAt), null);
}

/**
 * The CLIs a page shows: `loaded`, from GET /api/config, or `answered`, what the last POST
 * /api/clis/refresh answered with, whichever check ended later, so that checking again needs no
 * second request. On a tie `loaded` wins: loaded after the answer, it may tell a check under way
 * since (each CLI keeps its last `checkedAt` while it is checked again).
 */
export function newerClis(
  loaded: CliInfo[] | undefined,
  answered: CliInfo[] | undefined,
): CliInfo[] | undefined {
  if (!answered) return loaded;
  if (!loaded) return answered;
  const answeredAt = clisCheckedAt(answered);
  const loadedAt = clisCheckedAt(loaded);
  if (answeredAt === null) return loaded;
  return loadedAt === null || answeredAt > loadedAt ? answered : loaded;
}

/**
 * The mark under an agent's state when its CLI is not on this machine, or cannot be executed:
 * its Runs would fail at once. null when it is there, not checked yet, or unknown to the Master.
 */
export function agentCliMissing(cli: string | null, clis: readonly CliInfo[]): string | null {
  const info = cli === null ? undefined : clis.find((c) => c.cli === cli);
  if (info?.found !== false) return null;
  return info.problem === 'not_executable'
    ? t({ zh: 'CLI 不能执行', en: 'CLI not executable' })
    : t({ zh: 'CLI 没装', en: 'CLI not installed' });
}
