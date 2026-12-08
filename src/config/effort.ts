// Helpers about an agent's effort, shared by the Master and the dashboard. Pure logic (src/i18n.ts
// and src/config/clis.ts only), so the dashboard's form follows the rules agents.yaml is loaded by.

import { t } from '../i18n.js';
import { cliTraits } from './clis.js';

/**
 * The efforts an agent's `effort` may name: Claude Code's --effort and Codex's
 * model_reasoning_effort, which have the same names.
 */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Whether a CLI argument sets the effort ("--effort" or "--effort=<e>"). */
export const isEffortArg = (arg: string): boolean =>
  arg === '--effort' || arg.startsWith('--effort=');

/**
 * The effort an agent runs with: its `effort` field, or a `--effort` left in `args`
 * (older configs). Undefined when neither is set, i.e. the CLI default.
 */
export function agentEffort(agent: {
  effort?: string;
  args: readonly string[];
}): string | undefined {
  if (agent.effort) return agent.effort;
  const i = agent.args.findIndex(isEffortArg);
  if (i < 0) return undefined;
  const arg = agent.args[i] as string;
  return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : agent.args[i + 1];
}

/**
 * Whether a CLI's effort is part of its model names (cursor-agent's grok-4.7-high, OpenCode's
 * provider/model#variant), so that an agent of it takes no `effort` field: one set there would be
 * ignored.
 */
export const effortInModelName = (cli: string): boolean => cliTraits(cli)?.effort === 'model';

/**
 * Why an agent of `cli` cannot set `effort`, in the language in use: the loading rules refuse such
 * an entry with it, and the dashboard's form says it where the field would be. Undefined when the
 * CLI takes the field, and for a CLI not described in `CLI_TRAITS`.
 */
export function effortFieldProblem(cli: string): string | undefined {
  const traits = cliTraits(cli);
  if (traits?.effort === 'model') {
    const example = traits.effortExample;
    return t({
      zh: `${cli} 的 effort 包含在模型名里（如 ${example}），请写进 model，不要配置 effort 字段`,
      en: `${cli}'s effort is part of the model name (e.g. ${example}): put it in model and do not set the effort field`,
    });
  }
  switch (traits?.effort) {
    case 'none':
      return t({
        zh: `${cli} 不能配置 effort，请去掉 effort 字段`,
        en: `${cli} does not take an effort: remove the effort field`,
      });
    default:
      return undefined;
  }
}
