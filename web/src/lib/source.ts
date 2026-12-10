import type {
  ConfigView,
  RepoGitRemote,
  RepoSourceFieldsInput,
  RepoSourceInput,
  RepoSourceView,
} from '../../../src/api/types.js';
import {
  changeRequestTerms,
  gitRemoteNameProblem,
  PROPOSAL_SIZES,
  type ProposalSize,
  REPO_SOURCE_DEFAULTS,
  RISKS,
  type Risk,
  type TemplateSource,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import { repoSourceOf } from './config.js';
import { hostLabel, sourceHost } from './issues.js';

// The form of the Repos page that sets where a repo's requirements come from: what it offers to
// choose from, what it starts from, the request it sends (PUT /api/repos/:id/source), and the
// problems it can tell before sending it. The Master checks everything again.

/** The choices of where the requirements come from; `none`: nowhere, so the repo gets no Runs. */
export const SOURCE_PLATFORMS = ['github', 'gitlab', 'backlog', 'none'] as const;
export type SourcePlatform = (typeof SOURCE_PLATFORMS)[number];

export function sourcePlatformLabel(platform: SourcePlatform): string {
  switch (platform) {
    case 'github':
      return 'GitHub';
    case 'gitlab':
      return 'GitLab';
    case 'backlog':
      return t({ zh: '本地提案池', en: 'Local backlog' });
    case 'none':
      return t({ zh: '无', en: 'None' });
  }
}

/** What choosing the platform means, in a sentence. */
export function sourcePlatformHint(platform: SourcePlatform): string {
  switch (platform) {
    case 'github':
      return t({
        zh: '需求是 GitHub 上打了 ares1:ready 标签的 issue，写进 config.yaml 的 github.repos',
        en: 'Requirements are the issues labeled ares1:ready on GitHub; written under github.repos in config.yaml',
      });
    case 'gitlab':
      return t({
        zh: '需求是 GitLab 上打了 ares1:ready 标签的 issue，写进 config.yaml 的 gitlab.repos；自建的 GitLab 要在 config.yaml 里写 gitlab.host',
        en: 'Requirements are the issues labeled ares1:ready on GitLab; written under gitlab.repos in config.yaml. For a self-hosted GitLab, set gitlab.host in config.yaml',
      });
    case 'backlog':
      return t({
        zh: '需求是 Master 自己保存的提案（侦察提的、人写的），不用 GitHub、GitLab 或 Gitea，写进 config.yaml 的 backlog.repos；开启 push 还可以把目标分支推送到 git 远端，并从它拉取',
        en: 'Requirements are proposals the Master keeps itself (from the scout or written by people), with no GitHub, GitLab or Gitea; written under backlog.repos in config.yaml. With push, the target branch is also pushed to and pulled from a git remote',
      });
    case 'none':
      return t({
        zh: '从 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都删掉，这个仓库不会再有 Run 和侦察',
        en: 'Removed from github.repos, gitlab.repos, gitea.repos and backlog.repos: the repo gets no Runs and no scouts',
      });
  }
}

/**
 * A source the form only shows, its entry being set in config.yaml by hand: a repo of
 * `gitea.repos`, which the form offers no choice for. Saving the form would move the repo out of
 * gitea.repos, so it is shown read-only instead.
 */
export type ReadOnlySource = Extract<RepoSourceView, { source: 'gitea' }>;

/** The repo's source when the form only shows it (`ReadOnlySource`); null when it can edit it. */
export function readOnlySource(
  view: Pick<ConfigView, 'repoSources'>,
  repo: string,
): ReadOnlySource | null {
  const current = repoSourceOf(view, repo);
  return current?.source === 'gitea' ? current : null;
}

/** What the read-only form says of a repo of `gitea.repos`: where to change it, and how. */
export function readOnlySourceNote(source: ReadOnlySource): string {
  const where = hostLabel(sourceHost(source));
  return t({
    zh: `这个仓库的需求来自 ${where}，条目在 config.yaml 的 gitea.repos 里，看板上不能改：改设置、换来源都直接编辑 config.yaml（换来源时把它从 gitea.repos 里移走），保存后自动生效。`,
    en: `This repo's requirements come from ${where}, and its entry is under gitea.repos in config.yaml, which the dashboard does not edit: to change its settings or its source, edit config.yaml (moving it out of gitea.repos for another source); it takes effect once saved.`,
  });
}

/**
 * The settings of a read-only source's entry, as rows of the form's labels and their values in
 * words: the issues' repo, the template, the scout, auto-accept, auto-merge, the Runs an issue
 * gets, the daily budget and how its work is delivered.
 */
export function readOnlySourceRows(source: ReadOnlySource): { label: string; value: string }[] {
  const s = source.settings;
  const yes = t({ zh: '是', en: 'yes' });
  const no = t({ zh: '否', en: 'no' });
  const scout = s.scout
    ? s.scout.fallback_agents.length > 0
      ? t({
          zh: `${s.scout.agent}（后备 ${join(s.scout.fallback_agents)}）${s.scout.auto ? '，自动侦察' : ''}`,
          en: `${s.scout.agent} (then ${join(s.scout.fallback_agents)})${s.scout.auto ? ', automatic' : ''}`,
        })
      : t({
          zh: `${s.scout.agent}${s.scout.auto ? '，自动侦察' : ''}`,
          en: `${s.scout.agent}${s.scout.auto ? ', automatic' : ''}`,
        })
    : t({ zh: '不侦察', en: 'no scouting' });
  const perDay = s.auto_accept.max_per_day;
  const accept = t({
    zh: `max_risk ${s.auto_accept.max_risk} · max_size ${s.auto_accept.max_size}${perDay === null ? '' : ` · 每天最多 ${perDay} 条`}`,
    en: `max_risk ${s.auto_accept.max_risk} · max_size ${s.auto_accept.max_size}${perDay === null ? '' : ` · at most ${perDay} a day`}`,
  });
  return [
    { label: 'issues_repo', value: source.issuesRepo },
    { label: 'template', value: s.template },
    { label: 'scout', value: scout },
    { label: 'auto_accept', value: accept },
    { label: 'auto_merge', value: s.auto_merge ? yes : no },
    { label: 'max_run_attempts', value: String(s.max_run_attempts) },
    {
      label: 'daily_budget_usd',
      value:
        s.daily_budget_usd === null ? t({ zh: '不限', en: 'no limit' }) : `$${s.daily_budget_usd}`,
    },
    { label: 'push', value: s.push ? yes : no },
    { label: 'deliver', value: s.deliver },
    { label: 'watch_ci', value: s.watch_ci ? yes : no },
  ];
}

/** A template the form offers, and where the repo's Runs would get it from. */
export interface TemplateOption {
  id: string;
  name: string;
  /** `missing`: the repo's entry names it, but no template with that id is loaded. */
  source: TemplateSource | 'missing';
}

/**
 * The templates the repo's Runs can get (`resolveTemplate`): the home directory's, then the
 * repo's own whose id the home directory does not have, each id once. `current`, the template the
 * entry names, is offered too when it is neither, marked missing, so the form shows what is set.
 */
export function sourceTemplateOptions(
  view: Pick<ConfigView, 'templates' | 'repoTemplates'>,
  repo: string,
  current?: string,
): TemplateOption[] {
  const options: TemplateOption[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string, source: TemplateOption['source']) => {
    if (seen.has(id)) return;
    seen.add(id);
    options.push({ id, name, source });
  };
  for (const tpl of view.templates) add(tpl.id, tpl.name ?? tpl.id, 'home');
  const own = view.repoTemplates.find((r) => r.repo === repo);
  for (const tpl of own?.templates ?? []) add(tpl.id, tpl.name ?? tpl.id, 'repo');
  if (current) add(current, current, 'missing');
  return options;
}

export function templateOptionLabel(option: TemplateOption): string {
  const name = option.name === option.id ? option.id : `${option.id} · ${option.name}`;
  switch (option.source) {
    case 'home':
      return t({ zh: `${name}（数据目录）`, en: `${name} (home directory)` });
    case 'repo':
      return t({ zh: `${name}（仓库自带）`, en: `${name} (the repo's own)` });
    case 'missing':
      return t({ zh: `${name}（不存在或无效）`, en: `${name} (missing or invalid)` });
  }
}

/** An agent the form offers for the scout. */
export interface ScoutAgentOption {
  id: string;
  /** Its CLI; empty when it is not an enabled agent. */
  cli: string;
  /**
   * Whether it can scout: an enabled agent of a CLI that runs read-only. false only for the agent
   * the entry names already, offered so the form shows what is set.
   */
  usable: boolean;
}

/**
 * The agents that can scout: enabled ones (`ConfigView.agents`) of a CLI that can run read-only
 * (`ConfigView.clis`), in agents.yaml's order. `current`, the scout agent the entry names (or its
 * fallback agents), is offered too when it is not one of them, marked unusable.
 */
export function scoutAgentOptions(
  view: Pick<ConfigView, 'agents' | 'clis'>,
  current?: string | readonly string[],
): ScoutAgentOption[] {
  const readOnly = new Set(view.clis.filter((c) => c.readOnly).map((c) => c.cli));
  const options: ScoutAgentOption[] = view.agents
    .filter((a) => readOnly.has(a.cli))
    .map((a) => ({ id: a.id, cli: a.cli, usable: true }));
  const set = typeof current === 'string' ? [current] : (current ?? []);
  for (const id of set) {
    if (!id || options.some((o) => o.id === id)) continue;
    const agent = view.agents.find((a) => a.id === id);
    options.push({ id, cli: agent?.cli ?? '', usable: false });
  }
  return options;
}

/**
 * The agents the form offers to add to the scout's fallback agents: those that can scout, neither
 * the scout's agent nor one of its fallback agents already.
 */
export function fallbackAgentChoices(
  options: readonly ScoutAgentOption[],
  form: Pick<SourceForm, 'scoutAgent' | 'scoutFallbackAgents'>,
): ScoutAgentOption[] {
  return options.filter(
    (o) => o.usable && o.id !== form.scoutAgent && !form.scoutFallbackAgents.includes(o.id),
  );
}

/**
 * The form with `agent` as the scout's agent: taken out of its fallback agents if it was one, since
 * the scout would only switch to itself.
 */
export function withScoutAgent<F extends Pick<SourceForm, 'scoutAgent' | 'scoutFallbackAgents'>>(
  form: F,
  agent: string,
): F {
  return {
    ...form,
    scoutAgent: agent,
    scoutFallbackAgents: form.scoutFallbackAgents.filter((id) => id !== agent),
  };
}

/** The fallback agents with the one at `index` a place earlier, the order the scout takes them. */
export function fallbackAgentRaised(agents: readonly string[], index: number): string[] {
  const list = [...agents];
  const agent = list[index];
  const before = list[index - 1];
  if (index <= 0 || agent === undefined || before === undefined) return list;
  list[index - 1] = agent;
  list[index] = before;
  return list;
}

export function scoutAgentLabel(option: ScoutAgentOption): string {
  if (option.usable) return `${option.id} (${option.cli})`;
  return option.cli
    ? t({
        zh: `${option.id}（${option.cli}，不能只读运行）`,
        en: `${option.id} (${option.cli}, cannot run read-only)`,
      })
    : t({
        zh: `${option.id}（不存在或未启用）`,
        en: `${option.id} (missing or disabled)`,
      });
}

/**
 * Why no agent can scout, for a form that offers none; null when some agent can. The scout runs
 * read-only, so it needs an enabled agent of a CLI that can.
 */
export function noScoutAgentNote(view: Pick<ConfigView, 'agents' | 'clis'>): string | null {
  if (scoutAgentOptions(view).length > 0) return null;
  const readOnly = view.clis.filter((c) => c.readOnly).map((c) => c.cli);
  if (readOnly.length === 0) {
    return t({
      zh: '没有能以只读方式运行的 CLI，侦察没法运行，所以不能设置侦察。',
      en: 'No CLI here can run read-only, which the scout needs, so it cannot be set.',
    });
  }
  const clis = join(readOnly);
  return t({
    zh: `侦察要以只读方式运行，只能用 ${clis} 的 Agent，agents.yaml 里还没有启用的。加一个之后就能在这里选。`,
    en: `The scout runs read-only, which only agents of ${clis} can do, and agents.yaml has no enabled one. Add one to choose it here.`,
  });
}

/** The highest risk auto-accept takes, as config.yaml's `auto_accept.max_risk` has it. */
export type MaxRisk = 'none' | Risk;
export const MAX_RISKS: readonly MaxRisk[] = ['none', ...RISKS];

export function maxRiskLabel(risk: MaxRisk): string {
  switch (risk) {
    case 'none':
      return t({ zh: 'none：不自动采纳', en: 'none: accept nothing automatically' });
    case 'low':
      return t({ zh: 'low：风险低的', en: 'low: low risk' });
    case 'mid':
      return t({ zh: 'mid：风险低、中的', en: 'mid: up to medium risk' });
    case 'high':
      return t({ zh: 'high：任何风险', en: 'high: any risk' });
  }
}

export const MAX_SIZES: readonly ProposalSize[] = PROPOSAL_SIZES;

/**
 * What the form holds: the fields of the entry as typed, numbers as text so a box may be left
 * empty. The fields of every platform are kept while another is chosen.
 */
export interface SourceForm {
  platform: SourcePlatform;
  /** `issues_repo`; empty: none (GitHub resolves it from the repo's remotes). */
  issuesRepo: string;
  template: string;
  /** The scout's agent; empty: no scouting. */
  scoutAgent: string;
  /** `fallback_agents`, in the order the scout switches to them. */
  scoutFallbackAgents: string[];
  scoutAuto: boolean;
  scoutIntervalMinutes: string;
  scoutMaxProposals: string;
  maxRisk: MaxRisk;
  maxSize: ProposalSize;
  /** Empty: no daily limit. */
  maxPerDay: string;
  autoMerge: boolean;
  maxRunAttempts: string;
  /** Empty: no limit. */
  dailyBudgetUsd: string;
  /** To the code host, or for the local backlog to its git remote `remote`. */
  push: boolean;
  /**
   * `deliver` through a change request rather than `push`: `pr` on GitHub, `mr` on GitLab, so the
   * choice holds while the platform changes.
   */
  byRequest: boolean;
  /**
   * `watch_ci`, GitHub's and GitLab's only: the platform's CI failing on the target branch counts
   * as the branch broken. Has an effect only with `push` (`watchCiNote`).
   */
  watchCi: boolean;
  /** The git remote a local backlog repo's push goes to, as typed; empty: the default. */
  remote: string;
}

/**
 * What the form starts from: the repo's entry in the source its requirements come from now
 * (`RepoSourceView.settings`), else the schema's defaults (`REPO_SOURCE_DEFAULTS`), with no
 * platform, no scout and the first template offered. A repo of `gitea.repos`, which the form
 * only shows (`readOnlySource`), starts from its settings with no platform chosen.
 */
export function sourceFormInit(
  view: Pick<ConfigView, 'repoSources' | 'templates' | 'repoTemplates'>,
  repo: string,
): SourceForm {
  const current = repoSourceOf(view, repo);
  const s = current?.settings;
  const host = current && current.source !== 'backlog' ? current : null;
  const d = REPO_SOURCE_DEFAULTS;
  return {
    platform: current && current.source !== 'gitea' ? current.source : 'none',
    issuesRepo: host?.issuesRepo ?? '',
    template: s?.template ?? sourceTemplateOptions(view, repo)[0]?.id ?? '',
    scoutAgent: s?.scout?.agent ?? '',
    scoutFallbackAgents: [...(s?.scout?.fallback_agents ?? d.scout.fallback_agents)],
    scoutAuto: s?.scout?.auto ?? d.scout.auto,
    scoutIntervalMinutes: String(s?.scout?.interval_minutes ?? d.scout.interval_minutes),
    scoutMaxProposals: String(s?.scout?.max_proposals ?? d.scout.max_proposals),
    maxRisk: s?.auto_accept.max_risk ?? d.auto_accept.max_risk,
    maxSize: s?.auto_accept.max_size ?? d.auto_accept.max_size,
    maxPerDay: optionalText(s?.auto_accept.max_per_day),
    autoMerge: s?.auto_merge ?? d.auto_merge,
    maxRunAttempts: String(s?.max_run_attempts ?? d.max_run_attempts),
    dailyBudgetUsd: optionalText(s?.daily_budget_usd),
    push: current?.settings.push ?? d.push,
    byRequest: host ? host.settings.deliver !== d.deliver : false,
    watchCi: host?.settings.watch_ci ?? d.watch_ci,
    remote: current?.source === 'backlog' ? current.settings.remote : d.remote,
  };
}

function optionalText(n: number | null | undefined): string {
  return n === null || n === undefined ? '' : String(n);
}

/**
 * The body of PUT /api/repos/:id/source for the form: only the fields the platform has, no
 * scouting as `scout: null`, empty number boxes left out, and fields equal to the schema's
 * defaults left out too, so config.yaml says only what differs (the schema fills in the rest).
 */
export function sourceRequest(form: SourceForm): RepoSourceInput {
  if (form.platform === 'none') return { platform: 'none' };
  const d = REPO_SOURCE_DEFAULTS;
  const fields: RepoSourceFieldsInput = { template: form.template };

  if (form.scoutAgent) {
    const scout: NonNullable<RepoSourceFieldsInput['scout']> = { agent: form.scoutAgent };
    if (form.scoutFallbackAgents.length > 0) scout.fallback_agents = [...form.scoutFallbackAgents];
    if (form.scoutAuto !== d.scout.auto) scout.auto = form.scoutAuto;
    const interval = numberOf(form.scoutIntervalMinutes);
    if (interval !== undefined && interval !== d.scout.interval_minutes) {
      scout.interval_minutes = interval;
    }
    const proposals = numberOf(form.scoutMaxProposals);
    if (proposals !== undefined && proposals !== d.scout.max_proposals) {
      scout.max_proposals = proposals;
    }
    fields.scout = scout;
  } else {
    fields.scout = null;
  }

  const accept: NonNullable<RepoSourceFieldsInput['auto_accept']> = {};
  if (form.maxRisk !== d.auto_accept.max_risk) accept.max_risk = form.maxRisk;
  if (form.maxSize !== d.auto_accept.max_size) accept.max_size = form.maxSize;
  const perDay = numberOf(form.maxPerDay);
  if (perDay !== undefined) accept.max_per_day = perDay;
  if (Object.keys(accept).length > 0) fields.auto_accept = accept;

  if (form.autoMerge !== d.auto_merge) fields.auto_merge = form.autoMerge;
  const attempts = numberOf(form.maxRunAttempts);
  if (attempts !== undefined && attempts !== d.max_run_attempts) {
    fields.max_run_attempts = attempts;
  }
  const budget = numberOf(form.dailyBudgetUsd);
  if (budget !== undefined) fields.daily_budget_usd = budget;

  const push = form.push !== d.push ? { push: form.push } : {};
  if (form.platform === 'backlog') {
    const remote = sentRemote(form);
    return { platform: 'backlog', ...fields, ...push, ...(remote ? { remote } : {}) };
  }
  const issuesRepo = form.issuesRepo.trim();
  const watchCi = form.watchCi !== d.watch_ci ? { watch_ci: form.watchCi } : {};
  if (form.platform === 'github') {
    return {
      platform: 'github',
      ...(issuesRepo ? { issues_repo: issuesRepo } : {}),
      ...fields,
      ...push,
      ...(form.byRequest ? { deliver: 'pr' as const } : {}),
      ...watchCi,
    };
  }
  return {
    platform: 'gitlab',
    issues_repo: issuesRepo,
    ...fields,
    ...push,
    ...(form.byRequest ? { deliver: 'mr' as const } : {}),
    ...watchCi,
  };
}

/**
 * What the form says below `watch_ci` while it is on without `push`, as loading warns: the Master
 * reads the CI of repos with push only, so it has no effect. null otherwise, and for platforms
 * without it. Not a problem: the Master takes the settings.
 */
export function watchCiNote(
  form: Pick<SourceForm, 'platform' | 'push' | 'watchCi'>,
): string | null {
  if (form.platform !== 'github' && form.platform !== 'gitlab') return null;
  if (!form.watchCi || form.push) return null;
  const host = sourcePlatformLabel(form.platform);
  return t({
    zh: `要开 push 才起作用：Master 只读开了 push 的仓库在 ${host} 上的 CI`,
    en: `Takes effect only with push: the Master reads the CI on ${host} of repos with push only`,
  });
}

/**
 * The `remote` a local backlog repo's request writes: the name typed, trimmed; none when it is
 * empty or the default. It is written while push is off too, so that turning push off keeps the
 * remote the entry names; the box is hidden then, so a name that is not valid is left out rather
 * than refused where it cannot be seen.
 */
function sentRemote(form: SourceForm): string | undefined {
  const remote = form.remote.trim();
  if (remote === '' || remote === REPO_SOURCE_DEFAULTS.remote) return undefined;
  if (!form.push && gitRemoteNameProblem(remote) !== null) return undefined;
  return remote;
}

/** A number box's value; undefined when left empty. Not a number: NaN, which the Master refuses. */
function numberOf(text: string): number | undefined {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

/** The git remote a local backlog repo's push goes to as the form has it: the default when empty. */
export function sourceRemote(form: Pick<SourceForm, 'remote'>): string {
  return form.remote.trim() || REPO_SOURCE_DEFAULTS.remote;
}

/**
 * Whether the form reads the clone's remotes (GET /api/repos/:id/remotes): only while it asks for
 * `remote`, for a local backlog repo that pushes. For a GitHub or GitLab repo, or one that does
 * not push, the Master would run git for nothing, and answer 409 when it cannot.
 */
export function sourceReadsRemotes(form: Pick<SourceForm, 'platform' | 'push'>): boolean {
  return form.platform === 'backlog' && form.push;
}

/**
 * Why a local backlog repo cannot push to the remote the form names: its clone has no remote of
 * that name, among `remotes` (GET /api/repos/:id/remotes). null when it has, when push is off or
 * the platform is another (`sourceReadsRemotes`), when the name is not valid
 * (`sourceFormProblems` tells that), and while the remotes are not known (`remotes` undefined:
 * loading, or they could not be read), the Master checking it on saving then.
 */
export function sourceRemoteProblem(
  form: Pick<SourceForm, 'platform' | 'push' | 'remote'>,
  remotes: readonly RepoGitRemote[] | undefined,
): string | null {
  if (!sourceReadsRemotes(form) || remotes === undefined) return null;
  const remote = sourceRemote(form);
  if (gitRemoteNameProblem(remote) !== null) return null;
  if (remotes.some((r) => r.name === remote)) return null;
  if (remotes.length === 0) {
    return t({
      zh: `本机仓库还没有 git 远端，推送不了：先用 git remote add ${remote} <地址> 加上远端，再开启 push`,
      en: `The repo's local clone has no git remote yet, so there is nothing to push to: add one with git remote add ${remote} <url> first, then turn push on`,
    });
  }
  const names = join(remotes.map((r) => r.name));
  return t({
    zh: `本机仓库没有名为 ${remote} 的远端（现有的：${names}）：从中选一个，或者用 git remote add ${remote} <地址> 加上它`,
    en: `The repo's local clone has no remote named ${remote} (it has ${names}): choose one of them, or add it with git remote add ${remote} <url>`,
  });
}

/** A remote the form offers for `remote`, its URL beside its name. */
export function remoteOptionLabel(remote: RepoGitRemote): string {
  return remote.url || t({ zh: '（没有地址）', en: '(no URL)' });
}

/**
 * What the form says of the clone's remotes below `remote`: those it has, each with its URL, to
 * choose from; that they could not be read (`failed`), so the Master checks the remote on
 * saving. null while they load, and when the clone has none (`sourceRemoteProblem` says so).
 */
export function sourceRemotesNote(
  remotes: readonly RepoGitRemote[] | undefined,
  failed: boolean,
): string | null {
  if (remotes === undefined) {
    return failed
      ? t({
          zh: '读不到本机仓库的 git 远端，保存时由 Master 检查这个远端在不在',
          en: "Could not read the git remotes of the repo's local clone; the Master checks this one when saving",
        })
      : null;
  }
  if (remotes.length === 0) return null;
  const listed = join(
    remotes.map((r) =>
      r.url
        ? t({ zh: `${r.name}（${r.url}）`, en: `${r.name} (${r.url})` })
        : t({ zh: `${r.name}（没有地址）`, en: `${r.name} (no URL)` }),
    ),
  );
  return t({ zh: `本机仓库的远端：${listed}`, en: `Remotes of the local clone: ${listed}` });
}

/**
 * What is sure to be refused, told before the form is sent: GitLab without `issues_repo`, a pull
 * or merge request without `push`, no template, a scout agent or fallback agent that cannot scout
 * (`scoutAgents`: the options with those the entry names, `scoutAgentOptions`), a fallback agent
 * that is the scout agent itself, and a local backlog repo's push to a remote whose name git would
 * not take (`gitRemoteNameProblem`) or that its clone does not have, among `remotes` once they are
 * known (`sourceRemoteProblem`). The Master checks everything again, so an empty list does not mean
 * it will take the settings.
 */
export function sourceFormProblems(
  form: SourceForm,
  scoutAgents: readonly ScoutAgentOption[],
  remotes?: readonly RepoGitRemote[],
): string[] {
  if (form.platform === 'none') return [];
  const problems: string[] = [];
  if (form.platform === 'gitlab' && form.issuesRepo.trim() === '') {
    problems.push(
      t({
        zh: 'GitLab 必须填 issues_repo（项目路径，如 group/name）',
        en: "GitLab needs issues_repo (the project's path, such as group/name)",
      }),
    );
  }
  if (!form.template) {
    problems.push(t({ zh: '请选一个模板（template）', en: 'Choose a template' }));
  }
  const agent = scoutAgents.find((a) => a.id === form.scoutAgent);
  if (agent && !agent.usable) {
    problems.push(
      t({
        zh: `侦察 Agent ${agent.id} 用不了：侦察要用启用的、能以只读方式运行的 Agent`,
        en: `The scout agent ${agent.id} cannot scout: the scout needs an enabled agent that can run read-only`,
      }),
    );
  }
  if (form.scoutAgent) {
    for (const id of form.scoutFallbackAgents) {
      const fallback = scoutAgents.find((a) => a.id === id);
      if (id === form.scoutAgent) {
        problems.push(
          t({
            zh: `后备 Agent ${id} 就是侦察 Agent 本身，从后备里移除它`,
            en: `The fallback agent ${id} is the scout agent itself; remove it from the fallbacks`,
          }),
        );
      } else if (!fallback?.usable) {
        problems.push(
          t({
            zh: `后备 Agent ${id} 用不了：侦察要用启用的、能以只读方式运行的 Agent`,
            en: `The fallback agent ${id} cannot scout: the scout needs an enabled agent that can run read-only`,
          }),
        );
      }
    }
  }
  const remote = form.remote.trim();
  if (form.platform === 'backlog' && form.push && remote !== '') {
    const problem = gitRemoteNameProblem(remote);
    if (problem !== null) problems.push(problem);
  }
  const missing = sourceRemoteProblem(form, remotes);
  if (missing !== null) problems.push(missing);
  if (form.platform !== 'backlog' && form.byRequest && !form.push) {
    const terms = changeRequestTerms(form.platform);
    problems.push(
      t({
        zh: `deliver: ${terms.deliver} 要求开启 push：开 ${terms.short} 要先把 Run 的分支推送到 ${terms.host}`,
        en: `deliver: ${terms.deliver} needs push: a ${terms.long} needs the Run's branch pushed to ${terms.host}`,
      }),
    );
  }
  return problems;
}

/** Why a save failed, as the form shows it: the Master's problems one by one, or its message. */
export interface SourceSaveFailure {
  error: string;
  problems: string[];
}

/** `err`: what the request threw (an ApiError carries the problems of a 400). */
export function sourceSaveFailure(err: unknown): SourceSaveFailure {
  const message = err instanceof Error ? err.message : String(err);
  const problems =
    err && typeof err === 'object' && 'problems' in err && Array.isArray(err.problems)
      ? err.problems.filter((p): p is string => typeof p === 'string')
      : [];
  if (problems.length === 0) return { error: message, problems: [] };
  return {
    error: t({
      zh: '设置有问题，config.yaml 没有改动：',
      en: 'The settings have problems; config.yaml was left as it was:',
    }),
    problems,
  };
}
