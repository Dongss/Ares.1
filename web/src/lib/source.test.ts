import { afterEach, describe, expect, it } from 'vitest';
import type {
  CliInfo,
  ConfigView,
  RepoGitRemote,
  RepoSourceSettings,
} from '../../../src/api/types.js';
import { AgentSchema, TemplateSchema } from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import { ApiError } from './api.js';
import {
  fallbackAgentChoices,
  fallbackAgentRaised,
  giteaSectionMissing,
  giteaSectionNote,
  giteaUnsupportedNote,
  issuesRepoHint,
  MAX_RISKS,
  maxRiskLabel,
  noScoutAgentNote,
  remoteOptionLabel,
  SOURCE_PLATFORMS,
  type SourceForm,
  scoutAgentLabel,
  scoutAgentOptions,
  sourceCodeHost,
  sourceFormInit,
  sourceFormProblems,
  sourcePlatformFields,
  sourcePlatformHint,
  sourcePlatformLabel,
  sourceReadsRemotes,
  sourceRemote,
  sourceRemoteProblem,
  sourceRemotesNote,
  sourceRequest,
  sourceSaveFailure,
  sourceTemplateOptions,
  templateOptionLabel,
  watchCiNote,
  withScoutAgent,
} from './source.js';

afterEach(() => setLang('zh'));

const template = (id: string, name?: string) =>
  TemplateSchema.parse({ id, ...(name ? { name } : {}), stages: [{ id: 'a', agent: 'coder' }] });
const agent = (id: string, cli: string) => ({ ...AgentSchema.parse({ cli, model: 'm' }), id });

/** A CLI as GET /api/config tells it, not checked on this machine. */
const cliInfo = (cli: string, readOnly: boolean): CliInfo => ({
  cli,
  readOnly,
  bin: null,
  found: null,
  path: null,
  version: null,
  problem: null,
  checkedAt: null,
  checking: false,
});

type View = Pick<ConfigView, 'templates' | 'repoTemplates' | 'agents' | 'clis' | 'repoSources'>;

function view(extra: Partial<View> = {}): View {
  return {
    templates: [template('dev', '开发'), template('docs')],
    repoTemplates: [
      {
        repo: 'app',
        branch: 'main',
        sha: 'abc',
        // `dev` is the home directory's too, so the app's Runs get the home directory's.
        templates: [template('dev', '仓库的开发'), template('e2e', '端到端')],
        files: [],
      },
      { repo: 'other', branch: 'main', sha: 'def', templates: [template('theirs')], files: [] },
    ],
    agents: [
      agent('coder', 'claude-code'),
      agent('cursor', 'cursor-agent'),
      agent('codexer', 'codex'),
    ],
    clis: [cliInfo('claude-code', true), cliInfo('cursor-agent', false), cliInfo('codex', true)],
    repoSources: {},
    ...extra,
  };
}

const settings: RepoSourceSettings = {
  template: 'e2e',
  scout: {
    agent: 'codexer',
    fallback_agents: ['coder'],
    auto: false,
    interval_minutes: 30,
    max_proposals: 2,
  },
  auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 4 },
  auto_merge: true,
  max_run_attempts: 1,
  daily_budget_usd: 12.5,
};

/** A form at the defaults, on `platform`. */
function form(extra: Partial<SourceForm> = {}): SourceForm {
  return { ...sourceFormInit(view(), 'app'), platform: 'backlog', ...extra };
}

describe('what the source form offers', () => {
  it("offers the home directory's templates, then the repo's own it does not shadow", () => {
    expect(sourceTemplateOptions(view(), 'app')).toEqual([
      { id: 'dev', name: '开发', source: 'home' },
      { id: 'docs', name: 'docs', source: 'home' },
      { id: 'e2e', name: '端到端', source: 'repo' },
    ]);
    // Another repo's templates are its own only.
    expect(sourceTemplateOptions(view(), 'solo').map((o) => o.id)).toEqual(['dev', 'docs']);
  });

  it('keeps offering the template set now when it is missing, marked so', () => {
    const options = sourceTemplateOptions(view(), 'app', 'gone');
    expect(options.at(-1)).toEqual({ id: 'gone', name: 'gone', source: 'missing' });
    expect(sourceTemplateOptions(view(), 'app', 'e2e')).toHaveLength(3);
    expect(options.map(templateOptionLabel)).toEqual([
      'dev · 开发（数据目录）',
      'docs（数据目录）',
      'e2e · 端到端（仓库自带）',
      'gone（不存在或无效）',
    ]);
  });

  it('offers for the scout only enabled agents of a CLI that runs read-only', () => {
    expect(scoutAgentOptions(view())).toEqual([
      { id: 'coder', cli: 'claude-code', usable: true },
      { id: 'codexer', cli: 'codex', usable: true },
    ]);
    expect(noScoutAgentNote(view())).toBeNull();
  });

  it('keeps offering the scout agent set now when it cannot scout, marked so', () => {
    const cursor = scoutAgentOptions(view(), 'cursor');
    expect(cursor.at(-1)).toEqual({ id: 'cursor', cli: 'cursor-agent', usable: false });
    const gone = scoutAgentOptions(view(), 'gone');
    expect(gone.at(-1)).toEqual({ id: 'gone', cli: '', usable: false });
    expect(scoutAgentOptions(view(), 'coder')).toHaveLength(2);
    expect([...cursor, ...gone].map(scoutAgentLabel)).toEqual([
      'coder (claude-code)',
      'codexer (codex)',
      'cursor（cursor-agent，不能只读运行）',
      'coder (claude-code)',
      'codexer (codex)',
      'gone（不存在或未启用）',
    ]);
  });

  it('offers as fallback agents those that can scout, neither the scout agent nor chosen', () => {
    const options = scoutAgentOptions(view(), ['cursor', 'gone']);
    expect(options.slice(2)).toEqual([
      { id: 'cursor', cli: 'cursor-agent', usable: false },
      { id: 'gone', cli: '', usable: false },
    ]);
    const ids = (f: Pick<SourceForm, 'scoutAgent' | 'scoutFallbackAgents'>) =>
      fallbackAgentChoices(options, f).map((o) => o.id);
    expect(ids({ scoutAgent: 'coder', scoutFallbackAgents: [] })).toEqual(['codexer']);
    expect(ids({ scoutAgent: 'coder', scoutFallbackAgents: ['codexer'] })).toEqual([]);
    expect(ids({ scoutAgent: '', scoutFallbackAgents: ['cursor'] })).toEqual(['coder', 'codexer']);
  });

  it('keeps the fallback agents in order, without the scout agent', () => {
    expect(fallbackAgentRaised(['a', 'b', 'c'], 2)).toEqual(['a', 'c', 'b']);
    expect(fallbackAgentRaised(['a', 'b', 'c'], 1)).toEqual(['b', 'a', 'c']);
    expect(fallbackAgentRaised(['a', 'b'], 0)).toEqual(['a', 'b']);
    expect(fallbackAgentRaised(['a', 'b'], 5)).toEqual(['a', 'b']);
    const chosen = form({ scoutAgent: 'coder', scoutFallbackAgents: ['codexer', 'x'] });
    expect(withScoutAgent(chosen, 'codexer')).toMatchObject({
      scoutAgent: 'codexer',
      scoutFallbackAgents: ['x'],
    });
    expect(withScoutAgent(chosen, '')).toMatchObject({
      scoutAgent: '',
      scoutFallbackAgents: ['codexer', 'x'],
    });
  });

  it('tells why no agent can scout', () => {
    const noAgent = view({ agents: [agent('cursor', 'cursor-agent')] });
    expect(scoutAgentOptions(noAgent)).toEqual([]);
    expect(noScoutAgentNote(noAgent)).toBe(
      '侦察要以只读方式运行，只能用 claude-code、codex 的 Agent，agents.yaml 里还没有启用的。加一个之后就能在这里选。',
    );
    const noCli = view({ clis: [cliInfo('cursor-agent', false)] });
    expect(noScoutAgentNote(noCli)).toBe(
      '没有能以只读方式运行的 CLI，侦察没法运行，所以不能设置侦察。',
    );
  });
});

describe('what the source form starts from', () => {
  it("starts a repo of no source from the schema's defaults and the first template", () => {
    expect(sourceFormInit(view(), 'app')).toEqual({
      platform: 'none',
      issuesRepo: '',
      template: 'dev',
      scoutAgent: '',
      scoutFallbackAgents: [],
      scoutAuto: true,
      scoutIntervalMinutes: '0',
      scoutMaxProposals: '5',
      maxRisk: 'none',
      maxSize: 'L',
      maxPerDay: '',
      autoMerge: false,
      maxRunAttempts: '3',
      dailyBudgetUsd: '',
      push: false,
      byRequest: false,
      watchCi: false,
      remote: 'origin',
    });
    expect(sourceFormInit(view({ templates: [], repoTemplates: [] }), 'app').template).toBe('');
  });

  it("starts from the repo's entry as loaded", () => {
    const github = view({
      repoSources: {
        app: {
          source: 'github',
          issuesRepo: 'me/app',
          settings: { ...settings, push: true, deliver: 'pr', watch_ci: true },
        },
      },
    });
    expect(sourceFormInit(github, 'app')).toEqual({
      platform: 'github',
      issuesRepo: 'me/app',
      template: 'e2e',
      scoutAgent: 'codexer',
      scoutFallbackAgents: ['coder'],
      scoutAuto: false,
      scoutIntervalMinutes: '30',
      scoutMaxProposals: '2',
      maxRisk: 'low',
      maxSize: 'M',
      maxPerDay: '4',
      autoMerge: true,
      maxRunAttempts: '1',
      dailyBudgetUsd: '12.5',
      push: true,
      byRequest: true,
      watchCi: true,
      remote: 'origin',
    });

    const backlog = view({
      repoSources: {
        app: {
          source: 'backlog',
          settings: { ...settings, scout: null, push: true, remote: 'upstream' },
        },
      },
    });
    expect(sourceFormInit(backlog, 'app')).toMatchObject({
      platform: 'backlog',
      issuesRepo: '',
      scoutAgent: '',
      scoutAuto: true,
      push: true,
      byRequest: false,
      watchCi: false,
      remote: 'upstream',
    });
    const quiet = view({
      repoSources: {
        app: { source: 'backlog', settings: { ...settings, push: false, remote: 'origin' } },
      },
    });
    expect(sourceFormInit(quiet, 'app')).toMatchObject({ push: false, remote: 'origin' });

    const gitlab = view({
      repoSources: {
        app: {
          source: 'gitlab',
          host: 'gitlab.com',
          issuesRepo: 'grp/app',
          settings: { ...settings, push: true, deliver: 'push', watch_ci: false },
        },
      },
    });
    expect(sourceFormInit(gitlab, 'app')).toMatchObject({
      platform: 'gitlab',
      issuesRepo: 'grp/app',
      push: true,
      byRequest: false,
      watchCi: false,
      remote: 'origin',
    });
  });

  it('starts watch_ci from the default when a Master of before it leaves it out', () => {
    const older = view({
      repoSources: {
        app: {
          source: 'github',
          issuesRepo: null,
          // A Master of before watch_ci sends settings without it.
          settings: { ...settings, push: true, deliver: 'push' } as never,
        },
      },
    });
    expect(sourceFormInit(older, 'app').watchCi).toBe(false);
  });
});

describe('Gitea in the source form', () => {
  const giteaView = (deliver: 'push' | 'pr' = 'push', watchCi = false) =>
    view({
      repoSources: {
        app: {
          source: 'gitea',
          url: 'https://codeberg.org',
          issuesRepo: 'org/app',
          settings: { ...settings, push: true, deliver, watch_ci: watchCi },
        },
      },
    });
  const codeberg = { enabled: true, host: 'https://codeberg.org', tokenEnv: 'MY_GITEA_PAT' };
  const noSection = { enabled: false, host: null, tokenEnv: null };

  it('is a platform of its own, with issues_repo required, watch_ci and no deliver', () => {
    expect(SOURCE_PLATFORMS).toEqual(['github', 'gitlab', 'gitea', 'backlog', 'none']);
    expect(sourcePlatformLabel('gitea')).toBe('Gitea');
    expect(sourcePlatformHint('gitea')).toBe(
      '需求是 Gitea（或 Forgejo，比如 Codeberg）上打了 ares1:ready 标签的 issue，写进 config.yaml 的 gitea.repos；Gitea 的地址和 API 令牌在 config.yaml 的 gitea 段里写（url、token_env）',
    );
    expect(sourcePlatformFields('gitea')).toEqual({
      issuesRepo: 'required',
      deliver: false,
      watchCi: true,
    });
    expect(sourcePlatformFields('github')).toEqual({
      issuesRepo: 'optional',
      deliver: true,
      watchCi: true,
    });
    expect(sourcePlatformFields('gitlab')).toEqual({
      issuesRepo: 'required',
      deliver: true,
      watchCi: true,
    });
    for (const platform of ['backlog', 'none'] as const) {
      expect(sourcePlatformFields(platform)).toEqual({
        issuesRepo: null,
        deliver: false,
        watchCi: false,
      });
      expect(sourceCodeHost(platform)).toBeNull();
    }
    expect(sourceCodeHost('gitea')).toBe('gitea');
    expect(issuesRepoHint('gitea')).toEqual({
      hint: 'issue 所在的仓库，按它在 Gitea 上的链接写',
      placeholder: 'owner/name',
    });
    expect(issuesRepoHint('gitlab').placeholder).toBe('group/name');
    // Choosing none takes a repo out of gitea.repos as well.
    expect(sourcePlatformHint('none')).toBe(
      '从 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都删掉，这个仓库不会再有 Run 和侦察',
    );
  });

  it("starts from the repo's Gitea entry, and sends it back with watch_ci but no deliver", () => {
    expect(sourceFormInit(giteaView(), 'app')).toMatchObject({
      platform: 'gitea',
      issuesRepo: 'org/app',
      template: 'e2e',
      push: true,
      byRequest: false,
      watchCi: false,
    });
    expect(sourceRequest(sourceFormInit(giteaView(), 'app'))).toEqual({
      platform: 'gitea',
      issues_repo: 'org/app',
      template: 'e2e',
      scout: {
        agent: 'codexer',
        fallback_agents: ['coder'],
        auto: false,
        interval_minutes: 30,
        max_proposals: 2,
      },
      auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 4 },
      auto_merge: true,
      max_run_attempts: 1,
      daily_budget_usd: 12.5,
      push: true,
    });
    // watch_ci, which the Master reads Gitea's CI for, is kept: saving the form leaves it on.
    const watching = sourceFormInit(giteaView('push', true), 'app');
    expect(watching.watchCi).toBe(true);
    expect(sourceRequest(watching)).toMatchObject({
      platform: 'gitea',
      push: true,
      watch_ci: true,
    });
    // An entry asking for deliver: pr, which Gitea does not support yet, is saved without it.
    const unsupported = sourceFormInit(giteaView('pr', true), 'app');
    expect(unsupported).toMatchObject({ byRequest: true, watchCi: true });
    const sent = sourceRequest(unsupported);
    expect(sent).not.toHaveProperty('deliver');
    expect(sent).toMatchObject({ watch_ci: true });
    // Nor anything carried over from another platform but push, watch_ci and issues_repo.
    expect(
      sourceRequest(
        form({
          platform: 'gitea',
          issuesRepo: ' org/app ',
          push: true,
          byRequest: true,
          watchCi: true,
          remote: 'upstream',
        }),
      ),
    ).toEqual({
      platform: 'gitea',
      issues_repo: 'org/app',
      template: 'dev',
      scout: null,
      push: true,
      watch_ci: true,
    });
    expect(sourceRequest(form({ platform: 'gitea', issuesRepo: 'org/app' }))).toEqual({
      platform: 'gitea',
      issues_repo: 'org/app',
      template: 'dev',
      scout: null,
    });
    // A Gitea repo reads no remotes.
    expect(sourceReadsRemotes(form({ platform: 'gitea', push: true }))).toBe(false);
  });

  it('says watch_ci on Gitea takes effect only with push', () => {
    expect(watchCiNote(form({ platform: 'gitea', watchCi: true }))).toBe(
      '要开 push 才起作用：Master 只读开了 push 的仓库在 Gitea 上的 CI',
    );
    expect(watchCiNote(form({ platform: 'gitea', watchCi: true, push: true }))).toBeNull();
    expect(watchCiNote(form({ platform: 'gitea', watchCi: false }))).toBeNull();
    // Not a problem: the Master takes it, warning only.
    expect(
      sourceFormProblems(
        form({ platform: 'gitea', issuesRepo: 'org/app', watchCi: true }),
        scoutAgentOptions(view()),
      ),
    ).toEqual([]);
    setLang('en');
    expect(watchCiNote(form({ platform: 'gitea', watchCi: true }))).toBe(
      'Takes effect only with push: the Master reads the CI on Gitea of repos with push only',
    );
  });

  it('tells Gitea without issues_repo, or without its section in config.yaml', () => {
    const agents = scoutAgentOptions(view());
    expect(sourceFormProblems(form({ platform: 'gitea', issuesRepo: 'org/app' }), agents)).toEqual(
      [],
    );
    expect(
      sourceFormProblems(form({ platform: 'gitea', issuesRepo: 'org/app' }), agents, [], codeberg),
    ).toEqual([]);
    expect(sourceFormProblems(form({ platform: 'gitea', issuesRepo: ' ' }), agents)).toEqual([
      'Gitea 必须填 issues_repo（仓库路径，如 owner/name）',
    ]);
    expect(
      sourceFormProblems(
        form({ platform: 'gitea', issuesRepo: 'org/app' }),
        agents,
        undefined,
        noSection,
      ),
    ).toEqual([
      'config.yaml 里还没有 gitea 段：先写好 gitea.url 和 gitea.token_env，才能把需求来源设成 Gitea',
    ]);
    // Only Gitea needs the section.
    expect(sourceFormProblems(form(), agents, undefined, noSection)).toEqual([]);
    // Gitea has no deliver to need push.
    expect(
      sourceFormProblems(form({ platform: 'gitea', issuesRepo: 'o/a', byRequest: true }), agents),
    ).toEqual([]);
  });

  it('says which Gitea it is, or that config.yaml needs its section first', () => {
    expect(giteaSectionMissing(undefined)).toBe(false);
    expect(giteaSectionMissing(codeberg)).toBe(false);
    expect(giteaSectionMissing(noSection)).toBe(true);
    expect(giteaSectionNote(undefined)).toBeNull();
    expect(giteaSectionNote(codeberg)).toBe(
      'issue 在 Gitea（codeberg.org） 上（config.yaml 的 gitea.url），Master 从环境变量 MY_GITEA_PAT 读 API 令牌（gitea.token_env）。Gitea 上的 PR 还不支持：deliver 只能是 push。',
    );
    expect(giteaSectionNote(noSection)).toBe(
      'config.yaml 里还没有 gitea 段：先在 config.yaml 里写上 gitea.url（Gitea 或 Forgejo 的地址，如 https://codeberg.org）和 gitea.token_env（Master 从哪个环境变量读 API 令牌，默认 GITEA_TOKEN），保存后再来这里选 Gitea。',
    );
  });

  it('says an entry asking for deliver: pr is not in effect', () => {
    expect(giteaUnsupportedNote(null)).toBeNull();
    expect(giteaUnsupportedNote(giteaView().repoSources.app ?? null)).toBeNull();
    const note =
      'config.yaml 里这个仓库写着 deliver: pr，Gitea 还不支持，所以它的 Gitea 设置现在不生效。按 Gitea 保存后改回 deliver: push，设置就生效了。';
    expect(giteaUnsupportedNote(giteaView('pr').repoSources.app ?? null)).toBe(note);
    expect(giteaUnsupportedNote(giteaView('pr', true).repoSources.app ?? null)).toBe(note);
    // watch_ci is in effect on Gitea: nothing to tell.
    expect(giteaUnsupportedNote(giteaView('push', true).repoSources.app ?? null)).toBeNull();
    // A GitHub repo delivering through pull requests is fine.
    const github = view({
      repoSources: {
        app: {
          source: 'github',
          issuesRepo: null,
          settings: { ...settings, push: true, deliver: 'pr', watch_ci: true },
        },
      },
    });
    expect(giteaUnsupportedNote(github.repoSources.app ?? null)).toBeNull();
  });

  it('in English', () => {
    setLang('en');
    const texts = [
      sourcePlatformHint('gitea'),
      issuesRepoHint('gitea').hint,
      giteaSectionNote(codeberg) ?? '',
      giteaSectionNote(noSection) ?? '',
      giteaUnsupportedNote(giteaView('pr', true).repoSources.app ?? null) ?? '',
      ...sourceFormProblems(form({ platform: 'gitea', issuesRepo: '' }), [], [], noSection),
    ];
    expect(texts).toContain(
      "The issues are on Gitea (codeberg.org) (gitea.url in config.yaml), and the Master reads the API token from the environment variable MY_GITEA_PAT (gitea.token_env). Gitea's pull requests are not supported yet: deliver is push only.",
    );
    expect(texts).toContain(
      'config.yaml gives this repo deliver: pr, which Gitea does not support yet, so its Gitea settings are not in effect. Saving it for Gitea puts deliver back to push, and the settings take effect.',
    );
    expect(texts).toContain("Gitea needs issues_repo (the repo's path, such as owner/name)");
    for (const text of texts) {
      expect(text).not.toBe('');
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });
});

describe('the request the source form sends', () => {
  it('sends only the platform for none', () => {
    expect(sourceRequest(form({ platform: 'none', issuesRepo: 'x/y', push: true }))).toEqual({
      platform: 'none',
    });
  });

  it("leaves out what equals the schema's defaults, and empty number boxes", () => {
    expect(sourceRequest(form())).toEqual({ platform: 'backlog', template: 'dev', scout: null });
    expect(
      sourceRequest(form({ platform: 'github', maxRunAttempts: ' ', scoutMaxProposals: '' })),
    ).toEqual({ platform: 'github', template: 'dev', scout: null });
    // A scout at its defaults: the agent only.
    expect(sourceRequest(form({ scoutAgent: 'coder' }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: { agent: 'coder' },
    });
    // Its fallback agents in the order chosen; without a scout, none.
    expect(
      sourceRequest(form({ scoutAgent: 'coder', scoutFallbackAgents: ['codexer', 'x'] })),
    ).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: { agent: 'coder', fallback_agents: ['codexer', 'x'] },
    });
    expect(sourceRequest(form({ scoutFallbackAgents: ['codexer'] }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
    });
    // The default remote, or none typed, is left out too.
    expect(sourceRequest(form({ push: true, remote: ' origin ' }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
      push: true,
    });
    expect(sourceRequest(form({ push: true, remote: '  ' }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
      push: true,
    });
  });

  it('sends what differs from the defaults, numbers as numbers', () => {
    const changed: Partial<SourceForm> = {
      template: 'e2e',
      scoutAgent: 'codexer',
      scoutAuto: false,
      scoutIntervalMinutes: '30',
      scoutMaxProposals: '2',
      maxRisk: 'mid',
      maxSize: 'S',
      maxPerDay: ' 4 ',
      autoMerge: true,
      maxRunAttempts: '1',
      dailyBudgetUsd: '12.5',
    };
    const fields = {
      template: 'e2e',
      scout: { agent: 'codexer', auto: false, interval_minutes: 30, max_proposals: 2 },
      auto_accept: { max_risk: 'mid', max_size: 'S', max_per_day: 4 },
      auto_merge: true,
      max_run_attempts: 1,
      daily_budget_usd: 12.5,
    };
    expect(sourceRequest(form(changed))).toEqual({ platform: 'backlog', ...fields });
    expect(sourceRequest(form({ ...changed, push: true, remote: ' upstream ' }))).toEqual({
      platform: 'backlog',
      ...fields,
      push: true,
      remote: 'upstream',
    });
    expect(
      sourceRequest(
        form({
          ...changed,
          platform: 'github',
          issuesRepo: ' me/app ',
          push: true,
          byRequest: true,
        }),
      ),
    ).toEqual({ platform: 'github', issues_repo: 'me/app', ...fields, push: true, deliver: 'pr' });
    expect(
      sourceRequest(
        form({
          ...changed,
          platform: 'gitlab',
          issuesRepo: 'grp/app',
          push: true,
          byRequest: true,
        }),
      ),
    ).toEqual({ platform: 'gitlab', issues_repo: 'grp/app', ...fields, push: true, deliver: 'mr' });
  });

  it('sends only the fields of the platform chosen', () => {
    const hosted = { issuesRepo: 'me/app', push: true, byRequest: true };
    // push is every platform's; remote the local backlog's only.
    expect(sourceRequest(form({ ...hosted, platform: 'backlog' }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
      push: true,
    });
    for (const platform of ['github', 'gitlab'] as const) {
      expect(
        sourceRequest(form({ platform, issuesRepo: 'grp/app', push: true, remote: 'upstream' })),
      ).not.toHaveProperty('remote');
    }
    // GitHub works the issues' repo out by itself; GitLab always says it.
    expect(sourceRequest(form({ platform: 'github', issuesRepo: '  ' }))).not.toHaveProperty(
      'issues_repo',
    );
    expect(sourceRequest(form({ platform: 'gitlab', issuesRepo: '' }))).toMatchObject({
      issues_repo: '',
    });
  });

  it("sends watch_ci for the code hosts only, and only when it is not the default's", () => {
    for (const platform of ['github', 'gitlab', 'gitea'] as const) {
      const on = form({ platform, issuesRepo: 'grp/app', push: true, watchCi: true });
      expect(sourceRequest(on), platform).toMatchObject({ push: true, watch_ci: true });
      expect(sourceRequest({ ...on, watchCi: false }), platform).not.toHaveProperty('watch_ci');
      // Without push too: the Master takes it, and warns that it does nothing then.
      expect(sourceRequest({ ...on, push: false }), platform).toMatchObject({ watch_ci: true });
    }
    // The local backlog has no platform CI, and none has nothing at all.
    expect(sourceRequest(form({ platform: 'backlog', push: true, watchCi: true }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
      push: true,
    });
    expect(sourceRequest(form({ platform: 'none', watchCi: true }))).toEqual({ platform: 'none' });
  });

  it('sends back what it started from as the entry was', () => {
    const github = view({
      repoSources: {
        app: {
          source: 'github',
          issuesRepo: null,
          settings: { ...settings, push: true, deliver: 'pr', watch_ci: true },
        },
      },
    });
    expect(sourceRequest(sourceFormInit(github, 'app'))).toEqual({
      platform: 'github',
      template: 'e2e',
      scout: {
        agent: 'codexer',
        fallback_agents: ['coder'],
        auto: false,
        interval_minutes: 30,
        max_proposals: 2,
      },
      auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 4 },
      auto_merge: true,
      max_run_attempts: 1,
      daily_budget_usd: 12.5,
      push: true,
      deliver: 'pr',
      watch_ci: true,
    });

    const backlog = (push: boolean) =>
      view({
        repoSources: {
          app: { source: 'backlog', settings: { ...settings, push, remote: 'upstream' } },
        },
      });
    const entry = {
      template: 'e2e',
      scout: {
        agent: 'codexer',
        fallback_agents: ['coder'],
        auto: false,
        interval_minutes: 30,
        max_proposals: 2,
      },
      auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 4 },
      auto_merge: true,
      max_run_attempts: 1,
      daily_budget_usd: 12.5,
    };
    expect(sourceRequest(sourceFormInit(backlog(true), 'app'))).toEqual({
      platform: 'backlog',
      ...entry,
      push: true,
      remote: 'upstream',
    });
    // Turning push off keeps the remote the entry names, for when it is turned on again.
    expect(sourceRequest(sourceFormInit(backlog(false), 'app'))).toEqual({
      platform: 'backlog',
      ...entry,
      remote: 'upstream',
    });
  });

  it('leaves out a remote that is not valid while push is off, its box hidden', () => {
    expect(sourceRequest(form({ remote: 'a b' }))).toEqual({
      platform: 'backlog',
      template: 'dev',
      scout: null,
    });
    // With push it is sent, though the form tells of it before.
    expect(sourceRequest(form({ push: true, remote: 'a b' }))).toMatchObject({ remote: 'a b' });
  });
});

describe('what the source form tells before sending', () => {
  const agents = scoutAgentOptions(view(), 'cursor');

  it('finds nothing in settings that can work, nor for none', () => {
    expect(sourceFormProblems(form(), agents)).toEqual([]);
    expect(sourceFormProblems(form({ platform: 'github' }), agents)).toEqual([]);
    expect(sourceFormProblems(form({ platform: 'none', template: '' }), agents)).toEqual([]);
    // The backlog has no push to need.
    expect(sourceFormProblems(form({ byRequest: true }), agents)).toEqual([]);
    // No remote typed: the default; without push the remote is not used, and its box is hidden.
    expect(sourceFormProblems(form({ push: true, remote: ' ' }), agents)).toEqual([]);
    expect(sourceFormProblems(form({ push: true, remote: ' my-remote.2 ' }), agents)).toEqual([]);
    expect(sourceFormProblems(form({ remote: '-x' }), agents)).toEqual([]);
    // Code hosts have no remote.
    expect(
      sourceFormProblems(form({ platform: 'github', push: true, remote: '-x' }), agents),
    ).toEqual([]);
  });

  it("tells a local backlog repo's push to a remote whose name git would not take", () => {
    const told = (remote: string) => sourceFormProblems(form({ push: true, remote }), agents);
    expect(told('a b')).toEqual(['远端名 "a b" 不合法：只能包含英文字母、数字和 . _ -']);
    expect(told('team/origin')).toEqual([
      '远端名 "team/origin" 不合法：只能包含英文字母、数字和 . _ -',
    ]);
    expect(told('-x')).toEqual(['远端名 "-x" 不合法：不能以 - 或 . 开头']);
    expect(told('a..b')).toEqual(['远端名 "a..b" 不合法：不能包含 ..']);
    expect(told('x.lock')).toEqual(['远端名 "x.lock" 不合法：不能以 .lock 结尾']);
    expect(told('x'.repeat(101))).toEqual(['远端名太长：最多 100 个字符']);
  });

  it('tells GitLab without issues_repo, a PR or MR without push, no template, a scout that cannot', () => {
    expect(
      sourceFormProblems(
        form({ platform: 'gitlab', issuesRepo: ' ', byRequest: true, template: '' }),
        agents,
      ),
    ).toEqual([
      'GitLab 必须填 issues_repo（项目路径，如 group/name）',
      '请选一个模板（template）',
      'deliver: mr 要求开启 push：开 MR 要先把 Run 的分支推送到 GitLab',
    ]);
    expect(
      sourceFormProblems(
        form({ platform: 'github', byRequest: true, scoutAgent: 'cursor' }),
        agents,
      ),
    ).toEqual([
      '侦察 Agent cursor 用不了：侦察要用启用的、能以只读方式运行的 Agent',
      'deliver: pr 要求开启 push：开 PR 要先把 Run 的分支推送到 GitHub',
    ]);
    expect(
      sourceFormProblems(form({ platform: 'github', byRequest: true, push: true }), agents),
    ).toEqual([]);
  });

  it('tells a fallback agent that cannot scout, or that is the scout agent itself', () => {
    const options = scoutAgentOptions(view(), ['coder', 'cursor', 'gone']);
    const told = (scoutFallbackAgents: string[], scoutAgent = 'coder') =>
      sourceFormProblems(form({ scoutAgent, scoutFallbackAgents }), options);
    expect(told(['codexer'])).toEqual([]);
    expect(told(['cursor', 'gone', 'coder'])).toEqual([
      '后备 Agent cursor 用不了：侦察要用启用的、能以只读方式运行的 Agent',
      '后备 Agent gone 用不了：侦察要用启用的、能以只读方式运行的 Agent',
      '后备 Agent coder 就是侦察 Agent 本身，从后备里移除它',
    ]);
    // Without a scout the fallback agents are not sent, so nothing to tell.
    expect(told(['cursor'], '')).toEqual([]);
  });

  it('notes watch_ci without push, which the Master takes but which does nothing', () => {
    expect(watchCiNote(form({ platform: 'github', watchCi: true }))).toBe(
      '要开 push 才起作用：Master 只读开了 push 的仓库在 GitHub 上的 CI',
    );
    expect(watchCiNote(form({ platform: 'gitlab', watchCi: true }))).toBe(
      '要开 push 才起作用：Master 只读开了 push 的仓库在 GitLab 上的 CI',
    );
    expect(watchCiNote(form({ platform: 'github', watchCi: true, push: true }))).toBeNull();
    expect(watchCiNote(form({ platform: 'github', watchCi: false }))).toBeNull();
    // Platforms without it.
    expect(watchCiNote(form({ platform: 'backlog', watchCi: true }))).toBeNull();
    expect(watchCiNote(form({ platform: 'none', watchCi: true }))).toBeNull();
    // Not a problem: the form can be saved.
    expect(sourceFormProblems(form({ platform: 'github', watchCi: true }), agents)).toEqual([]);
  });
});

describe("the clone's remotes in the source form", () => {
  const agents = scoutAgentOptions(view());
  const remotes = [
    { name: 'origin', url: 'github.com:me/app.git' },
    { name: 'mirror', url: '' },
  ];

  it('takes the default remote, or one named, the clone has', () => {
    expect(sourceRemote(form({ remote: ' ' }))).toBe('origin');
    expect(sourceRemote(form({ remote: ' mirror ' }))).toBe('mirror');
    expect(sourceRemoteProblem(form({ push: true }), remotes)).toBeNull();
    expect(sourceRemoteProblem(form({ push: true, remote: ' ' }), remotes)).toBeNull();
    expect(sourceRemoteProblem(form({ push: true, remote: 'mirror ' }), remotes)).toBeNull();
    expect(sourceFormProblems(form({ push: true, remote: 'mirror' }), agents, remotes)).toEqual([]);
  });

  it('tells a remote the clone lacks, and a clone without remotes', () => {
    expect(sourceRemoteProblem(form({ push: true, remote: 'upstream' }), remotes)).toBe(
      '本机仓库没有名为 upstream 的远端（现有的：origin、mirror）：从中选一个，或者用 git remote add upstream <地址> 加上它',
    );
    expect(sourceRemoteProblem(form({ push: true }), [])).toBe(
      '本机仓库还没有 git 远端，推送不了：先用 git remote add origin <地址> 加上远端，再开启 push',
    );
    // Among the form's problems, so it cannot be saved.
    expect(sourceFormProblems(form({ push: true, remote: 'upstream' }), agents, remotes)).toEqual([
      expect.stringContaining('没有名为 upstream 的远端'),
    ]);
  });

  it('checks nothing while the remotes are not known, without push, or elsewhere', () => {
    expect(sourceRemoteProblem(form({ push: true, remote: 'upstream' }), undefined)).toBeNull();
    expect(sourceFormProblems(form({ push: true, remote: 'upstream' }), agents)).toEqual([]);
    expect(sourceRemoteProblem(form({ remote: 'upstream' }), remotes)).toBeNull();
    expect(sourceRemoteProblem(form({ platform: 'github', push: true }), [])).toBeNull();
    expect(sourceRemoteProblem(form({ platform: 'none', push: true }), [])).toBeNull();
    // A name git would not take is told once, as such.
    expect(sourceFormProblems(form({ push: true, remote: '-x' }), agents, remotes)).toEqual([
      '远端名 "-x" 不合法：不能以 - 或 . 开头',
    ]);
  });

  it('reads the remotes only for a local backlog repo that pushes', () => {
    expect(sourceReadsRemotes(form({ push: true }))).toBe(true);
    expect(sourceReadsRemotes(form({ push: false }))).toBe(false);
    // The Master would run git for remotes nothing asks for.
    for (const platform of ['github', 'gitlab', 'none'] as const) {
      expect(sourceReadsRemotes(form({ platform, push: true }))).toBe(false);
      expect(sourceReadsRemotes(form({ platform, push: false }))).toBe(false);
    }
  });

  it('lists the remotes to choose from, or says they could not be read', () => {
    expect(sourceRemotesNote(remotes, false)).toBe(
      '本机仓库的远端：origin（github.com:me/app.git）、mirror（没有地址）',
    );
    expect(remoteOptionLabel(remotes[0] as RepoGitRemote)).toBe('github.com:me/app.git');
    expect(remoteOptionLabel(remotes[1] as RepoGitRemote)).toBe('（没有地址）');
    // The problem says it already.
    expect(sourceRemotesNote([], false)).toBeNull();
    // Loading.
    expect(sourceRemotesNote(undefined, false)).toBeNull();
    expect(sourceRemotesNote(undefined, true)).toBe(
      '读不到本机仓库的 git 远端，保存时由 Master 检查这个远端在不在',
    );
  });
});

describe('a failed save', () => {
  it("lists the Master's problems one by one, or tells its message", () => {
    expect(sourceSaveFailure(new ApiError('x', 400, ['模板 nope 不存在或无效']))).toEqual({
      error: '设置有问题，config.yaml 没有改动：',
      problems: ['模板 nope 不存在或无效'],
    });
    expect(sourceSaveFailure(new ApiError('配置现在加载不了', 409))).toEqual({
      error: '配置现在加载不了',
      problems: [],
    });
    expect(sourceSaveFailure('boom')).toEqual({ error: 'boom', problems: [] });
  });
});

describe('the source form in English', () => {
  it('has no Chinese left', () => {
    setLang('en');
    const texts = [
      ...SOURCE_PLATFORMS.flatMap((p) => [sourcePlatformLabel(p), sourcePlatformHint(p)]),
      ...MAX_RISKS.map(maxRiskLabel),
      ...sourceTemplateOptions(
        view({
          templates: [template('dev', 'Development')],
          repoTemplates: [
            { repo: 'app', branch: 'main', sha: 'abc', templates: [template('e2e')], files: [] },
          ],
        }),
        'app',
        'gone',
      ).map(templateOptionLabel),
      ...[...scoutAgentOptions(view(), 'cursor'), ...scoutAgentOptions(view(), 'gone')].map(
        scoutAgentLabel,
      ),
      noScoutAgentNote(view({ agents: [] })) ?? '',
      noScoutAgentNote(view({ clis: [] })) ?? '',
      ...sourceFormProblems(
        form({ platform: 'gitlab', template: '', scoutAgent: 'cursor', byRequest: true }),
        scoutAgentOptions(view(), 'cursor'),
      ),
      ...sourceFormProblems(
        form({ scoutAgent: 'coder', scoutFallbackAgents: ['cursor', 'coder'] }),
        scoutAgentOptions(view(), ['coder', 'cursor']),
      ),
      ...sourceFormProblems(form({ platform: 'github', byRequest: true }), []),
      ...sourceFormProblems(form({ push: true, remote: '../x' }), []),
      ...sourceFormProblems(form({ push: true, remote: 'up' }), [], [{ name: 'origin', url: '' }]),
      sourceRemoteProblem(form({ push: true }), []) ?? '',
      sourceRemotesNote(
        [
          { name: 'origin', url: 'https://example.com/a.git' },
          { name: 'b', url: '' },
        ],
        false,
      ) ?? '',
      sourceRemotesNote(undefined, true) ?? '',
      remoteOptionLabel({ name: 'b', url: '' }),
      sourceSaveFailure(new ApiError('x', 400, ['p'])).error,
      watchCiNote(form({ platform: 'gitlab', watchCi: true })) ?? '',
    ];
    expect(texts).toContain(
      'Takes effect only with push: the Master reads the CI on GitLab of repos with push only',
    );
    expect(texts).toContain(
      "The repo's local clone has no remote named up (it has origin): choose one of them, or add it with git remote add up <url>",
    );
    expect(texts).toContain(
      'Remotes of the local clone: origin (https://example.com/a.git), b (no URL)',
    );
    expect(texts).toContain(
      '"../x" is not a valid remote name: it may only contain letters, digits, ., _ and -',
    );
    expect(texts).toContain(
      "deliver: mr needs push: a merge request needs the Run's branch pushed to GitLab",
    );
    expect(texts).toContain(
      'The scout agent cursor cannot scout: the scout needs an enabled agent that can run read-only',
    );
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});
