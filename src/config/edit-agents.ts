// Adding, rewriting and removing an agent in the text of agents.yaml, for the API (POST /api/agents,
// PUT and DELETE /api/agents/:id): the entry under `agents`, the bodies of the requests that ask
// for it, and where the configuration uses an agent.
//
// As with config.yaml (`edit.ts`), the file is the user's as much as the API's: the other agents,
// every comment and the lines the edit does not touch stay as written, and an entry rewritten
// where it is keeps the comments of the lines that stay (`yaml-edit.ts`). Only the fields of the
// request are written, so the schema's defaults apply to the rest just as when the file is edited
// by hand.
//
// Saving loads the edited file as the Master would before it takes the place of agents.yaml, and
// puts the result in use at once. Only the agent's own entry decides whether it may be saved:
// disabling an agent disables the templates and requirements sources that use it, which is what
// disabling it means, so those are told rather than refused; deleting one they use is refused.

import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type {
  AgentInput,
  AgentScoutUse,
  AgentTemplateUse,
  AgentUses,
  NewAgentInput,
} from '../api/types.js';
import { join as joinList, t } from '../i18n.js';
import { errorMessage } from '../util.js';
import { AGENT_ID, agentIdProblem, stageAgentIds } from './flow.js';
import { ConfigError, type LoadedConfig } from './load.js';
import { AgentSchema, type TemplateFile } from './schema.js';
import type { ConfigWatcher } from './watch.js';
import {
  editSectionEntry,
  keyName,
  loadableText,
  mapAt,
  parseYamlText,
  pickFields,
  replaceChecked,
} from './yaml-edit.js';

const FILE = 'agents.yaml';

// ---------------------------------------------------------------------------
// The request bodies
// ---------------------------------------------------------------------------

// The fields validate as in agents.yaml, with the same messages; only the defaults are taken off,
// so that a field the request leaves out stays out of the file instead of being filled in. What
// needs more than one field or the CLI (effort with --effort in args, effort for a CLI that cannot
// take it in the field, a CLI the Master has no adapter for) is the loading rules', checked when
// the edited file loads.
const agent = AgentSchema.shape;
const agentFields = {
  cli: agent.cli,
  model: agent.model,
  effort: agent.effort,
  tier: agent.tier.unwrap().optional(),
  cost: agent.cost.unwrap().optional(),
  tags: agent.tags.unwrap().optional(),
  enabled: agent.enabled.unwrap().optional(),
  permission: agent.permission.unwrap().optional(),
  args: agent.args.unwrap().optional(),
  price: agent.price,
  timeout_minutes: agent.timeout_minutes,
};

/** Body of PUT /api/agents/:id (`AgentInput`): the whole entry. */
export const AgentInputSchema = z.strictObject(agentFields) satisfies z.ZodType<AgentInput>;

/** Body of POST /api/agents (`NewAgentInput`): the entry and the new agent's id. */
export const NewAgentInputSchema = z.strictObject({
  id: z.string().regex(AGENT_ID, { error: (issue) => agentIdProblem(String(issue.input)) }),
  ...agentFields,
}) satisfies z.ZodType<NewAgentInput>;

// The API's clients write the bodies by the types in src/api/types.ts; the other direction of the
// checks above, so that neither has a field the other lacks.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _sameAsAgentInput: Same<z.infer<typeof AgentInputSchema>, AgentInput> = true;
const _sameAsNewAgentInput: Same<z.infer<typeof NewAgentInputSchema>, NewAgentInput> = true;

// ---------------------------------------------------------------------------
// The edit
// ---------------------------------------------------------------------------

/** The fields of an agent's entry, in the order they are written. */
const ENTRY_FIELDS = [
  'cli',
  'model',
  'effort',
  'tier',
  'cost',
  'tags',
  'enabled',
  'permission',
  'args',
  'price',
  'timeout_minutes',
] as const;

/** The fields of the entry's mappings, in the order they are written. */
const NESTED_FIELDS: Record<string, readonly string[]> = { price: ['input', 'output'] };

/**
 * agents.yaml's text with the agent `id` written with the fields of `input` only, in a fixed
 * order, or removed with the comment lines right above it when `input` is null
 * (`editSectionEntry`). Only that agent's lines change; the other agents and the comments around
 * them stay byte for byte. A new agent goes after the others (the `agents` mapping made when
 * missing); one already there is rewritten where it is, so the comments of the lines that stay
 * are kept. Throws a ConfigError when the text is not valid YAML or what it needs to write into is
 * not a mapping. The result is not validated: that is the caller's.
 */
export function editAgent(text: string, id: string, input: AgentInput | null): string {
  const fields = input && pickFields(input, ENTRY_FIELDS, NESTED_FIELDS);
  return editSectionEntry(text, FILE, 'agents', id, fields);
}

/** The ids under `agents` in agents.yaml's text, in file order; a ConfigError when not YAML. */
export function agentIds(text: string): string[] {
  return mapAt(parseYamlText(text, FILE).contents, 'agents')?.items.map(keyName) ?? [];
}

// ---------------------------------------------------------------------------
// Where an agent is used
// ---------------------------------------------------------------------------

/**
 * Where the configuration uses agent `id`: the stages of every template file that name it in
 * `agent` or `agent_candidates` (`stageAgentIds`), the home directory's and the repos' own, valid
 * or not (one that names a disabled agent is invalid until the agent is enabled again), with the
 * version in use of a repo's file that now fails; and the repos whose scout it is, or one of whose
 * scout's fallback agents.
 */
export function agentUses(
  config: Pick<LoadedConfig, 'master' | 'templateFiles' | 'repoTemplates'>,
  id: string,
): AgentUses {
  const templates: AgentTemplateUse[] = [];
  for (const file of config.templateFiles) {
    const use = templateUse(null, file, id);
    if (use) templates.push(use);
  }
  for (const [repo, own] of config.repoTemplates) {
    for (const file of own.files) {
      const use = templateUse(repo, file, id);
      if (use) templates.push(use);
    }
  }
  const scouts: AgentScoutUse[] = [];
  for (const source of ['github', 'gitlab', 'gitea', 'backlog'] as const) {
    for (const [repo, settings] of Object.entries(config.master[source]?.repos ?? {})) {
      if (settings.scout?.agent === id) scouts.push({ repo, source, fallback: false });
      else if (settings.scout?.fallback_agents.includes(id)) {
        scouts.push({ repo, source, fallback: true });
      }
    }
  }
  return { templates, scouts };
}

/** Whether anything uses the agent. */
export function isUsed(uses: AgentUses): boolean {
  return uses.templates.length > 0 || uses.scouts.length > 0;
}

/** The stages of a template file that use agent `id`, null when none does. */
function templateUse(repo: string | null, file: TemplateFile, id: string): AgentTemplateUse | null {
  const stages: string[] = [];
  let template: string | null = file.templateId;
  for (const source of [file.source, file.lastGood?.source]) {
    if (source === undefined) continue;
    const found = stagesUsing(source, id);
    template ??= found.template;
    for (const stage of found.stages) if (!stages.includes(stage)) stages.push(stage);
  }
  return stages.length > 0 ? { repo, file: file.file, template, stages } : null;
}

/**
 * The template's id and its stages that use agent `id`, read from the YAML as written, so that a
 * template that fails to load is seen too. A stage without an id is named by its place (#2).
 */
function stagesUsing(source: string, id: string): { template: string | null; stages: string[] } {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch {
    return { template: null, stages: [] };
  }
  if (!raw || typeof raw !== 'object') return { template: null, stages: [] };
  const doc = raw as Record<string, unknown>;
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  const using = stages.flatMap((stage: unknown, index) => {
    if (!stage || typeof stage !== 'object') return [];
    const s = stage as Record<string, unknown>;
    const ids = stageAgentIds({
      agent: typeof s.agent === 'string' ? s.agent : undefined,
      agent_candidates: Array.isArray(s.agent_candidates)
        ? s.agent_candidates.filter((c): c is string => typeof c === 'string')
        : undefined,
    });
    if (!ids.includes(id)) return [];
    return [typeof s.id === 'string' ? s.id : `#${index + 1}`];
  });
  return { template: typeof doc.id === 'string' ? doc.id : null, stages: using };
}

/** Where the agent is used, one place after another, in the Master's language. */
function placesOf(uses: AgentUses): string[] {
  const templates = uses.templates.map((use) => {
    const where =
      use.repo === null ? `workflows/${use.file}` : `${use.repo}:.ares1/workflows/${use.file}`;
    const name = use.template ?? use.file;
    const stages = joinList(use.stages);
    return t({
      zh: `模板 ${name}（${where}）的阶段 ${stages}`,
      en: `${use.stages.length === 1 ? 'stage' : 'stages'} ${stages} of template ${name} (${where})`,
    });
  });
  const scouts = uses.scouts.map((use) => {
    const key = `${use.source}.repos.${use.repo}.scout.${use.fallback ? 'fallback_agents' : 'agent'}`;
    return use.fallback
      ? t({
          zh: `仓库 ${use.repo} 的侦察的后备 Agent（config.yaml 的 ${key}）`,
          en: `a fallback agent of the scout of repo ${use.repo} (${key} in config.yaml)`,
        })
      : t({
          zh: `仓库 ${use.repo} 的侦察（config.yaml 的 ${key}）`,
          en: `the scout of repo ${use.repo} (${key} in config.yaml)`,
        });
  });
  return [...templates, ...scouts];
}

const listUses = (uses: AgentUses) => placesOf(uses).join(t({ zh: '；', en: '; ' }));

/** What disabling agent `id` disables with it, when it is used. */
export function disabledNotice(id: string, uses: AgentUses): string {
  return t({
    zh: `Agent ${id} 已停用；重新启用它之前，用到它的模板和需求来源都会停用：${listUses(uses)}`,
    en: `Agent ${id} is disabled; until it is enabled again, the templates and requirements sources that use it are disabled too: ${listUses(uses)}`,
  });
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

/** One change to agents.yaml, named as the `agents.changed` event names it. */
export type AgentChange =
  | { action: 'created' | 'updated'; id: string; input: AgentInput }
  | { action: 'deleted'; id: string };

/** What saving needs of the configuration in use, as `agentEditDeps` takes it from the watcher. */
export interface AgentEditDeps {
  /** agents.yaml's path (a symlink is written through, to the file it points to). */
  agentsFile: string;
  /** Why the configuration failed to load the last time it was loaded again; null if it loaded. */
  reloadError: string | null;
  /**
   * The configuration as it would load with `agentsFile` as agents.yaml (the home's own when
   * omitted), put to no use.
   */
  loadCandidate(agentsFile?: string): LoadedConfig;
  /** Loads the configuration again and puts it in use: null when it loaded, else why it failed. */
  reload(): string | null;
}

/** What saving needs of `watcher`, as it is now: made for one save. */
export function agentEditDeps(watcher: ConfigWatcher, agentsFile: string): AgentEditDeps {
  return {
    agentsFile,
    reloadError: watcher.status().reloadError?.message ?? null,
    loadCandidate: (file) => watcher.loadCandidate(file === undefined ? {} : { agentsFile: file }),
    reload: () => (watcher.reload() ? null : (watcher.status().reloadError?.message ?? '')),
  };
}

/** What a save tells (`AgentSaved`, without `agents`). */
export interface AgentSaveResult {
  /**
   * Whether the reload put the new configuration in use. When it did not (config.yaml was broken
   * meanwhile, say), agents.yaml is saved all the same, the configuration loaded before stays in
   * use, and `warnings` says so first (`reloadFailedWarning`).
   */
  reloaded: boolean;
  uses: AgentUses;
  notice: string | null;
  warnings: string[];
}

/** The configuration does not load as it is, so nothing could be checked or written (409). */
export class AgentEditConflict extends Error {}

/** agents.yaml has no agent of that id (404). */
export class AgentNotFound extends Error {}

/** Templates or scouts use the agent being deleted (409); agents.yaml was left as it was. */
export class AgentInUseError extends Error {
  constructor(
    readonly id: string,
    readonly uses: AgentUses,
  ) {
    super(
      t({
        zh: `Agent ${id} 还在用，不能删除：${listUses(uses)}。先让这些地方换用别的 Agent，或者只停用它（enabled: false）`,
        en: `Agent ${id} is in use and cannot be deleted: ${listUses(uses)}. Have these use another agent first, or only disable it (enabled: false)`,
      }),
    );
  }
}

/** The entry asked for has problems, listed one by one; agents.yaml was left as it was (400). */
export class AgentEditInvalid extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      t({
        zh: '设置有问题，agents.yaml 没有改动：\n',
        en: 'The settings have problems; agents.yaml was left as it was:\n',
      }) + problems.join('\n'),
    );
  }
}

/**
 * Makes `change` to agents.yaml (`editAgent`) and loads the configuration again. Throws, touching
 * nothing:
 * - an AgentEditConflict when the configuration does not load as it is (the last reload failed,
 *   agents.yaml cannot be read or loaded now, or is not a mapping of agents); a missing
 *   agents.yaml counts as an empty one;
 * - an AgentNotFound when an agent to update or delete is not in agents.yaml;
 * - an AgentEditInvalid when an agent to create already is, or the edited file, loaded first as
 *   the Master would load it from a file beside agents.yaml, finds problems in the agent's own
 *   entry (a CLI the Master has no adapter for, effort for a CLI that cannot take it in the field,
 *   effort with --effort in args, ...);
 * - an AgentInUseError when an agent to delete is used by a template or a scout (`agentUses`).
 * Problems the change brings elsewhere do not stop it: they are told in the result's `warnings`,
 * and for an agent the change disables while something uses it, in its `notice` (not again for
 * one disabled already). Otherwise the file takes agents.yaml's place in one rename
 * (`replaceChecked`), so nothing ever reads it half written. A reload that fails then leaves the
 * file saved: `reloaded` is false and `warnings` says so first.
 *
 * Every step is synchronous, so two saves never interleave. agents.yaml has no `language`, so a
 * candidate never switches the Master's language.
 */
export function saveAgent(deps: AgentEditDeps, change: AgentChange): AgentSaveResult {
  let current: LoadedConfig | undefined;
  const text = loadableText(
    deps.agentsFile,
    deps.reloadError,
    () => {
      current = deps.loadCandidate();
      const problems = current.errors[FILE];
      if (problems) throw new Error(`${FILE}: ${problems.join('; ')}`);
    },
    (reason) => new AgentEditConflict(unloadable(reason)),
  );
  const before = current as LoadedConfig;
  const { id } = change;
  let edited: string;
  try {
    const exists = agentIds(text).includes(id);
    if (change.action === 'created' && exists) throw new AgentEditInvalid([duplicate(id)]);
    if (change.action !== 'created' && !exists) throw new AgentNotFound(notFound(id));
    if (change.action === 'deleted') {
      const uses = agentUses(before, id);
      if (isUsed(uses)) throw new AgentInUseError(id, uses);
    }
    edited = editAgent(text, id, change.action === 'deleted' ? null : change.input);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    throw new AgentEditConflict(unloadable(errorMessage(err)));
  }

  let candidate: LoadedConfig | undefined;
  replaceChecked(deps.agentsFile, edited, (temp) => {
    candidate = loadChecked(deps, temp, change);
  });
  const after = candidate as LoadedConfig;
  const reloadFailure = deps.reload();
  const reloaded = reloadFailure === null;
  const warnings = reloaded ? [] : [reloadFailedWarning(reloadFailure)];
  if (change.action === 'deleted') {
    return { reloaded, uses: { templates: [], scouts: [] }, notice: null, warnings };
  }
  const uses = agentUses(after, id);
  const entry = after.agentEntries.find((e) => e.id === id);
  const disabled = entry?.state === 'disabled';
  // Told once, as the agent goes from enabled (or invalid, or new) to disabled: an agent that
  // was disabled already stopped nothing more by a change of its other settings.
  const wasDisabled = before.agentEntries.find((e) => e.id === id)?.state === 'disabled';
  warnings.push(...(entry?.warnings ?? []));
  // Disabling breaks what uses the agent, which the notice tells as a whole.
  if (!disabled) warnings.push(...newProblems(before, after));
  return {
    reloaded,
    uses,
    notice: disabled && !wasDisabled && isUsed(uses) ? disabledNotice(id, uses) : null,
    warnings,
  };
}

/**
 * agents.yaml was saved, but the configuration did not load again (`reason`, when told): the one
 * loaded before stays in use until it loads.
 */
export function reloadFailedWarning(reason: string): string {
  const why = reason.trim();
  return t({
    zh: `agents.yaml 已经保存，但重新加载配置失败了，Master 仍在用上一份有效配置；配置能加载之后这次改动才生效${why ? `：${why}` : ''}`,
    en: `agents.yaml was saved, but loading the configuration again failed, so the Master still uses the last configuration that loaded; the change takes effect once the configuration loads${why ? `: ${why}` : ''}`,
  });
}

/** The configuration with `file` as agents.yaml, once the change's own entry has no problems. */
function loadChecked(deps: AgentEditDeps, file: string, change: AgentChange): LoadedConfig {
  let candidate: LoadedConfig;
  try {
    candidate = deps.loadCandidate(file);
  } catch (err) {
    throw new AgentEditInvalid(
      err instanceof ConfigError ? [...err.problems] : [errorMessage(err)],
    );
  }
  const problems = [...(candidate.errors[FILE] ?? [])];
  if (change.action !== 'deleted') problems.push(...(candidate.errors[agentKey(change.id)] ?? []));
  if (problems.length > 0) throw new AgentEditInvalid(problems);
  return candidate;
}

/**
 * The problems `after` has that `before` did not, outside agents.yaml (templates, requirements
 * sources), each with where it is: "workflows/dev.yaml: ...".
 */
function newProblems(before: LoadedConfig, after: LoadedConfig): string[] {
  const found: string[] = [];
  for (const [key, problems] of Object.entries(after.errors)) {
    if (key === FILE || key.startsWith(`${FILE}#`)) continue;
    const earlier = before.errors[key] ?? [];
    for (const problem of problems) {
      if (!earlier.includes(problem)) found.push(`${key}: ${problem}`);
    }
  }
  return found;
}

/** Key of an agent's problems in `errors` / `warnings`. */
export function agentKey(id: string): string {
  return `${FILE}#${id}`;
}

function duplicate(id: string): string {
  return t({
    zh: `Agent ${id} 已经存在：换一个 id，或者用 PUT /api/agents/${id} 修改它`,
    en: `Agent ${id} already exists: pick another id, or change it with PUT /api/agents/${id}`,
  });
}

function notFound(id: string): string {
  return t({ zh: `agents.yaml 里没有 Agent ${id}`, en: `agents.yaml has no agent ${id}` });
}

function unloadable(reason: string): string {
  return t({
    zh: `配置现在加载不了，改好之后才能通过 API 修改 Agent：${reason}`,
    en: `The configuration does not load as it is now; fix it before changing agents through the API: ${reason}`,
  });
}
