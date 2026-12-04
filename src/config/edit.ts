// Rewriting where one repo's requirements come from in the text of config.yaml, for setting it
// on the dashboard: the repo's entry under `github.repos`, `gitlab.repos` or `backlog.repos`, and
// the body of the request that asks for it (PUT /api/repos/:id/source).
//
// The file is the user's as much as the dashboard's, so the edit leaves everything else as it is
// written: sections it does not touch stay byte for byte, and in those it touches the other
// entries and every comment stay. An entry edited where it already is keeps the comments of the
// lines that stay. Only the fields of the request are written, so the schema's defaults apply to
// the rest just as when the file is edited by hand. How the text is kept is `yaml-edit.ts`'s,
// shared with agents.yaml's edit (`edit-agents.ts`).
//
// Saving loads the edited file as the Master would before it takes the place of config.yaml, and
// puts the result in use at once.

import { type Document, isMap } from 'yaml';
import { z } from 'zod';
import type { RepoSourceInput } from '../api/types.js';
import { join as joinList, t } from '../i18n.js';
import { errorMessage } from '../util.js';
import {
  backlogConfigKey,
  ConfigError,
  githubConfigKey,
  gitlabConfigKey,
  type LoadedConfig,
} from './load.js';
import {
  type AgentConfig,
  AutoAcceptSchema,
  BacklogRepoSchema,
  GitHubRepoSchema,
  GitLabRepoSchema,
  ProposalSourceSchema,
  ScoutConfigSchema,
} from './schema.js';
import type { ConfigWatcher } from './watch.js';
import {
  childMap,
  editYaml,
  type Fields,
  indexOf,
  loadableText,
  mapAt,
  pickFields,
  replaceChecked,
  replacing,
  rootMap,
  syncMap,
} from './yaml-edit.js';

// ---------------------------------------------------------------------------
// The request body
// ---------------------------------------------------------------------------

// The fields validate as in config.yaml, with the same messages; only the defaults are taken off,
// so that a field the request leaves out stays out of the file instead of being filled in.
const scout = ScoutConfigSchema.shape;
const ScoutInputSchema = z.strictObject({
  agent: scout.agent,
  auto: scout.auto.unwrap().optional(),
  interval_minutes: scout.interval_minutes.unwrap().optional(),
  max_proposals: scout.max_proposals.unwrap().optional(),
});

const autoAccept = AutoAcceptSchema.shape;
const AutoAcceptInputSchema = z.strictObject({
  max_risk: autoAccept.max_risk.unwrap().optional(),
  max_size: autoAccept.max_size.unwrap().optional(),
  max_per_day: autoAccept.max_per_day,
});

const source = ProposalSourceSchema.shape;
const sourceFields = {
  template: source.template,
  scout: ScoutInputSchema.nullable().optional(),
  auto_accept: AutoAcceptInputSchema.optional(),
  auto_merge: source.auto_merge.unwrap().optional(),
  max_run_attempts: source.max_run_attempts.unwrap().optional(),
  daily_budget_usd: source.daily_budget_usd,
};

const github = GitHubRepoSchema.shape;
const gitlab = GitLabRepoSchema.shape;
const backlog = BacklogRepoSchema.shape;

/**
 * Body of PUT /api/repos/:id/source (`RepoSourceInput`). Each platform takes only its own fields:
 * the local backlog has no issues_repo or deliver, and only it has remote (the git remote its
 * push goes to); `none` has nothing else, and deliver is `pr` on GitHub and `mr` on GitLab only.
 */
export const RepoSourceInputSchema = z.discriminatedUnion('platform', [
  z.strictObject({
    platform: z.literal('github'),
    issues_repo: github.issues_repo,
    ...sourceFields,
    push: github.push.unwrap().optional(),
    deliver: github.deliver.unwrap().optional(),
  }),
  z.strictObject({
    platform: z.literal('gitlab'),
    issues_repo: gitlab.issues_repo,
    ...sourceFields,
    push: gitlab.push.unwrap().optional(),
    deliver: gitlab.deliver.unwrap().optional(),
  }),
  z.strictObject({
    platform: z.literal('backlog'),
    ...sourceFields,
    push: backlog.push.unwrap().optional(),
    remote: backlog.remote.unwrap().optional(),
  }),
  z.strictObject({ platform: z.literal('none') }),
]) satisfies z.ZodType<RepoSourceInput>;

// The dashboard writes the body by the type in src/api/types.ts; the other direction of the check
// above, so that neither has a field the other lacks.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _sameAsApiType: Same<z.infer<typeof RepoSourceInputSchema>, RepoSourceInput> = true;

// ---------------------------------------------------------------------------
// The edit
// ---------------------------------------------------------------------------

const SOURCES = ['github', 'gitlab', 'backlog'] as const;
type Source = (typeof SOURCES)[number];

/** The fields of a repo's entry, in the order they are written. */
const ENTRY_FIELDS = [
  'issues_repo',
  'template',
  'scout',
  'auto_accept',
  'auto_merge',
  'max_run_attempts',
  'daily_budget_usd',
  'push',
  'remote',
  'deliver',
] as const;

/** The fields of the entry's mappings, in the order they are written. */
const NESTED_FIELDS: Record<string, readonly string[]> = {
  scout: ['agent', 'auto', 'interval_minutes', 'max_proposals'],
  auto_accept: ['max_risk', 'max_size', 'max_per_day'],
};

/** What the edit puts in the file: the source the repo goes under, and its entry there. */
interface Target {
  source: Source;
  fields: Fields;
}

/**
 * config.yaml's text with `repo` taking its requirements from where `input` says: its entry
 * removed from the other sources' `repos`, and written under the chosen one's (the section, or
 * its `repos`, made when missing; a `repos` left empty stays, since the section may have other
 * settings). `none` removes it from all three. The entry gets the fields of `input` only, in a
 * fixed order; one already under the chosen source is edited where it is, so the comments of the
 * lines that stay are kept. Throws a ConfigError when the text is not valid YAML or a section it
 * needs to write into is not a mapping. The result is not validated: that is the caller's.
 */
export function editRepoSource(text: string, repo: string, input: RepoSourceInput): string {
  const target: Target | null =
    input.platform === 'none'
      ? null
      : { source: input.platform, fields: pickFields(input, ENTRY_FIELDS, NESTED_FIELDS) };
  return editYaml(text, 'config.yaml', SOURCES, (doc) => applyEdit(doc, repo, target));
}

/**
 * Removes `repo` from the other sources and writes it under the target. Returns the top-level
 * sources whose sections changed.
 */
function applyEdit(doc: Document, repo: string, target: Target | null): Set<string> {
  const touched = new Set<string>();
  for (const name of SOURCES) {
    if (name === target?.source) continue;
    const repos = mapAt(mapAt(doc.contents, name), 'repos');
    const index = repos ? indexOf(repos, repo) : -1;
    if (!repos || index < 0) continue;
    // The entry goes with what yaml counts as its own: the comments above it, on its lines and
    // inside it.
    repos.items.splice(index, 1);
    touched.add(name);
  }
  if (!target) return touched;

  const file = 'config.yaml';
  const section = childMap(doc, rootMap(doc, file), target.source, target.source, file);
  const repos = childMap(doc, section, 'repos', `${target.source}.repos`, file);
  // A block mapping cannot go in a flow one.
  section.flow = false;
  repos.flow = false;
  const index = indexOf(repos, repo);
  const entry = repos.items[index];
  if (!entry) repos.items.push(doc.createPair(repo, target.fields));
  else if (isMap(entry.value)) syncMap(doc, entry.value, target.fields);
  else entry.value = replacing(entry.value, doc.createNode(target.fields));
  touched.add(target.source);
  return touched;
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

/** What saving needs of the configuration in use, as `watcherDeps` takes it from the watcher. */
export interface SourceEditDeps {
  /** config.yaml's path (a symlink is written through, to the file it points to). */
  configFile: string;
  /** Why the configuration failed to load the last time it was loaded again; null if it loaded. */
  reloadError: string | null;
  /** CLIs that can run an agent read-only, as the scout does. */
  readOnlyClis: readonly string[];
  /**
   * The configuration as it would load with `configFile` as config.yaml, put to no use; it
   * applies that file's `language` to the whole Master all the same (see `saveRepoSource`).
   */
  loadCandidate(configFile: string): LoadedConfig;
  /** Loads the configuration again and puts it in use; whether it loaded. */
  reload(): boolean;
}

/** What saving needs of `watcher`, as it is now: made for one save. */
export function watcherDeps(watcher: ConfigWatcher, configFile: string): SourceEditDeps {
  return {
    configFile,
    reloadError: watcher.status().reloadError?.message ?? null,
    readOnlyClis: watcher.readOnlyClis,
    loadCandidate: (file) => watcher.loadCandidate({ configFile: file }),
    reload: () => watcher.reload(),
  };
}

/** The configuration does not load as it is, so nothing could be checked or written (409). */
export class SourceEditConflict extends Error {}

/** The settings asked for have problems, listed one by one; config.yaml was left as it was (400). */
export class SourceEditInvalid extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      t({
        zh: '设置有问题，config.yaml 没有改动：\n',
        en: 'The settings have problems; config.yaml was left as it was:\n',
      }) + problems.join('\n'),
    );
  }
}

/**
 * Writes config.yaml with `repo` taking its requirements from where `input` says
 * (`editRepoSource`), and loads the configuration again. Throws a SourceEditConflict, touching
 * nothing, when the configuration does not load as it is (the last reload failed, or config.yaml
 * cannot be read or loaded now); a missing config.yaml counts as an empty one. The edited text is
 * loaded first as the Master would load it, from a file beside config.yaml; a SourceEditInvalid
 * lists what is wrong with it, with config.yaml left as it was: an invalid config.yaml, the
 * repo's problems as the loading rules find them (a missing template, a scout agent that is
 * missing or disabled, deliver without push, ...), and a scout agent that cannot run read-only.
 * Problems elsewhere, there before, do not stop it. Otherwise the file takes config.yaml's place
 * in one rename (`replaceChecked`), so nothing ever reads it half written. Returns whether the
 * reload put the new configuration in use.
 *
 * Every step is synchronous, so two saves never interleave.
 *
 * `deps.loadCandidate` applies the candidate's `language` to the whole Master, as loading does
 * (`setLang`). The edit never touches `language`, so the language stays what it was; a save that
 * could change it would switch the language as soon as the candidate is checked, even when the
 * candidate is then refused, and would have to restore it.
 */
export function saveRepoSource(
  deps: SourceEditDeps,
  repo: string,
  input: RepoSourceInput,
): boolean {
  const text = loadableText(
    deps.configFile,
    deps.reloadError,
    () => deps.loadCandidate(deps.configFile),
    (reason) => new SourceEditConflict(unloadable(reason)),
  );
  let edited: string;
  try {
    edited = editRepoSource(text, repo, input);
  } catch (err) {
    throw new SourceEditConflict(unloadable(errorMessage(err)));
  }
  replaceChecked(deps.configFile, edited, (temp) => {
    const problems = candidateProblems(deps, temp, repo, input);
    if (problems.length > 0) throw new SourceEditInvalid(problems);
  });
  return deps.reload();
}

/** What is wrong with `repo`'s settings once `file` is loaded as config.yaml. */
function candidateProblems(
  deps: SourceEditDeps,
  file: string,
  repo: string,
  input: RepoSourceInput,
): string[] {
  let candidate: LoadedConfig;
  try {
    candidate = deps.loadCandidate(file);
  } catch (err) {
    return err instanceof ConfigError ? [...err.problems] : [errorMessage(err)];
  }
  const keys = [githubConfigKey(repo), gitlabConfigKey(repo), backlogConfigKey(repo)];
  const problems = keys.flatMap((key) => candidate.errors[key] ?? []);
  if (input.platform === 'none') return problems;
  // The loading rules only ask that the scout's agent be enabled; scouting refuses it later if
  // its CLI cannot run read-only, and the dashboard tells that now.
  const scout = candidate.master[input.platform]?.repos[repo]?.scout;
  const agent = scout ? candidate.agents.get(scout.agent) : undefined;
  if (agent && !deps.readOnlyClis.includes(agent.cli)) {
    problems.push(scoutNotReadOnly(agent, deps.readOnlyClis));
  }
  return problems;
}

function scoutNotReadOnly(agent: AgentConfig, readOnlyClis: readonly string[]): string {
  const readOnly = joinList(readOnlyClis);
  return readOnly
    ? t({
        zh: `侦察要以只读方式运行，Agent ${agent.id} 的 CLI ${agent.cli} 不支持，请换用 ${readOnly} 的 Agent`,
        en: `The scout runs read-only, which the CLI ${agent.cli} of agent ${agent.id} does not support; use an agent of ${readOnly}`,
      })
    : t({
        zh: `侦察要以只读方式运行，Agent ${agent.id} 的 CLI ${agent.cli} 不支持，请换用支持只读的 CLI 的 Agent`,
        en: `The scout runs read-only, which the CLI ${agent.cli} of agent ${agent.id} does not support; use an agent of a CLI that supports read-only`,
      });
}

function unloadable(reason: string): string {
  return t({
    zh: `配置现在加载不了，改好之后才能在看板上设置需求来源：${reason}`,
    en: `The configuration does not load as it is now; fix it before setting a requirements source on the dashboard: ${reason}`,
  });
}
