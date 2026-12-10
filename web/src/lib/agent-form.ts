import type {
  AgentInput,
  AgentSaved,
  AgentScoutUse,
  AgentSummary,
  AgentTemplateUse,
  AgentUses,
  CliInfo,
  NewAgentInput,
} from '../../../src/api/types.js';
import { effortFieldProblem } from '../../../src/config/effort.js';
import {
  AGENT_DEFAULTS,
  type AgentLevel,
  type AgentPermission,
  agentIdProblem,
  agentSettingWarnings,
  REPO_WORKFLOWS_DIR,
} from '../../../src/config/flow.js';
import type { AgentConfig, AgentEntry, Effort } from '../../../src/config/schema.js';
import { join, t } from '../../../src/i18n.js';
import { cliCheckRow } from './agents.js';
import type { Tone } from './format.js';

// The form of the 「Agent」 page that adds an agent to agents.yaml or rewrites one, and the
// buttons of each agent that disable, enable and delete it: what the form starts from, which
// fields a CLI has, the request it sends (POST /api/agents, PUT /api/agents/:id), the problems it
// can tell before sending it, and what to show of the answer. The Master checks everything again.

/** An effort the form offers; '' is the CLI's own default (no `effort` written). */
export type FormEffort = '' | Effort;

/** The form's values, as its boxes hold them. */
export interface AgentForm {
  /** Only a new agent's; an agent's id is not changed. */
  id: string;
  cli: string;
  model: string;
  effort: FormEffort;
  tier: AgentLevel;
  cost: AgentLevel;
  /** Separated by commas. */
  tags: string;
  /** Not a box: kept as the entry has it, so that saving the form does not change it. */
  enabled: boolean;
  permission: AgentPermission;
  /** One argument a line. */
  args: string;
  /** USD per million tokens; both, or neither. */
  priceInput: string;
  priceOutput: string;
  timeoutMinutes: string;
}

/**
 * A new agent's form: the first CLI found on this machine (else the first the Master has), and
 * the defaults agents.yaml takes for what an entry leaves out.
 */
export function newAgentForm(clis: readonly CliInfo[]): AgentForm {
  const cli = clis.find((c) => c.found === true) ?? clis[0];
  return {
    id: '',
    cli: cli?.cli ?? '',
    model: '',
    effort: '',
    tier: AGENT_DEFAULTS.tier,
    cost: AGENT_DEFAULTS.cost,
    tags: '',
    enabled: AGENT_DEFAULTS.enabled,
    permission: AGENT_DEFAULTS.permission,
    args: '',
    priceInput: '',
    priceOutput: '',
    timeoutMinutes: '',
  };
}

/**
 * The form of an agents.yaml entry: what it is set to, the schema's defaults filled in. An entry
 * that does not match the schema has only its `cli`, `model` and `enabled` as written; the rest
 * starts from the defaults, the Master checking what is saved. Its `enabled` is the default
 * (true) when it is not written as true or false, so that saving such an entry enables it
 * (`unloadedEntryNote` says so).
 */
export function agentFormOf(entry: AgentEntry): AgentForm {
  const c = entry.config;
  const blank = newAgentForm([]);
  if (!c) {
    return {
      ...blank,
      id: entry.id,
      cli: entry.rawCli ?? '',
      model: entry.rawModel ?? '',
      enabled: entry.rawEnabled ?? blank.enabled,
    };
  }
  return {
    id: entry.id,
    cli: c.cli,
    model: c.model,
    effort: c.effort ?? '',
    tier: c.tier,
    cost: c.cost,
    tags: c.tags.join(', '),
    enabled: c.enabled,
    permission: c.permission,
    args: c.args.join('\n'),
    priceInput: c.price ? String(c.price.input) : '',
    priceOutput: c.price ? String(c.price.output) : '',
    timeoutMinutes: c.timeout_minutes === undefined ? '' : String(c.timeout_minutes),
  };
}

/**
 * What the form says of an entry that does not match the schema: what it starts from, and whether
 * the agent is enabled once saved. null for an entry that does.
 */
export function unloadedEntryNote(entry: AgentEntry): string | null {
  if (entry.config) return null;
  if (entry.rawEnabled === false) {
    return t({
      zh: '这一项现在加载不了，表单只认得出它的 cli、model 和 enabled: false，其余各项从默认值开始；保存会按表单整项改写它，它仍然停用。',
      en: 'This entry does not load now: the form can only tell its cli, model and enabled: false, and the rest starts from the defaults. Saving rewrites the whole entry as the form has it, and it stays disabled.',
    });
  }
  return t({
    zh: '这一项现在加载不了，表单只认得出它的 cli 和 model，其余各项从默认值开始；保存会按表单整项改写它，保存后它是启用的（没写 enabled: false 的，或者 enabled 写的不是 true、false 的，都按默认的启用）。',
    en: 'This entry does not load now: the form can only tell its cli and model, and the rest starts from the defaults. Saving rewrites the whole entry as the form has it, and enables it (an entry without enabled: false, or whose enabled is neither true nor false, takes the default: enabled).',
  });
}

/** What the form shows for the CLI chosen. */
export interface AgentFormFields {
  /**
   * Whether it has the effort box: not for a CLI that takes no effort in the field (it is part of
   * its model names, or it has none).
   */
  effort: boolean;
  /** Said where the effort box would be when there is none; null when there is one. */
  effortNote: string | null;
  /** What to know of the permission chosen with this CLI, as loading agents.yaml warns of it. */
  permissionNotes: string[];
}

export function agentFormFields(form: Pick<AgentForm, 'cli' | 'permission'>): AgentFormFields {
  const effortNote = effortFieldProblem(form.cli) ?? null;
  return {
    effort: effortNote === null,
    effortNote,
    permissionNotes: agentSettingWarnings(form),
  };
}

/** A CLI the form offers. */
export interface CliOption {
  cli: string;
  /** With what the check on this machine found and whether it runs read-only. */
  label: string;
  /** false only for the CLI the entry names already, which the Master has no adapter for. */
  supported: boolean;
}

/** Whether agents of a CLI can run read-only, in a few words. */
function readOnlyWords(readOnly: boolean): string {
  return readOnly
    ? t({ zh: '能以只读方式运行', en: 'can run read-only' })
    : t({ zh: '不能以只读方式运行', en: 'cannot run read-only' });
}

/**
 * The CLIs the Master has an adapter for, each with what the check on this machine found and
 * whether it runs read-only. `current`, the CLI the entry names, is offered too when it is none of
 * them, marked, so that the form shows what is set.
 */
export function cliOptions(clis: readonly CliInfo[], current?: string): CliOption[] {
  const options: CliOption[] = clis.map((c) => {
    const status = cliCheckRow(c).status.label;
    const readOnly = readOnlyWords(c.readOnly);
    return {
      cli: c.cli,
      label: t({
        zh: `${c.cli}（${status}，${readOnly}）`,
        en: `${c.cli} — ${status}, ${readOnly}`,
      }),
      supported: true,
    };
  });
  if (current && !clis.some((c) => c.cli === current)) {
    options.push({
      cli: current,
      label: t({
        zh: `${current}（Master 不支持）`,
        en: `${current} — not supported by the Master`,
      }),
      supported: false,
    });
  }
  return options;
}

/** What the form says under the CLI chosen. */
export interface CliChoiceNote {
  status: { label: string; tone: Tone };
  /** What to do when it cannot be used (install it, …); null when nothing is wrong. */
  note: string | null;
  /** Whether its agents can run read-only, and what that means for them. */
  readOnly: string;
}

/** null for a CLI the Master has no adapter for (`agentFormProblems` says so). */
export function cliChoiceNote(cli: string, clis: readonly CliInfo[]): CliChoiceNote | null {
  const info = clis.find((c) => c.cli === cli);
  if (!info) return null;
  const row = cliCheckRow(info);
  return {
    status: row.status,
    note: row.note,
    readOnly: info.readOnly
      ? t({
          zh: '能以只读方式运行：可以用来做需求评估、拆分任务和侦察。',
          en: 'Runs read-only: it can assess requirements, plan tasks and scout.',
        })
      : t({
          zh: '不能以只读方式运行：不能用来做需求评估、拆分任务和侦察。',
          en: 'Cannot run read-only: it cannot assess requirements, plan tasks or scout.',
        }),
  };
}

/** The tags of the box, separated by commas (Chinese ones too), blank ones dropped. */
function parseTags(text: string): string[] {
  return text
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The arguments of the box, one a line, blank lines dropped. */
function parseArgs(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A number box's value; null when it is empty, NaN when it is not a number. */
function parseNumber(text: string): number | null {
  const s = text.trim();
  return s === '' ? null : Number(s);
}

/** What `agentFormProblems` goes by besides the form. */
export interface AgentFormContext {
  isNew: boolean;
  /** The agents in agents.yaml, which a new one's id may not be. */
  ids: readonly string[];
  /** The CLIs the Master has an adapter for; undefined while it has not said them. */
  clis: readonly CliInfo[] | undefined;
}

/** A field the form cannot be sent without. */
export type RequiredAgentField = 'id' | 'cli' | 'model';

/** A problem of the form; `blank` when all it says is that this required field is empty. */
interface FormProblem {
  text: string;
  blank?: RequiredAgentField;
}

function formProblems(form: AgentForm, opts: AgentFormContext): FormProblem[] {
  const problems: FormProblem[] = [];
  const add = (text: string) => problems.push({ text });
  if (opts.isNew) {
    const id = form.id.trim();
    if (!id) problems.push({ text: t({ zh: '请填写 id', en: 'Fill in the id' }), blank: 'id' });
    else {
      const idProblem = agentIdProblem(id);
      if (idProblem) add(idProblem);
      else if (opts.ids.includes(id)) {
        add(
          t({
            zh: `agents.yaml 里已经有 ${id} 了（停用的、无效的也算）`,
            en: `agents.yaml already has ${id} (disabled and invalid ones count too)`,
          }),
        );
      }
    }
  }
  if (!form.cli) {
    problems.push({ text: t({ zh: '请选择 cli', en: 'Choose the cli' }), blank: 'cli' });
  } else if (opts.clis && !opts.clis.some((c) => c.cli === form.cli)) {
    add(
      t({
        zh: `Master 不支持 cli ${form.cli}，请从列表里另选一个`,
        en: `The Master does not support cli ${form.cli}; choose another from the list`,
      }),
    );
  }
  if (!form.model.trim()) {
    problems.push({ text: t({ zh: '请填写 model', en: 'Fill in the model' }), blank: 'model' });
  }
  const input = parseNumber(form.priceInput);
  const output = parseNumber(form.priceOutput);
  if (Number.isNaN(input) || Number.isNaN(output)) {
    add(t({ zh: 'price 要填数字', en: 'price takes numbers' }));
  } else if ((input === null) !== (output === null)) {
    add(
      t({
        zh: 'price 的输入和输出要么都填，要么都不填',
        en: "Fill in both price's input and output, or neither",
      }),
    );
  }
  if (Number.isNaN(parseNumber(form.timeoutMinutes))) {
    add(t({ zh: 'timeout_minutes 要填数字', en: 'timeout_minutes takes a number' }));
  }
  return problems;
}

/**
 * What keeps the form from being sent, in the language in use; empty when nothing does. The
 * Master checks the rest: the ranges of the numbers, effort with --effort in args, and the like.
 */
export function agentFormProblems(form: AgentForm, opts: AgentFormContext): string[] {
  return formProblems(form, opts).map((p) => p.text);
}

/** What the form shows of its problems (`agentFormShown`). */
export interface AgentFormShown {
  /** Told as problems, under the form. */
  problems: string[];
  /** Required fields still blank that were not changed yet: named in a hint, not as problems. */
  pending: RequiredAgentField[];
}

/**
 * What the form shows of `agentFormProblems`: a required field that is blank is told as a
 * problem only once it was changed (`touched`), so that a form just opened does not greet the
 * person with errors before they have typed anything; until then it is only named as still to be
 * filled in (`pendingHint`). The other problems are told at once. Whatever is shown, Save stays
 * disabled while `agentFormProblems` has anything.
 */
export function agentFormShown(
  form: AgentForm,
  opts: AgentFormContext & { touched: ReadonlySet<keyof AgentForm> },
): AgentFormShown {
  const shown: AgentFormShown = { problems: [], pending: [] };
  for (const problem of formProblems(form, opts)) {
    if (problem.blank && !opts.touched.has(problem.blank)) shown.pending.push(problem.blank);
    else shown.problems.push(problem.text);
  }
  return shown;
}

/** The hint by the Save button naming the required fields still to be filled in; null for none. */
export function pendingHint(fields: readonly RequiredAgentField[]): string | null {
  if (fields.length === 0) return null;
  const names = join(fields);
  return t({
    zh: `还没填：${names}，填好才能保存`,
    en: `Still to fill in before saving: ${names}`,
  });
}

/** An entry's settings, every field there; the defaults left out by `compactInput`. */
type FullInput = Omit<AgentConfig, 'id'>;

/**
 * The body of an entry with the fields that equal agents.yaml's defaults left out, so that the
 * Master does not write them into the file (it fills them in when they are not there). Neither is
 * `effort` for a CLI that takes none in the field (`effortFieldProblem`).
 */
function compactInput(full: FullInput): AgentInput {
  const input: AgentInput = { cli: full.cli, model: full.model };
  if (full.effort && !effortFieldProblem(full.cli)) input.effort = full.effort;
  if (full.tier !== AGENT_DEFAULTS.tier) input.tier = full.tier;
  if (full.cost !== AGENT_DEFAULTS.cost) input.cost = full.cost;
  if (full.tags.length > 0) input.tags = [...full.tags];
  if (full.enabled !== AGENT_DEFAULTS.enabled) input.enabled = full.enabled;
  if (full.permission !== AGENT_DEFAULTS.permission) input.permission = full.permission;
  if (full.args.length > 0) input.args = [...full.args];
  if (full.price) input.price = { input: full.price.input, output: full.price.output };
  if (full.timeout_minutes !== undefined) input.timeout_minutes = full.timeout_minutes;
  return input;
}

/**
 * The body of PUT /api/agents/:id for the form: the whole entry, as PUT rewrites it. Send it only
 * once `agentFormProblems` is empty.
 */
export function agentRequest(form: AgentForm): AgentInput {
  const input = parseNumber(form.priceInput);
  const output = parseNumber(form.priceOutput);
  const timeout = parseNumber(form.timeoutMinutes);
  return compactInput({
    cli: form.cli,
    model: form.model.trim(),
    effort: form.effort || undefined,
    tier: form.tier,
    cost: form.cost,
    tags: parseTags(form.tags),
    enabled: form.enabled,
    permission: form.permission,
    args: parseArgs(form.args),
    price: input !== null && output !== null ? { input, output } : undefined,
    timeout_minutes: timeout ?? undefined,
  });
}

/** The body of POST /api/agents for the form: its id and the entry. */
export function newAgentRequest(form: AgentForm): NewAgentInput {
  return { id: form.id.trim(), ...agentRequest(form) };
}

/** The buttons an agent's row has. */
export interface AgentRowActions {
  edit: boolean;
  /** Which way the enable switch goes; null when the row has none. */
  toggle: 'disable' | 'enable' | null;
  delete: boolean;
}

/**
 * An agent no longer in agents.yaml has none. One that does not load has no enable switch: its
 * entry is fixed in the form (or deleted), since its settings are not known to write back.
 */
export function agentRowActions(agent: Pick<AgentSummary, 'state' | 'entry'>): AgentRowActions {
  if (agent.state === 'removed' || !agent.entry)
    return { edit: false, toggle: null, delete: false };
  const toggle =
    agent.state === 'enabled' ? 'disable' : agent.state === 'disabled' ? 'enable' : null;
  return { edit: true, toggle: agent.entry.config ? toggle : null, delete: true };
}

/**
 * The body of PUT /api/agents/:id that disables or enables an agent: its whole entry as it is,
 * only `enabled` changed (PUT removes what the body leaves out). null for an entry that did not
 * load, whose settings are not known.
 */
export function agentToggleRequest(entry: AgentEntry, enabled: boolean): AgentInput | null {
  const c = entry.config;
  if (!c) return null;
  const { id: _id, ...full } = c;
  return compactInput({ ...full, enabled });
}

/** What an agent's button or the form did. */
export type AgentAction = 'created' | 'updated' | 'disabled' | 'enabled' | 'deleted';

/** What the page shows once agents.yaml is saved. */
export interface AgentSavedNote {
  message: string;
  /** The templates and requirements sources disabled with the agent, in the Master's language. */
  notice: string | null;
  /** What to know, in the Master's language, saved all the same. */
  warnings: string[];
}

export function agentSavedNote(action: AgentAction, id: string, saved: AgentSaved): AgentSavedNote {
  const message = (() => {
    switch (action) {
      case 'created':
        return t({ zh: `已新增 Agent ${id}`, en: `Added agent ${id}` });
      case 'updated':
        return t({ zh: `已保存 Agent ${id}`, en: `Saved agent ${id}` });
      case 'disabled':
        return t({ zh: `已停用 Agent ${id}`, en: `Disabled agent ${id}` });
      case 'enabled':
        return t({ zh: `已启用 Agent ${id}`, en: `Enabled agent ${id}` });
      case 'deleted':
        return t({ zh: `已删除 Agent ${id}`, en: `Deleted agent ${id}` });
    }
  })();
  // The Master's warnings say why a change saved is not in use yet.
  const suffix = saved.reloaded
    ? t({
        zh: '，agents.yaml 已改写并生效。',
        en: '; agents.yaml was rewritten and is in use.',
      })
    : t({
        zh: '，agents.yaml 已改写，但还没生效，见下面的警告。',
        en: '; agents.yaml was rewritten but is not in use yet: see the warnings below.',
      });
  return { message: message + suffix, notice: saved.notice, warnings: saved.warnings };
}

/** Where a template is kept: the home directory's workflows/, or the repo's own. */
function templatePath(use: AgentTemplateUse): string {
  return use.repo === null
    ? `workflows/${use.file}`
    : `${use.repo}:${REPO_WORKFLOWS_DIR}/${use.file}`;
}

function sourceName(source: AgentScoutUse['source']): string {
  switch (source) {
    case 'github':
      return 'GitHub';
    case 'gitlab':
      return 'GitLab';
    case 'gitea':
      return 'Gitea';
    case 'backlog':
      return t({ zh: '本地提案池', en: 'local backlog' });
  }
}

/** Where an agent is used, a line each, in the language in use. */
export function agentUsesLines(uses: AgentUses): string[] {
  const templates = uses.templates.map((u) => {
    const name = u.template ?? u.file;
    const stages = join(u.stages);
    return t({
      zh: `模板 ${name}（${templatePath(u)}）的阶段 ${stages}`,
      en: `Template ${name} (${templatePath(u)}): ${u.stages.length === 1 ? 'stage' : 'stages'} ${stages}`,
    });
  });
  const scouts = uses.scouts.map((u) =>
    u.fallback
      ? t({
          zh: `仓库 ${u.repo} 的侦察的后备 Agent（${sourceName(u.source)}）`,
          en: `A fallback agent of the scout of repo ${u.repo} (${sourceName(u.source)})`,
        })
      : t({
          zh: `仓库 ${u.repo} 的侦察（${sourceName(u.source)}）`,
          en: `The scout of repo ${u.repo} (${sourceName(u.source)})`,
        }),
  );
  return [...templates, ...scouts];
}

/** Why saving or deleting failed: a sentence, then the problems or the uses one by one. */
export interface AgentSaveFailure {
  error: string;
  problems: string[];
}

/**
 * `err`: what the request threw. A 400's ApiError carries the problems (in the Master's
 * language); a 409 refusing to delete carries where the agent is used, listed here in the
 * language in use. Anything else is its message.
 */
export function agentSaveFailure(err: unknown, id: string): AgentSaveFailure {
  const message = err instanceof Error ? err.message : String(err);
  const fields = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const problems = Array.isArray(fields.problems)
    ? fields.problems.filter((p): p is string => typeof p === 'string')
    : [];
  if (problems.length > 0) {
    return {
      error: t({
        zh: '设置有问题，agents.yaml 没有改动：',
        en: 'The settings have problems; agents.yaml was left as it was:',
      }),
      problems,
    };
  }
  const uses = fields.uses as AgentUses | null | undefined;
  const lines = uses ? agentUsesLines(uses) : [];
  if (lines.length > 0) {
    return {
      error: t({
        zh: `还有模板或侦察用着 ${id}，没有删除（agents.yaml 没有改动）。先让它们换用别的 Agent，或者只停用它：`,
        en: `Templates or scouts still use ${id}, so it was not deleted (agents.yaml was left as it was). Have them use another agent first, or only disable it:`,
      }),
      problems: lines,
    };
  }
  return { error: message, problems: [] };
}
