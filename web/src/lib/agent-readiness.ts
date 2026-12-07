import type { CliInfo, ConfigView } from '../../../src/api/types.js';
import { sourceConfigKey, stageAgentIds } from '../../../src/config/flow.js';
import type { AgentConfig, TemplateFile, WorkflowTemplate } from '../../../src/config/schema.js';
import { join, t } from '../../../src/i18n.js';
import type { EventRow } from '../../../src/store/types.js';
import { cliCheckRow } from './agents.js';

// Whether the Master has agents its work can run with: the panel at the top of the home page and
// the guide's check, from GET /api/config alone. Templates and requirements sources that did not
// load are told with the Master's own problems (`errors`), not judged again here; what is checked
// here is what loading the configuration cannot know: whether the agents' CLIs are on this
// machine (`CliInfo.found`). A CLI not checked yet counts as there, so nothing flashes up while
// the Master looks.

/** What of GET /api/config the check reads. */
export type ReadinessView = Pick<
  ConfigView,
  | 'agents'
  | 'agentEntries'
  | 'clis'
  | 'templates'
  | 'templateFiles'
  | 'repoTemplates'
  | 'repoSources'
  | 'errors'
>;

/** An agent of a stage or a scout, with its CLI. */
export interface AgentWithCli {
  id: string;
  cli: string;
}

/** A stage of a template in use whose agents' CLIs are all missing on this machine. */
export interface StageWithoutCli {
  stage: string;
  agents: AgentWithCli[];
}

/** Something that keeps agents, and so the work that needs them, from running. */
export type AgentProblem =
  /** agents.yaml has no enabled agent (its disabled and invalid ones by id, its own problems). */
  | { kind: 'no_agents'; disabled: string[]; invalid: string[]; fileErrors: string[] }
  /** There are enabled agents, but the CLIs they use are all missing on this machine. */
  | { kind: 'no_cli'; clis: CliInfo[] }
  /**
   * No enabled agent can run read-only on this machine, as assessments, task plans and scouts
   * need: the CLIs that can (`readOnlyClis`), and those of them the enabled agents use but are
   * missing (`missing`).
   */
  | { kind: 'no_read_only'; readOnlyClis: string[]; missing: CliInfo[] }
  /** A template file nothing is loaded from, with the Master's problems of it. */
  | { kind: 'template_off'; file: string; errors: string[] }
  /** A template in use (by id; `file` as the config page names it) with stages no agent can do. */
  | { kind: 'stages_without_cli'; template: string; file: string | null; stages: StageWithoutCli[] }
  /**
   * A repo whose requirements source is disabled while its scout agent is not an enabled one,
   * with the Master's problems of the entry.
   */
  | { kind: 'scout_off'; repo: string; agent: string; errors: string[] }
  /** A repo whose scout agent's CLI is missing on this machine. */
  | { kind: 'scout_without_cli'; repo: string; agent: AgentWithCli };

/**
 * What keeps agents from running, most sweeping first: no enabled agent, no CLI of the enabled
 * agents on this machine, no agent that can run read-only; then the template files that did not
 * load, the templates in use with stages whose agents' CLIs are all missing, and the repos whose
 * scout cannot run. Empty when nothing is in the way. Once every enabled agent's CLI is missing,
 * the stages and scouts are not told one by one: none of them can run.
 */
export function agentProblems(view: ReadinessView): AgentProblem[] {
  const problems: AgentProblem[] = [];
  const enabled = view.agents;
  const cliOf = (cli: string) => view.clis.find((c) => c.cli === cli);
  const missing = (cli: string) => cliOf(cli)?.found === false;

  if (enabled.length === 0) {
    const idsIn = (state: 'disabled' | 'invalid') =>
      view.agentEntries.filter((e) => e.state === state).map((e) => e.id);
    problems.push({
      kind: 'no_agents',
      disabled: idsIn('disabled'),
      invalid: idsIn('invalid'),
      fileErrors: view.errors['agents.yaml'] ?? [],
    });
  }
  const noCli = enabled.length > 0 && enabled.every((a) => missing(a.cli));
  if (noCli) {
    problems.push({ kind: 'no_cli', clis: cliInfos(view.clis, enabled) });
  } else if (enabled.length > 0) {
    const readOnly = enabled.some((a) => {
      const info = cliOf(a.cli);
      // A CLI the Master did not tell of is not known not to be read-only.
      return info === undefined || (info.readOnly && info.found !== false);
    });
    if (!readOnly) {
      problems.push({
        kind: 'no_read_only',
        readOnlyClis: view.clis.filter((c) => c.readOnly).map((c) => c.cli),
        missing: cliInfos(view.clis, enabled).filter((c) => c.readOnly),
      });
    }
  }

  for (const file of allTemplateFiles(view)) {
    // A repo's file an earlier version stands in for still has its template in use.
    if (file.templateId !== null) continue;
    const errors = view.errors[file.key] ?? file.errors;
    problems.push({ kind: 'template_off', file: file.key, errors });
  }

  if (!noCli) {
    for (const { template, file } of templatesInUse(view)) {
      const stages = template.stages.flatMap((stage): StageWithoutCli[] => {
        const agents = stageAgentIds(stage).map((id) => enabled.find((a) => a.id === id));
        // A template that loaded has enabled agents only; any other is not this check's to tell.
        if (agents.length === 0 || !agents.every((a) => a !== undefined && missing(a.cli))) {
          return [];
        }
        return [{ stage: stage.id, agents: agents.map((a) => withCli(a as AgentConfig)) }];
      });
      if (stages.length > 0) {
        problems.push({ kind: 'stages_without_cli', template: template.id, file, stages });
      }
    }
  }

  for (const [repo, source] of Object.entries(view.repoSources)) {
    const scout = source.settings.scout;
    if (!scout) continue;
    const agent = enabled.find((a) => a.id === scout.agent);
    if (!agent) {
      // The Master disables such an entry and says why; with no problems told, it is not this.
      const errors = view.errors[sourceConfigKey(source.source, repo)];
      if (errors) problems.push({ kind: 'scout_off', repo, agent: scout.agent, errors });
    } else if (!noCli && missing(agent.cli)) {
      problems.push({ kind: 'scout_without_cli', repo, agent: withCli(agent) });
    }
  }
  return problems;
}

/** The CLIs the agents use, once each, in the order of the Master's list. */
function cliInfos(clis: readonly CliInfo[], agents: readonly AgentConfig[]): CliInfo[] {
  return clis.filter((c) => agents.some((a) => a.cli === c.cli));
}

function withCli(agent: AgentConfig): AgentWithCli {
  return { id: agent.id, cli: agent.cli };
}

/** The home directory's template files, then each repo's own. */
function allTemplateFiles(view: ReadinessView): TemplateFile[] {
  return [...view.templateFiles, ...view.repoTemplates.flatMap((r) => r.files)];
}

/**
 * The templates Runs may get: the home directory's, then the repos' own but those whose id the
 * home directory also has (it wins), each with its file's key.
 */
function templatesInUse(
  view: ReadinessView,
): { template: WorkflowTemplate; file: string | null }[] {
  const home = new Set(view.templates.map((x) => x.id));
  const fileOf = (files: readonly TemplateFile[], id: string) =>
    files.find((f) => f.templateId === id)?.key ?? null;
  return [
    ...view.templates.map((template) => ({
      template,
      file: fileOf(view.templateFiles, template.id),
    })),
    ...view.repoTemplates.flatMap((r) =>
      r.templates
        .filter((template) => !home.has(template.id))
        .map((template) => ({ template, file: fileOf(r.files, template.id) })),
    ),
  ];
}

// ---- in words -------------------------------------------------------------------------------

/** The heading over the problems, in the language in use. */
export function agentProblemsTitle(problems: readonly AgentProblem[]): string {
  return problems.some((p) => p.kind === 'no_agents' || p.kind === 'no_cli')
    ? t({ zh: '没有能用的 Agent', en: 'No usable agent' })
    : t({ zh: '有的工作跑不起来', en: 'Some work cannot run' });
}

/** One problem in words: a sentence, and the lines that go under it. */
export interface AgentProblemText {
  text: string;
  details: string[];
}

/** A problem in the language in use; the Master's problems are quoted in its own language. */
export function agentProblemText(problem: AgentProblem): AgentProblemText {
  switch (problem.kind) {
    case 'no_agents':
      return {
        text: t({
          zh: 'agents.yaml 里没有启用的 Agent：要 Agent 的阶段和侦察都跑不起来。',
          en: 'agents.yaml has no enabled agent: no stage that needs one and no scout can run.',
        }),
        details: [
          ...(problem.disabled.length > 0
            ? [
                t({
                  zh: `停用的：${join(problem.disabled)}`,
                  en: `Disabled: ${join(problem.disabled)}`,
                }),
              ]
            : []),
          ...(problem.invalid.length > 0
            ? [
                t({
                  zh: `无效的：${join(problem.invalid)}`,
                  en: `Invalid: ${join(problem.invalid)}`,
                }),
              ]
            : []),
          ...problem.fileErrors.map((e) => `agents.yaml${t({ zh: '：', en: ': ' })}${e}`),
        ],
      };
    case 'no_cli':
      return {
        text: t({
          zh: '启用的 Agent 用的 CLI 在本机都没找到或不能执行：它们的 Run 一开始就会失败。',
          en: 'The CLIs the enabled agents use are all missing or not executable on this machine: their Runs fail as soon as they start.',
        }),
        details: problem.clis.map(missingCliNote),
      };
    case 'no_read_only': {
      const { readOnlyClis, missing } = problem;
      if (readOnlyClis.length === 0) {
        return {
          text: t({
            zh: '没有能以只读方式运行的 Agent：需求评估、拆分任务和侦察都要以只读方式运行 Agent，Master 的 CLI 都不支持。',
            en: "No agent can run read-only: assessments, task plans and scouts run their agent read-only, which none of the Master's CLIs supports.",
          }),
          details: [],
        };
      }
      const can = join(readOnlyClis);
      const why =
        missing.length > 0
          ? t({
              zh: `启用的这类 Agent 用的 ${join(missing.map((c) => c.cli))} 在本机用不了`,
              en: `the enabled ones of them use ${join(missing.map((c) => c.cli))}, which cannot be used on this machine`,
            })
          : t({ zh: '启用的 Agent 里没有这类', en: 'none of the enabled agents is one' });
      return {
        text: t({
          zh: `没有能以只读方式运行的 Agent：需求评估、拆分任务和侦察都要以只读方式运行 Agent，只有 ${can} 的 Agent 能这样运行，${why}。`,
          en: `No agent can run read-only: assessments, task plans and scouts run their agent read-only, which only agents of ${can} can do, and ${why}.`,
        }),
        details: missing.map(missingCliNote),
      };
    }
    case 'template_off':
      return {
        text: t({
          zh: `模板文件 ${problem.file} 没有加载，用不了：`,
          en: `Template file ${problem.file} did not load and cannot be used:`,
        }),
        details: problem.errors,
      };
    case 'stages_without_cli': {
      const where = problem.file
        ? t({
            zh: `模板 ${problem.template}（${problem.file}）`,
            en: `template ${problem.template} (${problem.file})`,
          })
        : t({ zh: `模板 ${problem.template}`, en: `template ${problem.template}` });
      const n = problem.stages.length;
      return {
        text: t({
          zh: `${where}有阶段的 Agent 用的 CLI 在本机都用不了，Run 到了这些阶段会失败：`,
          en: `In ${where}, the agents of ${n === 1 ? 'a stage use CLIs' : `${n} stages use CLIs`} that cannot be used on this machine, so Runs fail there:`,
        }),
        details: problem.stages.map((s) => {
          const agents = join(
            s.agents.map((a) => t({ zh: `${a.id}（${a.cli}）`, en: `${a.id} (${a.cli})` })),
          );
          return t({ zh: `阶段 ${s.stage}：${agents}`, en: `Stage ${s.stage}: ${agents}` });
        }),
      };
    }
    case 'scout_off':
      // The problems are all those of the repo's entry: the scout's agent is one of them, not
      // necessarily the cause of the rest (deliver: pr without push, say).
      return {
        text: t({
          zh: `仓库 ${problem.repo} 的需求来源停用了（其中侦察用的 Agent ${problem.agent} 用不了）：`,
          en: `The requirements source of repo ${problem.repo} is disabled (among other things, its scout agent ${problem.agent} cannot be used):`,
        }),
        details: problem.errors,
      };
    case 'scout_without_cli':
      return {
        text: t({
          zh: `仓库 ${problem.repo} 的侦察用的 Agent ${problem.agent.id}，它的 CLI ${problem.agent.cli} 在本机用不了，侦察会失败。`,
          en: `The scout agent ${problem.agent.id} of repo ${problem.repo} uses ${problem.agent.cli}, which cannot be used on this machine, so scouting fails.`,
        }),
        details: [],
      };
  }
}

/** What to do about a missing CLI, as the Agent page says it. */
function missingCliNote(cli: CliInfo): string {
  return cliCheckRow(cli).note ?? cli.cli;
}

/** Some problem is fixed on the config page (a template, a requirements source), not on Agents. */
export function agentProblemsNeedConfig(problems: readonly AgentProblem[]): boolean {
  return problems.some((p) => p.kind === 'template_off' || p.kind === 'scout_off');
}

/** What to do, under the problems. */
export function agentProblemsHint(): string {
  return t({
    zh: '在 Agent 页可以新增、启用 Agent；装好 CLI 后在那里点「重新检查」。问题都解决后，这条提示会自己消失。',
    en: 'Add or enable agents on the Agent page; once a CLI is installed, choose "Check again" there. This notice goes away by itself once nothing is in the way.',
  });
}

/** Events after which the problems may have changed: agents.yaml edited, the config reloaded. */
export function agentProblemsOutdatedBy(e: Pick<EventRow, 'type'>): boolean {
  return e.type === 'agents.changed' || e.type.startsWith('config.');
}
