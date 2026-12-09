import { afterEach, describe, expect, it } from 'vitest';
import type { CliInfo, RepoSourceView, RepoTemplatesView } from '../../../src/api/types.js';
import {
  type AgentConfig,
  type AgentEntry,
  AgentSchema,
  ScoutConfigSchema,
  type TemplateFile,
  TemplateSchema,
} from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import {
  type AgentProblem,
  agentProblems,
  agentProblemsHint,
  agentProblemsNeedConfig,
  agentProblemsOutdatedBy,
  agentProblemsTitle,
  agentProblemText,
  type ReadinessView,
} from './agent-readiness.js';

const HAN = /[一-鿿]/;

const agent = (id: string, cli = 'claude-code'): AgentConfig => ({
  ...AgentSchema.parse({ cli, model: 'opus' }),
  id,
});

const entry = (id: string, state: AgentEntry['state'], cli = 'claude-code'): AgentEntry => ({
  id,
  state,
  config: state === 'invalid' ? null : { ...agent(id, cli), enabled: state === 'enabled' },
  rawCli: cli,
  rawModel: 'opus',
  rawEnabled: null,
  errors: state === 'invalid' ? ['model: 必填'] : [],
  warnings: [],
});

/** A CLI as the check on this machine found it: there, missing, or not checked yet (null). */
const cli = (name: string, found: boolean | null, extra: Partial<CliInfo> = {}): CliInfo => ({
  cli: name,
  readOnly: name !== 'cursor-agent',
  bin: name === 'claude-code' ? 'claude' : name,
  found,
  path: found ? `/usr/local/bin/${name}` : null,
  version: found ? '1.0.0' : null,
  problem: found === false ? 'not_found' : null,
  checkedAt: found === null ? null : '2026-12-07T00:00:00.000Z',
  checking: false,
  ...extra,
});

/** The default self-dev template's stages, as their agents go. */
const selfDev = TemplateSchema.parse({
  id: 'self-dev',
  stages: [
    { id: 'assess', kind: 'assess', agent: 'claude-reviewer' },
    { id: 'code', agent: 'claude-coder' },
    { id: 'verify', kind: 'command' },
    { id: 'review', kind: 'review', agent: 'claude-reviewer' },
    { id: 'merge', kind: 'merge' },
  ],
});

const file = (key: string, templateId: string | null, errors: string[] = []): TemplateFile => ({
  key,
  file: key.slice(key.lastIndexOf('/') + 1),
  path: key,
  source: '',
  templateId,
  errors,
  warnings: [],
});

/** The configuration of a fresh Master: the default agents and template, every CLI there. */
const view = (over: Partial<ReadinessView> = {}): ReadinessView => ({
  agents: [agent('claude-coder'), agent('claude-reviewer')],
  agentEntries: [entry('claude-coder', 'enabled'), entry('claude-reviewer', 'enabled')],
  clis: [cli('claude-code', true), cli('cursor-agent', true), cli('codex', true)],
  templates: [selfDev],
  templateFiles: [file('workflows/self-dev.yaml', 'self-dev')],
  repoTemplates: [],
  repoSources: {},
  errors: {},
  ...over,
});

const backlog = (scoutAgent: string | null): RepoSourceView => ({
  source: 'backlog',
  settings: {
    template: 'self-dev',
    scout: scoutAgent === null ? null : ScoutConfigSchema.parse({ agent: scoutAgent }),
    auto_accept: { max_risk: 'low', max_size: 'L', max_per_day: null },
    auto_merge: true,
    max_run_attempts: 3,
    daily_budget_usd: null,
    push: false,
    remote: 'origin',
  },
});

const texts = (problems: AgentProblem[]) => problems.map((p) => agentProblemText(p));

describe('agentProblems', () => {
  afterEach(() => setLang('zh'));

  it('finds nothing when the agents, their CLIs and the templates can all run', () => {
    expect(agentProblems(view())).toEqual([]);
  });

  it('counts a CLI not checked yet as there, so that nothing flashes up meanwhile', () => {
    const checking = view({
      clis: [cli('claude-code', null, { checking: true }), cli('codex', null)],
    });
    expect(agentProblems(checking)).toEqual([]);
    // A Master that tells no CLIs (its adapters start none) has nothing to say either.
    expect(agentProblems(view({ clis: [] }))).toEqual([]);
  });

  it('says so when only claude-code agents are configured and claude is not installed', () => {
    const missing = view({ clis: [cli('claude-code', false), cli('codex', true)] });
    const problems = agentProblems(missing);
    // Every stage and scout fails with them, so they are not told one by one.
    expect(problems).toEqual([{ kind: 'no_cli', clis: [cli('claude-code', false)] }]);
    expect(agentProblemsTitle(problems)).toBe('没有能用的 Agent');
    expect(texts(problems)).toEqual([
      {
        text: '启用的 Agent 用的 CLI 在本机都没找到或不能执行：它们的 Run 一开始就会失败。',
        details: [
          '没找到 claude：安装它，或在 config.yaml 的 bins 里写路径（键是 claude-code），改了 bins 要重启 Master。',
        ],
      },
    ]);
    expect(agentProblemsNeedConfig(problems)).toBe(false);
  });

  it('tells a CLI that cannot be executed apart from one not found', () => {
    const broken = cli('claude-code', false, {
      problem: 'not_executable',
      path: '/opt/claude',
    });
    const [problem] = agentProblems(view({ clis: [broken] }));
    expect(problem && agentProblemText(problem).details).toEqual([
      '/opt/claude 不能执行：给它加上执行权限，或在 config.yaml 的 bins 里写别的路径（键是 claude-code），改了 bins 要重启 Master。',
    ]);
  });

  it('says agents.yaml has no enabled agent, with the disabled and invalid ones', () => {
    const none = view({
      agents: [],
      agentEntries: [entry('claude-coder', 'disabled'), entry('typo', 'invalid')],
      templates: [],
      templateFiles: [
        file('workflows/self-dev.yaml', null, [
          '阶段 assess：Agent claude-reviewer 不存在或未启用',
          '阶段 code：Agent claude-coder 不存在或未启用',
        ]),
      ],
    });
    const problems = agentProblems(none);
    expect(problems).toEqual([
      { kind: 'no_agents', disabled: ['claude-coder'], invalid: ['typo'], fileErrors: [] },
      {
        kind: 'template_off',
        file: 'workflows/self-dev.yaml',
        errors: [
          '阶段 assess：Agent claude-reviewer 不存在或未启用',
          '阶段 code：Agent claude-coder 不存在或未启用',
        ],
      },
    ]);
    expect(agentProblemsTitle(problems)).toBe('没有能用的 Agent');
    expect(texts(problems)[0]).toEqual({
      text: 'agents.yaml 里没有启用的 Agent：要 Agent 的阶段和侦察都跑不起来。',
      details: ['停用的：claude-coder', '无效的：typo'],
    });
    // An agents.yaml that does not load at all has no entries; its own problems say why.
    const [broken] = agentProblems(
      view({ agents: [], agentEntries: [], errors: { 'agents.yaml': ['agents: 应为对象'] } }),
    );
    expect(broken && agentProblemText(broken).details).toEqual(['agents.yaml：agents: 应为对象']);
  });

  it("lists the files of templates that did not load with the Master's own problems", () => {
    // Disabling claude-reviewer: the Master disables the template that uses it, and says where.
    const disabled = view({
      agents: [agent('claude-coder')],
      agentEntries: [entry('claude-coder', 'enabled'), entry('claude-reviewer', 'disabled')],
      templates: [],
      templateFiles: [file('workflows/self-dev.yaml', null)],
      repoTemplates: [
        {
          repo: 'app',
          branch: 'main',
          sha: 'abc',
          templates: [],
          files: [file('app:.ares1/workflows/web.yaml', null)],
        },
      ],
      errors: {
        'workflows/self-dev.yaml': [
          '阶段 assess：Agent claude-reviewer 不存在或未启用',
          '阶段 review：Agent claude-reviewer 不存在或未启用',
        ],
        'app:.ares1/workflows/web.yaml': ['阶段 code：Agent gone 不存在或未启用'],
      },
    });
    const problems = agentProblems(disabled);
    expect(problems.map((p) => p.kind)).toEqual(['template_off', 'template_off']);
    expect(agentProblemsTitle(problems)).toBe('有的工作跑不起来');
    expect(texts(problems)).toEqual([
      {
        text: '模板文件 workflows/self-dev.yaml 没有加载，用不了：',
        details: [
          '阶段 assess：Agent claude-reviewer 不存在或未启用',
          '阶段 review：Agent claude-reviewer 不存在或未启用',
        ],
      },
      {
        text: '模板文件 app:.ares1/workflows/web.yaml 没有加载，用不了：',
        details: ['阶段 code：Agent gone 不存在或未启用'],
      },
    ]);
    expect(agentProblemsNeedConfig(problems)).toBe(true);
  });

  it('leaves out a repo file an earlier version stands in for: its template is in use', () => {
    const lastGood: RepoTemplatesView = {
      repo: 'app',
      branch: 'main',
      sha: 'abc',
      templates: [{ ...selfDev, id: 'web' }],
      files: [file('app:.ares1/workflows/web.yaml', 'web', ['stages: 至少一个'])],
    };
    expect(agentProblems(view({ repoTemplates: [lastGood] }))).toEqual([]);
  });

  it('names the template and the stages whose agents all have no CLI on this machine', () => {
    const mixed = view({
      agents: [agent('claude-coder'), agent('claude-reviewer'), agent('codex-coder', 'codex')],
      clis: [cli('claude-code', false), cli('codex', true)],
      templates: [
        TemplateSchema.parse({
          id: 'pick',
          stages: [
            { id: 'code', agent_candidates: ['claude-coder', 'codex-coder'] },
            { id: 'review', kind: 'review', agent: 'claude-reviewer' },
            { id: 'accept', kind: 'acceptance', agent_candidates: ['claude-coder'] },
          ],
        }),
      ],
      templateFiles: [file('workflows/pick.yaml', 'pick')],
    });
    const problems = agentProblems(mixed);
    // The coding stage still has codex-coder, so only the other two are told.
    expect(problems).toEqual([
      {
        kind: 'stages_without_cli',
        template: 'pick',
        file: 'workflows/pick.yaml',
        stages: [
          { stage: 'review', agents: [{ id: 'claude-reviewer', cli: 'claude-code' }] },
          { stage: 'accept', agents: [{ id: 'claude-coder', cli: 'claude-code' }] },
        ],
      },
    ]);
    expect(texts(problems)).toEqual([
      {
        text: '模板 pick（workflows/pick.yaml）有阶段的 Agent 用的 CLI 在本机都用不了，Run 到了这些阶段会失败：',
        details: [
          '阶段 review：claude-reviewer（claude-code）',
          '阶段 accept：claude-coder（claude-code）',
        ],
      },
    ]);
    expect(agentProblemsTitle(problems)).toBe('有的工作跑不起来');
  });

  it("checks a repo's own templates, but not those the home directory's override", () => {
    const repoTemplate = TemplateSchema.parse({
      id: 'web',
      stages: [{ id: 'code', agent: 'cursor-coder' }],
    });
    const shadowed = TemplateSchema.parse({
      id: 'self-dev',
      stages: [{ id: 'code', agent: 'cursor-coder' }],
    });
    const problems = agentProblems(
      view({
        agents: [
          agent('claude-coder'),
          agent('claude-reviewer'),
          agent('cursor-coder', 'cursor-agent'),
        ],
        clis: [cli('claude-code', true), cli('cursor-agent', false)],
        repoTemplates: [
          {
            repo: 'app',
            branch: 'main',
            sha: 'abc',
            templates: [repoTemplate, shadowed],
            files: [
              file('app:.ares1/workflows/web.yaml', 'web'),
              { ...file('app:.ares1/workflows/self-dev.yaml', 'self-dev'), shadowed: true },
            ],
          },
        ],
      }),
    );
    expect(problems).toEqual([
      {
        kind: 'stages_without_cli',
        template: 'web',
        file: 'app:.ares1/workflows/web.yaml',
        stages: [{ stage: 'code', agents: [{ id: 'cursor-coder', cli: 'cursor-agent' }] }],
      },
    ]);
  });

  it('says when no enabled agent can run read-only on this machine', () => {
    // Only cursor-agent agents: they cannot run read-only at all.
    const cursorOnly = view({
      agents: [agent('cursor-coder', 'cursor-agent')],
      templates: [],
      templateFiles: [],
    });
    const problems = agentProblems(cursorOnly);
    expect(problems).toEqual([
      { kind: 'no_read_only', readOnlyClis: ['claude-code', 'codex'], missing: [] },
    ]);
    expect(texts(problems)[0]?.text).toBe(
      '没有能以只读方式运行的 Agent：需求评估、拆分任务和侦察都要以只读方式运行 Agent，只有 claude-code、codex 的 Agent 能这样运行，启用的 Agent 里没有这类。',
    );
    // claude-code agents too, but claude is not installed.
    const missing = agentProblems(
      view({
        agents: [agent('cursor-coder', 'cursor-agent'), agent('claude-reviewer')],
        clis: [cli('claude-code', false), cli('cursor-agent', true), cli('codex', true)],
        templates: [],
        templateFiles: [],
      }),
    );
    expect(missing).toEqual([
      {
        kind: 'no_read_only',
        readOnlyClis: ['claude-code', 'codex'],
        missing: [cli('claude-code', false)],
      },
    ]);
    expect(texts(missing)[0]?.text).toContain('启用的这类 Agent 用的 claude-code 在本机用不了。');
    // A read-only agent whose CLI is still being checked counts as able to.
    expect(
      agentProblems(
        view({
          agents: [agent('cursor-coder', 'cursor-agent'), agent('claude-reviewer')],
          clis: [cli('claude-code', null), cli('cursor-agent', true)],
          templates: [],
          templateFiles: [],
        }),
      ),
    ).toEqual([]);
  });

  it("tells repos whose scout cannot run, with the Master's problems of a disabled entry", () => {
    const problems = agentProblems(
      view({
        agents: [
          agent('claude-coder'),
          agent('claude-reviewer'),
          agent('cursor-scout', 'cursor-agent'),
        ],
        clis: [cli('claude-code', true), cli('cursor-agent', false)],
        repoSources: {
          off: backlog('gone'),
          nocli: backlog('cursor-scout'),
          fine: backlog('claude-reviewer'),
          none: backlog(null),
        },
        errors: {
          'config.yaml#backlog.repos.off': ['侦察用的 Agent gone 不存在或未启用'],
        },
      }),
    );
    expect(problems).toEqual([
      {
        kind: 'scout_off',
        repo: 'off',
        agent: 'gone',
        errors: ['侦察用的 Agent gone 不存在或未启用'],
      },
      {
        kind: 'scout_without_cli',
        repo: 'nocli',
        agent: { id: 'cursor-scout', cli: 'cursor-agent' },
      },
    ]);
    expect(texts(problems)).toEqual([
      {
        text: '仓库 off 的需求来源停用了（其中侦察用的 Agent gone 用不了）：',
        details: ['侦察用的 Agent gone 不存在或未启用'],
      },
      {
        text: '仓库 nocli 的侦察用的 Agent cursor-scout，它的 CLI cursor-agent 在本机用不了，侦察会失败。',
        details: [],
      },
    ]);
    expect(agentProblemsNeedConfig(problems)).toBe(true);
  });

  it("lists every problem of the scout's entry under a title that blames none of them on it", () => {
    const entryErrors = ['侦察用的 Agent gone 不存在或未启用', 'deliver: pr 要求 push: true'];
    const problems = agentProblems(
      view({
        repoSources: { off: backlog('gone') },
        errors: { 'config.yaml#backlog.repos.off': entryErrors },
      }),
    );
    expect(texts(problems)).toEqual([
      {
        text: '仓库 off 的需求来源停用了（其中侦察用的 Agent gone 用不了）：',
        details: entryErrors,
      },
    ]);
    setLang('en');
    expect(texts(problems)[0]?.text).toBe(
      'The requirements source of repo off is disabled (among other things, its scout agent gone cannot be used):',
    );
  });

  it('goes by the entry of the source the repo takes its requirements from', () => {
    const github: RepoSourceView = {
      source: 'github',
      issuesRepo: null,
      settings: { ...backlog('gone').settings, deliver: 'push', push: false, watch_ci: false },
    };
    const problems = agentProblems(
      view({
        repoSources: { app: github },
        // A problem of the same name under another source is not this entry's.
        errors: { 'config.yaml#backlog.repos.app': ['仓库 app 已经在 github.repos 里'] },
      }),
    );
    expect(problems).toEqual([]);
    expect(
      agentProblems(
        view({
          repoSources: { app: github },
          errors: { 'config.yaml#github.repos.app': ['侦察用的 Agent gone 不存在或未启用'] },
        }),
      ).map((p) => p.kind),
    ).toEqual(['scout_off']);
  });

  it('is gone once the problems are fixed', () => {
    const broken = view({ clis: [cli('claude-code', false)] });
    expect(agentProblems(broken)).toHaveLength(1);
    expect(agentProblems({ ...broken, clis: [cli('claude-code', true)] })).toEqual([]);
  });

  it('reloads after agents.yaml is edited and the configuration reloads', () => {
    expect(agentProblemsOutdatedBy({ type: 'agents.changed' })).toBe(true);
    expect(agentProblemsOutdatedBy({ type: 'config.reloaded' })).toBe(true);
    expect(agentProblemsOutdatedBy({ type: 'config.reload_failed' })).toBe(true);
    expect(agentProblemsOutdatedBy({ type: 'run.status' })).toBe(false);
  });

  it('speaks English with no Chinese left', () => {
    setLang('en');
    const all = agentProblems(
      view({
        agents: [],
        agentEntries: [entry('claude-coder', 'disabled'), entry('typo', 'invalid')],
        errors: { 'agents.yaml': ['agents: expected an object'] },
      }),
    );
    const problems: AgentProblem[] = [
      ...all,
      { kind: 'no_cli', clis: [cli('claude-code', false)] },
      { kind: 'no_read_only', readOnlyClis: ['claude-code', 'codex'], missing: [] },
      { kind: 'no_read_only', readOnlyClis: ['claude-code'], missing: [cli('claude-code', false)] },
      { kind: 'no_read_only', readOnlyClis: [], missing: [] },
      { kind: 'template_off', file: 'workflows/self-dev.yaml', errors: [] },
      {
        kind: 'stages_without_cli',
        template: 'pick',
        file: 'workflows/pick.yaml',
        stages: [
          { stage: 'review', agents: [{ id: 'claude-reviewer', cli: 'claude-code' }] },
          {
            stage: 'code',
            agents: [
              { id: 'a', cli: 'claude-code' },
              { id: 'b', cli: 'codex' },
            ],
          },
        ],
      },
      {
        kind: 'stages_without_cli',
        template: 'one',
        file: null,
        stages: [{ stage: 'code', agents: [{ id: 'a', cli: 'claude-code' }] }],
      },
      { kind: 'scout_off', repo: 'app', agent: 'gone', errors: [] },
      { kind: 'scout_without_cli', repo: 'app', agent: { id: 's', cli: 'codex' } },
    ];
    const words = [
      agentProblemsTitle(problems),
      agentProblemsTitle([{ kind: 'template_off', file: 'x', errors: [] }]),
      agentProblemsHint(),
      ...texts(problems).flatMap((p) => [p.text, ...p.details]),
    ];
    for (const w of words) expect(w).not.toMatch(HAN);
    expect(agentProblemsTitle(problems)).toBe('No usable agent');
    expect(texts(problems)[0]).toEqual({
      text: 'agents.yaml has no enabled agent: no stage that needs one and no scout can run.',
      details: [
        'Disabled: claude-coder',
        'Invalid: typo',
        'agents.yaml: agents: expected an object',
      ],
    });
    expect(texts(problems).find((p) => p.text.startsWith('In template pick'))).toEqual({
      text: 'In template pick (workflows/pick.yaml), the agents of 2 stages use CLIs that cannot be used on this machine, so Runs fail there:',
      details: [
        'Stage review: claude-reviewer (claude-code)',
        'Stage code: a (claude-code), b (codex)',
      ],
    });
    expect(texts(problems).find((p) => p.text.startsWith('In template one'))?.text).toBe(
      'In template one, the agents of a stage use CLIs that cannot be used on this machine, so Runs fail there:',
    );
  });
});
