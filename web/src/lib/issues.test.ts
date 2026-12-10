import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { BacklogRepoStatus } from '../../../src/api/types.js';
import { type ProposalSize, type Risk, repoDeliversByPr } from '../../../src/config/flow.js';
import {
  BacklogSchema,
  GiteaSchema,
  GitHubSchema,
  GitLabSchema,
} from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import {
  acceptRanges,
  autoAcceptText,
  backlogExample,
  backlogPushText,
  budgetText,
  CATEGORY,
  deliveryText,
  fallbackAgentText,
  GITHUB,
  gapsByGoal,
  gapsHeading,
  giteaExample,
  githubExample,
  gitlabExample,
  hostAccessText,
  hostExample,
  hostLabel,
  hostSetupText,
  issuesUrl,
  issueUrl,
  linksFilterLabels,
  newIssueUrl,
  otherSourcesText,
  platformName,
  proposalKindsText,
  RISK,
  remoteSyncLines,
  SCOUT_STATUS,
  scoutAgentsText,
  scoutFallbackText,
  scoutGoalBlocker,
  scoutGoalText,
  scoutPlan,
  scoutWaitText,
  sourceHost,
  upgradeText,
} from './issues.js';

describe('links to a code host', () => {
  afterEach(() => setLang('zh'));
  const gitlab = { platform: 'gitlab', host: 'gitlab.example.com:8443' } as const;

  it('links to open issues on GitHub, with a label', () => {
    expect(issuesUrl(GITHUB, 'me/demo')).toBe(
      'https://github.com/me/demo/issues?q=is%3Aissue%20is%3Aopen',
    );
    expect(issuesUrl(GITHUB, 'me/demo', 'ares1:proposal')).toBe(
      'https://github.com/me/demo/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22ares1%3Aproposal%22',
    );
    expect(newIssueUrl(GITHUB, 'me/demo', 'ares1:ready')).toBe(
      'https://github.com/me/demo/issues/new?labels=ares1%3Aready',
    );
    expect(issueUrl(GITHUB, 'me/demo', 12)).toBe('https://github.com/me/demo/issues/12');
  });

  it('links to open issues on GitLab, by its host and the project path with subgroups', () => {
    expect(issuesUrl(gitlab, 'grp/sub/demo')).toBe(
      'https://gitlab.example.com:8443/grp/sub/demo/-/issues?state=opened',
    );
    expect(issuesUrl(gitlab, 'grp/sub/demo', 'ares1:proposal')).toBe(
      'https://gitlab.example.com:8443/grp/sub/demo/-/issues?state=opened&label_name[]=ares1%3Aproposal',
    );
    expect(issueUrl(gitlab, 'grp/sub/demo', 12)).toBe(
      'https://gitlab.example.com:8443/grp/sub/demo/-/issues/12',
    );
    // gitlab.com when the status gives no host.
    expect(issueUrl({ platform: 'gitlab', host: null }, 'grp/demo', 3)).toBe(
      'https://gitlab.com/grp/demo/-/issues/3',
    );
  });

  it('opens a new GitLab issue with the label added by a quick action', () => {
    const url = newIssueUrl(gitlab, 'grp/sub/demo', 'ares1:ready');
    expect(url).toBe(
      'https://gitlab.example.com:8443/grp/sub/demo/-/issues/new?issue[description]=%2Flabel%20~%22ares1%3Aready%22',
    );
    expect(new URL(url).searchParams.get('issue[description]')).toBe('/label ~"ares1:ready"');
  });

  it('names the platform, GitLab with its host, in both languages', () => {
    expect(platformName('github')).toBe('GitHub');
    expect(platformName('gitlab')).toBe('GitLab');
    expect(hostLabel(GITHUB)).toBe('GitHub');
    expect(hostLabel(gitlab)).toBe('GitLab（gitlab.example.com:8443）');
    expect(hostLabel({ platform: 'gitlab', host: null })).toBe('GitLab（gitlab.com）');
    setLang('en');
    expect(hostLabel(gitlab)).toBe('GitLab (gitlab.example.com:8443)');
  });

  const gitea = { platform: 'gitea', host: 'https://git.example.com:3000/gitea' } as const;

  it('links to issues on a Gitea under its address, never on github.com', () => {
    expect(issuesUrl(gitea, 'org/demo')).toBe('https://git.example.com:3000/gitea/org/demo/issues');
    // Gitea's links filter labels by id only, so the label is left out.
    expect(issuesUrl(gitea, 'org/demo', 'ares1:proposal')).toBe(
      'https://git.example.com:3000/gitea/org/demo/issues',
    );
    expect(newIssueUrl(gitea, 'org/demo', 'ares1:ready')).toBe(
      'https://git.example.com:3000/gitea/org/demo/issues/new',
    );
    expect(issueUrl(gitea, 'org/demo', 12)).toBe(
      'https://git.example.com:3000/gitea/org/demo/issues/12',
    );
    const codeberg = { platform: 'gitea', host: 'https://codeberg.org' } as const;
    expect(issueUrl(codeberg, 'me/tool', 3)).toBe('https://codeberg.org/me/tool/issues/3');
    for (const url of [
      issuesUrl(codeberg, 'me/tool', 'ares1:proposal'),
      newIssueUrl(codeberg, 'me/tool', 'ares1:ready'),
      issueUrl(codeberg, 'me/tool', 3),
    ]) {
      expect(url).not.toContain('github.com');
    }
  });

  it('names Gitea with its address, in both languages', () => {
    expect(platformName('gitea')).toBe('Gitea');
    expect(hostLabel(gitea)).toBe('Gitea（git.example.com:3000/gitea）');
    expect(hostLabel({ platform: 'gitea', host: 'https://codeberg.org' })).toBe(
      'Gitea（codeberg.org）',
    );
    expect(hostLabel({ platform: 'gitea', host: 'http://10.0.0.5:3000' })).toBe(
      'Gitea（10.0.0.5:3000）',
    );
    expect(hostLabel({ platform: 'gitea', host: null })).toBe('Gitea');
    setLang('en');
    expect(hostLabel(gitea)).toBe('Gitea (git.example.com:3000/gitea)');
  });

  it("takes a repo's code host from where its requirements come from", () => {
    const settings = {
      template: 'dev',
      scout: null,
      auto_accept: { max_risk: 'none', max_size: 'L', max_per_day: null },
      auto_merge: false,
      max_run_attempts: 3,
      daily_budget_usd: null,
      push: false,
      deliver: 'push',
      watch_ci: false,
    } as const;
    expect(sourceHost({ source: 'github', issuesRepo: null, settings })).toEqual(GITHUB);
    expect(
      sourceHost({ source: 'gitlab', host: 'gitlab.example.com', issuesRepo: 'g/a', settings }),
    ).toEqual({ platform: 'gitlab', host: 'gitlab.example.com' });
    expect(
      sourceHost({ source: 'gitea', url: 'https://codeberg.org', issuesRepo: 'o/a', settings }),
    ).toEqual({ platform: 'gitea', host: 'https://codeberg.org' });
  });
});

describe('what a code host needs on this machine', () => {
  afterEach(() => setLang('zh'));

  it('says gh, glab, or the variable of the Gitea token, never a CLI for Gitea', () => {
    expect(hostSetupText('github')).toBe('安装并登录 gh');
    expect(hostSetupText('gitlab')).toBe('安装并登录 glab');
    expect(hostSetupText('gitea', 'MY_GITEA_PAT')).toBe(
      '把 API 令牌放进 Master 的环境变量 MY_GITEA_PAT（config.yaml 的 gitea.token_env）',
    );
    // The default variable when the status does not say.
    expect(hostSetupText('gitea')).toContain('GITEA_TOKEN');
    expect(hostSetupText('gitea')).not.toMatch(/\bgh\b|glab/);
    setLang('en');
    expect(hostSetupText('gitea', null)).toBe(
      "put the API token in the Master's environment variable GITEA_TOKEN (gitea.token_env in config.yaml)",
    );
    for (const platform of ['github', 'gitlab', 'gitea'] as const) {
      expect(hostSetupText(platform)).not.toMatch(/[一-鿿]/);
    }
  });

  it("gives each code host's example section", () => {
    expect(hostExample('github')).toBe(githubExample());
    expect(hostExample('gitlab')).toBe(gitlabExample());
    expect(hostExample('gitea')).toBe(giteaExample());
  });

  it("names the account a CLI acts as, and Gitea's token variable rather than a CLI", () => {
    const status = (platform: 'github' | 'gitlab' | 'gitea', account: string | null) => ({
      platform,
      account,
      tokenEnv: platform === 'gitea' ? 'MY_GITEA_PAT' : null,
    });
    expect(hostAccessText(status('github', 'me'))).toBe('gh 账号 me');
    expect(hostAccessText(status('gitlab', 'me'))).toBe('glab 账号 me');
    expect(hostAccessText(status('github', null))).toBeNull();
    expect(hostAccessText(status('gitea', 'bot'))).toBe(
      'Gitea 账号 bot · API 令牌：环境变量 MY_GITEA_PAT',
    );
    expect(hostAccessText(status('gitea', null))).toBe('API 令牌：环境变量 MY_GITEA_PAT');
    expect(hostAccessText({ platform: 'gitea', account: null, tokenEnv: null })).toBe(
      'API 令牌：环境变量 GITEA_TOKEN',
    );
    setLang('en');
    expect(hostAccessText(status('gitea', 'bot'))).toBe(
      'Gitea account bot · API token: environment variable MY_GITEA_PAT',
    );
    expect(hostAccessText(status('gitlab', 'me'))).toBe('glab account me');
  });

  it('tells how to add the code hosts not set up, each with what it needs first', () => {
    expect(otherSourcesText(['gitea'], false)).toBe(
      '托管在 Gitea 上的项目也能这样用 issue 管理需求：在 config.yaml 里加上平台的配置（gitea，见下面的示例），把仓库登记到它的 repos（gitea.repos）；一个仓库只能用一种需求来源。接入前：Gitea 要先把 API 令牌放进 Master 的环境变量 GITEA_TOKEN（config.yaml 的 gitea.token_env）。',
    );
    expect(otherSourcesText(['gitlab', 'gitea'], false)).toContain(
      '托管在 GitLab 或 Gitea 上的项目',
    );
    const none = otherSourcesText(['github', 'gitlab', 'gitea'], true);
    expect(none).toContain('没有接入代码托管平台（GitHub、GitLab 或 Gitea）');
    expect(none).toContain(
      '把仓库从 backlog.repos 移到它的 repos（github.repos、gitlab.repos 或 gitea.repos）',
    );
    expect(none).toContain(
      '接入前：GitHub 要先安装并登录 gh；GitLab 要先安装并登录 glab；Gitea 要先把 API 令牌',
    );
    // Gitea's needs no CLI.
    expect(otherSourcesText(['gitea'], false)).not.toMatch(/\bgh\b|glab/);
    setLang('en');
    const en = otherSourcesText(['github', 'gitlab', 'gitea'], true);
    expect(en).toContain('No code host (GitHub, GitLab or Gitea) is connected');
    expect(en).toContain(
      'First, for GitHub, install gh and log in; for GitLab, install glab and log in; for Gitea, put the API token',
    );
    expect(otherSourcesText(['gitea'], false)).toContain('Projects hosted on Gitea can keep');
    for (const text of [en, otherSourcesText(['gitea'], false)]) {
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });

  it('filters the issues linked by label on GitHub and GitLab only', () => {
    expect(linksFilterLabels('github')).toBe(true);
    expect(linksFilterLabels('gitlab')).toBe(true);
    expect(linksFilterLabels('gitea')).toBe(false);
  });
});

describe('config.yaml examples', () => {
  afterEach(() => setLang('zh'));

  it('are valid sections of config.yaml in both languages', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      const github = GitHubSchema.parse(parseYaml(githubExample()).github);
      expect(github.repos['my-repo']).toMatchObject({ template: 'self-dev', push: false });
      const gitlab = GitLabSchema.parse(parseYaml(gitlabExample()).gitlab);
      expect(gitlab).toMatchObject({ host: 'gitlab.com', poll_minutes: 5 });
      expect(gitlab.repos['my-repo']).toMatchObject({
        issues_repo: 'my-group/my-repo',
        template: 'self-dev',
        deliver: 'push',
      });
      const backlog = BacklogSchema.parse(parseYaml(backlogExample()).backlog);
      expect(Object.keys(backlog.repos)).toEqual(['my-local-repo']);
      // Each section shows its own way of delivering through change requests, commented out.
      expect(githubExample()).toContain('# deliver: pr');
      expect(gitlabExample()).toContain('# deliver: mr');
      expect(gitlabExample()).not.toContain('deliver: pr');
      // Gitea's: its address and token variable, deliver: pr commented out as GitHub's is, and
      // no CI, which it does not support yet.
      const gitea = GiteaSchema.parse(parseYaml(giteaExample()).gitea);
      expect(gitea).toMatchObject({
        url: 'https://codeberg.org',
        token_env: 'GITEA_TOKEN',
        poll_minutes: 5,
      });
      expect(gitea.repos['my-repo']).toMatchObject({
        issues_repo: 'my-org/my-repo',
        template: 'self-dev',
        push: false,
        deliver: 'push',
        watch_ci: false,
      });
      expect(giteaExample()).toMatch(/# deliver: pr .*push: true/);
      expect(giteaExample()).not.toMatch(/watch_ci/);
    }
  });

  it('say in English that a repo has one source, with no Chinese left', () => {
    setLang('en');
    expect(gitlabExample()).toContain('not one of github.repos, gitea.repos or backlog.repos');
    expect(giteaExample()).toContain('not one of github.repos, gitlab.repos or backlog.repos');
    expect(backlogExample()).toContain('not one of github.repos, gitlab.repos or gitea.repos');
    for (const text of [githubExample(), gitlabExample(), giteaExample(), backlogExample()]) {
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });
});

describe('issues display', () => {
  afterEach(() => setLang('zh'));

  it('describes the scout plan and why it waits', () => {
    const scout = {
      agent: 'a',
      fallbackAgents: [],
      fallback: null,
      auto: true,
      intervalMinutes: 0,
      maxProposals: 5,
      running: false,
      lastAt: null,
      waiting: null,
      openIteration: null,
    };
    expect(scoutPlan(scout)).toBe('没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）');
    expect(scoutPlan({ ...scout, intervalMinutes: 360 })).toBe(
      '没有在进行中的 Run 时自动侦察（只等人的 Run 不挡），至少间隔 6 小时',
    );
    expect(scoutPlan({ ...scout, intervalMinutes: 15 })).toMatch(/，至少间隔 15 分钟$/);
    expect(scoutPlan({ ...scout, intervalMinutes: 90 })).toMatch(/，至少间隔 1 小时 30 分钟$/);
    expect(scoutPlan({ ...scout, auto: false })).toBe('只在这里手动触发');
    const now = new Date('2026-11-19T12:00:00');
    expect(scoutWaitText(null, now)).toBeNull();
    expect(scoutWaitText({ reason: '有 5 条提案等你处理' }, now)).toBe('有 5 条提案等你处理');
    expect(
      scoutWaitText(
        {
          reason: '离上次侦察不到设定的间隔',
          until: new Date('2026-11-19T18:00:00').toISOString(),
        },
        now,
      ),
    ).toBe('离上次侦察不到设定的间隔（18:00:00 之后）');
    expect(
      scoutWaitText(
        {
          reason: '侦察遇到额度用尽或限流，等额度恢复',
          until: new Date('2026-11-20T09:01:00').toISOString(),
        },
        now,
      ),
    ).toBe('侦察遇到额度用尽或限流，等额度恢复（11-20 09:01 之后）');
  });

  it('names the fallback agents, and the one the latest scout ran with', () => {
    const scout = { agent: 'a', fallbackAgents: [], fallback: null, running: false };
    expect(scoutAgentsText(scout)).toBe('a');
    expect(scoutAgentsText({ ...scout, fallbackAgents: ['b', 'c'] })).toBe(
      'a（额度用尽时依次换用 b、c）',
    );
    expect(scoutFallbackText(scout)).toBeNull();
    const ran = { ...scout, fallback: { agent: 'c', from: ['a', 'b'] } };
    expect(scoutFallbackText(ran)).toBe('上次侦察用的是后备 Agent c（a、b 额度用尽）');
    expect(scoutFallbackText({ ...ran, running: true })).toBe(
      '正在用后备 Agent c（a、b 额度用尽）侦察',
    );
    expect(fallbackAgentText('b', [])).toBe('后备 Agent b');

    setLang('en');
    const texts = [
      scoutAgentsText({ ...scout, fallbackAgents: ['b', 'c'] }),
      scoutFallbackText(ran),
      scoutFallbackText({ ...ran, running: true }),
      fallbackAgentText('b', ['a']),
    ];
    expect(texts).toEqual([
      'a (then b, c when out of quota)',
      'The last scout ran with the fallback agent c (a, b out of quota)',
      'Scouting with the fallback agent c (a, b out of quota)',
      'the fallback agent b (a out of quota)',
    ]);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  it("says why a scout takes no direction while an iteration is under way, and shows a scout's", () => {
    expect(scoutGoalBlocker({ openIteration: null })).toBeNull();
    const blocker = scoutGoalBlocker({ openIteration: { id: 'it-1', title: '导出报表' } });
    expect(blocker).toContain('迭代「导出报表」进行中');
    expect(blocker).toContain('等它完成或终止它');
    expect(scoutGoalText(null)).toBeNull();
    expect(scoutGoalText('支持导出报表')).toBe('方向：支持导出报表');
  });

  it('shows a scout whose agent ran out of quota apart from a failed one', () => {
    expect(SCOUT_STATUS.rate_limited).toMatchObject({ label: '额度用尽/限流', tone: 'attention' });
    expect(SCOUT_STATUS.failed.tone).toBe('danger');
  });

  it('shows a scout whose agent could not reach its API apart from a failed one', () => {
    expect(SCOUT_STATUS.unreachable).toMatchObject({ label: '连不上 API', tone: 'attention' });
  });

  it('describes limits', () => {
    expect(budgetText({ dailyUsd: 20, spentToday: 3.2, reached: false })).toBe('$3.20 / $20.00');
    expect(budgetText({ dailyUsd: 20, spentToday: 21, reached: true })).toContain('已达上限');
    expect(budgetText({ dailyUsd: null, spentToday: 21, reached: false })).toBe(
      '$21.00（不设上限）',
    );
    expect(autoAcceptText({ maxRisk: 'none', maxSize: 'L', maxPerDay: null, usedToday: 0 })).toBe(
      '关闭：提案都由你采纳',
    );
    expect(autoAcceptText({ maxRisk: 'high', maxSize: 'L', maxPerDay: null, usedToday: 3 })).toBe(
      '所有提案；不限条数，今天 3 条',
    );
    expect(autoAcceptText({ maxRisk: 'high', maxSize: 'M', maxPerDay: null, usedToday: 3 })).toBe(
      'S、M 级提案；不限条数，今天 3 条',
    );
    expect(autoAcceptText({ maxRisk: 'low', maxSize: 'L', maxPerDay: 2, usedToday: 1 })).toBe(
      '风险低的提案；每天最多 2 条，今天 1 条',
    );
  });

  it('words which proposals auto-accept takes and which it leaves to you, by the rule', () => {
    const ranges = (maxRisk: Risk | 'none', maxSize: ProposalSize = 'L') =>
      acceptRanges({ maxRisk, maxSize });
    expect(ranges('none')).toEqual({ auto: null, human: '所有提案' });
    expect(ranges('none', 'S')).toEqual({ auto: null, human: '所有提案' });
    expect(ranges('low')).toEqual({ auto: '风险低的提案', human: '风险中、高的提案' });
    expect(ranges('mid')).toEqual({ auto: '风险低、中的提案', human: '风险高的提案' });
    expect(ranges('high')).toEqual({ auto: '所有提案', human: null });
    expect(ranges('high', 'M')).toEqual({ auto: 'S、M 级提案', human: 'L 级提案' });
    expect(ranges('low', 'M')).toEqual({
      auto: '风险低的 S、M 级提案',
      human: 'L 级提案和风险中、高的提案',
    });
    expect(ranges('mid', 'S')).toEqual({
      auto: '风险低、中的 S 级提案',
      human: 'M、L 级提案和风险高的提案',
    });
    expect(acceptRanges({ maxRisk: 'none', maxSize: 'L' }, () => true)).toEqual({
      auto: '所有提案',
      human: null,
    });
    // Whatever is left after whole sizes and risks is worded by risk.
    expect(
      proposalKindsText([
        { risk: 'high', size: 'S' },
        { risk: 'high', size: 'M' },
        { risk: 'high', size: 'L' },
        { risk: 'low', size: 'M' },
        { risk: 'mid', size: 'S' },
      ]),
    ).toBe('风险高的提案、风险低的 M 级提案和风险中的 S 级提案');
    expect(proposalKindsText([])).toBeNull();
  });

  it('describes the upgrade state', () => {
    const base = {
      auto: true,
      installDir: '/x',
      current: 'aaaaaaa1',
      latest: 'aaaaaaa1',
      message: null,
      checkedAt: null,
    };
    expect(upgradeText({ ...base, state: 'up_to_date' })).toBe('已是最新（aaaaaaa）');
    expect(
      upgradeText({
        ...base,
        state: 'waiting',
        latest: 'bbbbbbb2',
        message: '等正在执行的工作做完再升级',
      }),
    ).toBe('有新版本，等待中（aaaaaaa → bbbbbbb）：等正在执行的工作做完再升级');
  });
});

describe("a scout's gap analysis", () => {
  afterEach(() => setLang('zh'));

  const gaps = [
    { goal: '永动', gap: '同一时间只跑一个 Run', evidence: ['src/engine/engine.ts:421'] },
    { goal: '适用于构建任何项目', gap: '内置的 CLI 只有两种', evidence: ['src/master.ts'] },
    { goal: ' 永动 ', gap: '模板的 planning: llm 没有实现', evidence: ['a.ts:1', 'b.ts:2'] },
  ];

  it('groups the gaps by goal, in the order the goals first come', () => {
    expect(gapsByGoal(gaps)).toEqual([
      { goal: '永动', gaps: [gaps[0], gaps[2]] },
      { goal: '适用于构建任何项目', gaps: [gaps[1]] },
    ]);
    expect(gapsByGoal([])).toEqual([]);
  });

  it('puts goals differing only in whitespace or trailing punctuation in one group', () => {
    const gap = (goal: string, text: string) => ({ goal, gap: text, evidence: ['a.ts:1'] });
    const loose = [
      gap(' 适用于构建 任何项目', 'a'),
      gap('Can build any project', 'b'),
      gap('适用于构建任何项目。', 'c'),
      gap('Can build  any project.', 'd'),
      gap('适用于构建　任何项目；', 'e'),
      gap('Can build any project!?', 'f'),
      gap('永动', 'g'),
      gap('永动机', 'h'),
      gap('can build any project', 'i'),
    ];
    expect(gapsByGoal(loose)).toEqual([
      // Headed by the first gap's goal, trimmed; gaps keep their order.
      { goal: '适用于构建 任何项目', gaps: [loose[0], loose[2], loose[4]] },
      { goal: 'Can build any project', gaps: [loose[1], loose[3], loose[5]] },
      // No merging by meaning or case.
      { goal: '永动', gaps: [loose[6]] },
      { goal: '永动机', gaps: [loose[7]] },
      { goal: 'can build any project', gaps: [loose[8]] },
    ]);
    expect(gapsHeading(loose)).toBe('差距分析：9 个缺口，涉及 5 个目标');
  });

  it('heads it with the counts, and tells a scout without one from one that found nothing', () => {
    expect(gapsHeading(gaps)).toBe('差距分析：3 个缺口，涉及 2 个目标');
    expect(gapsHeading([])).toBe('差距分析：没有找到能力缺口');
    expect(gapsHeading(null)).toBeNull();
  });

  it('says so in English, with one gap or more', () => {
    setLang('en');
    expect(gapsHeading(gaps)).toBe('Gap analysis: 3 gaps across 2 goals');
    expect(gapsHeading(gaps.slice(0, 1))).toBe('Gap analysis: 1 gap across 1 goal');
    expect(gapsHeading([])).toBe('Gap analysis: no capability gaps found');
  });
});

describe('issues display in English', () => {
  afterEach(() => setLang('zh'));

  const cjk = /[\u4e00-\u9fff]/;
  const scout = {
    agent: 'a',
    fallbackAgents: [],
    fallback: null,
    auto: true,
    intervalMinutes: 60,
    maxProposals: 5,
    running: false,
    lastAt: null,
    waiting: null,
    openIteration: null,
  };

  it("says in English why a scout takes no direction now, and shows a scout's", () => {
    setLang('en');
    const blocker = scoutGoalBlocker({ openIteration: { id: 'it-1', title: 'Export reports' } });
    expect(blocker).toBe(
      'The iteration "Export reports" is under way: until it is over, a scout plans no other iteration and only proposes problems, so it takes no direction. Give one once the iteration is done or cancelled; a scout started now goes without.',
    );
    expect(scoutGoalText('Export reports')).toBe('Direction: Export reports');
    for (const text of [blocker, scoutGoalText('Export reports')]) {
      expect(text).not.toMatch(cjk);
    }
  });

  it('describes the scout plan, limits and the upgrade state in English', () => {
    setLang('en');
    expect(scoutPlan(scout)).toBe(
      'Scouts by itself when no Run is in progress (Runs waiting only for you do not hold it back), at least 1 hour apart',
    );
    expect(scoutPlan({ ...scout, intervalMinutes: 360 })).toContain('at least 6 hours apart');
    expect(scoutPlan({ ...scout, intervalMinutes: 1 })).toMatch(/, at least 1 minute apart$/);
    expect(scoutPlan({ ...scout, intervalMinutes: 15 })).toMatch(/, at least 15 minutes apart$/);
    expect(scoutPlan({ ...scout, intervalMinutes: 90 })).toMatch(
      /, at least 1 hour 30 minutes apart$/,
    );
    for (const intervalMinutes of [0, 1, 15, 60, 90, 360]) {
      expect(scoutPlan({ ...scout, intervalMinutes })).not.toMatch(cjk);
    }
    expect(scoutPlan({ ...scout, auto: false })).toBe('Only when started here');
    expect(budgetText({ dailyUsd: null, spentToday: 21, reached: false })).toBe(
      '$21.00 (no limit)',
    );
    expect(budgetText({ dailyUsd: 20, spentToday: 21, reached: true })).toContain('limit reached');
    expect(autoAcceptText({ maxRisk: 'none', maxSize: 'L', maxPerDay: null, usedToday: 0 })).toBe(
      'Off: you accept every proposal',
    );
    expect(autoAcceptText({ maxRisk: 'low', maxSize: 'L', maxPerDay: 2, usedToday: 1 })).toBe(
      'low-risk proposals; at most 2 a day, 1 today',
    );
    expect(autoAcceptText({ maxRisk: 'low', maxSize: 'M', maxPerDay: 2, usedToday: 1 })).toBe(
      'low-risk proposals of size S or M; at most 2 a day, 1 today',
    );
    const ranges = (maxRisk: Risk | 'none', maxSize: ProposalSize = 'L') =>
      acceptRanges({ maxRisk, maxSize });
    expect(ranges('none')).toEqual({ auto: null, human: 'all proposals' });
    expect(ranges('low')).toEqual({
      auto: 'low-risk proposals',
      human: 'medium- or high-risk proposals',
    });
    expect(ranges('mid')).toEqual({
      auto: 'low- or medium-risk proposals',
      human: 'high-risk proposals',
    });
    expect(ranges('high')).toEqual({ auto: 'all proposals', human: null });
    expect(ranges('low', 'M')).toEqual({
      auto: 'low-risk proposals of size S or M',
      human: 'size L proposals and medium- or high-risk proposals',
    });
    expect(ranges('mid', 'M')).toEqual({
      auto: 'low- or medium-risk proposals of size S or M',
      human: 'size L proposals and high-risk proposals',
    });
    expect(ranges('high', 'M')).toEqual({
      auto: 'size S or M proposals',
      human: 'size L proposals',
    });
    expect(ranges('mid', 'S')).toEqual({
      auto: 'low- or medium-risk proposals of size S',
      human: 'size M or L proposals and high-risk proposals',
    });
    expect(acceptRanges({ maxRisk: 'none', maxSize: 'L' }, () => true)).toEqual({
      auto: 'all proposals',
      human: null,
    });
    expect(
      upgradeText({
        auto: true,
        installDir: '/x',
        current: 'aaaaaaa1',
        latest: 'bbbbbbb2',
        message: 'waiting for work to finish',
        checkedAt: null,
        state: 'waiting',
      }),
    ).toBe('New version available, waiting (aaaaaaa → bbbbbbb): waiting for work to finish');
  });

  it('picks labels in the language in use when they are read', () => {
    expect(SCOUT_STATUS.running.label).toBe('侦察中');
    setLang('en');
    const labels = [
      ...Object.values(SCOUT_STATUS).map((s) => s.label),
      ...Object.values(RISK).map((r) => r.label),
      ...Object.values(CATEGORY),
    ];
    for (const label of labels) expect(label).not.toMatch(cjk);
    expect(SCOUT_STATUS.rate_limited).toMatchObject({
      label: 'Out of quota / rate-limited',
      tone: 'attention',
    });
    expect(SCOUT_STATUS.unreachable).toMatchObject({ label: 'API unreachable', tone: 'attention' });
    expect(RISK.mid).toMatchObject({ label: 'Medium risk', tone: 'attention' });
    expect(CATEGORY.bug).toBe('Bug');
  });
});

describe("a local backlog repo's git remote", () => {
  afterEach(() => setLang('zh'));
  const now = new Date(2026, 11, 3, 18, 0, 0);
  const at = (hours: number, minutes: number) =>
    new Date(2026, 11, 3, hours, minutes, 0).toISOString();
  const seen = {
    remote: 'origin',
    remoteSync: {
      lastPull: { at: at(17, 55), commit: 'cccc3333dddd4444' },
      lastPush: { at: at(17, 50), commit: 'abcdef1234567890' },
      diverged: {
        local: 'aaaa1111bbbb2222',
        remote: 'cccc3333dddd4444',
        since: at(17, 40),
        mergedBy: 'human',
        runId: null,
      },
      error: { op: 'push', message: 'Permission denied', at: at(17, 55) },
    },
  } satisfies Pick<BacklogRepoStatus, 'remote' | 'remoteSync'>;
  const nothing = { lastPull: null, lastPush: null, diverged: null, error: null };
  const mergedBy = (by: 'master' | 'run', runId: string | null = null) => ({
    remote: 'origin',
    remoteSync: { ...nothing, diverged: { ...seen.remoteSync.diverged, mergedBy: by, runId } },
  });

  it('tells whether it pushes, and to which remote', () => {
    expect(backlogPushText({ push: true, remote: 'upstream' })).toBe(
      '推送到远端仓库 upstream：每轮检查先从它拉取并快进目标分支，最后把合并的提交推送上去',
    );
    expect(backlogPushText({ push: false, remote: 'origin' })).toBe(
      '不推送：只合并到本地目标分支，由你推送',
    );
  });

  it('tells the last pull and push, a divergence and the latest failure', () => {
    expect(remoteSyncLines(seen, now)).toEqual([
      { kind: 'pull', tone: 'muted', text: '上次拉取：17:55:00，origin 上的目标分支在 cccc3333' },
      { kind: 'push', tone: 'muted', text: '上次推送：17:50:00（abcdef12）' },
      {
        kind: 'diverged',
        tone: 'danger',
        text: '已分叉（17:40:00 起）：目标分支和远端仓库 origin 上的各有对方没有的提交（本地 aaaa1111，origin cccc3333）。Master 自己合并时冲突或检查没过，要你手动合并后推送；在此之前不推送',
      },
      {
        kind: 'error',
        tone: 'danger',
        text: '推送到远端仓库 origin 失败（17:55:00），下一轮检查重试：Permission denied',
      },
    ]);
    const pullFailed = {
      ...seen,
      remoteSync: { ...seen.remoteSync, error: { ...seen.remoteSync.error, op: 'pull' as const } },
    };
    expect(remoteSyncLines(pullFailed, now).at(-1)).toMatchObject({
      kind: 'error',
      text: '从远端仓库 origin 拉取失败（17:55:00），下一轮检查重试：Permission denied',
    });
  });

  it('gives each line a kind of its own, the key the card lists them by whatever the texts say', () => {
    expect(remoteSyncLines(seen, now).map((l) => l.kind)).toEqual([
      'pull',
      'push',
      'diverged',
      'error',
    ]);
    const failed = {
      remote: 'origin',
      remoteSync: { ...nothing, error: { op: 'pull' as const, message: 'x', at: at(17, 55) } },
    };
    expect(remoteSyncLines(failed, now).map((l) => l.kind)).toEqual(['pull', 'push', 'error']);
  });

  it('tells who merges a divergence: the Master, a Run, linked to, or a human', () => {
    expect(remoteSyncLines(mergedBy('master'), now).at(-1)).toEqual({
      kind: 'diverged',
      tone: 'attention',
      text: '已分叉（17:40:00 起）：目标分支和远端仓库 origin 上的各有对方没有的提交（本地 aaaa1111，origin cccc3333）。Master 自己合并，检查通过后推送；在此之前不推送',
    });
    expect(remoteSyncLines(mergedBy('run', 'run-7'), now).at(-1)).toEqual({
      kind: 'diverged',
      tone: 'attention',
      text: '已分叉（17:40:00 起）：目标分支和远端仓库 origin 上的各有对方没有的提交（本地 aaaa1111，origin cccc3333）。Master 自己合并时冲突或检查没过，交给了一个 Run 合并；它合并后推送',
      runId: 'run-7',
    });
    expect(remoteSyncLines(seen, now)[2]).not.toHaveProperty('runId');
  });

  it('tells a remote without the target branch, and nothing seen yet', () => {
    const empty = {
      remote: 'origin',
      remoteSync: { ...nothing, lastPull: { at: at(17, 55), commit: null } },
    };
    expect(remoteSyncLines(empty, now)).toEqual([
      {
        kind: 'pull',
        tone: 'muted',
        text: '上次拉取：17:55:00，origin 上还没有目标分支，推送时建上',
      },
      { kind: 'push', tone: 'muted', text: '上次推送：Master 启动以来还没有' },
    ]);
    expect(remoteSyncLines({ remote: 'origin', remoteSync: nothing }, now)).toEqual([
      { kind: 'pull', tone: 'muted', text: '上次拉取：Master 启动以来还没有' },
      { kind: 'push', tone: 'muted', text: '上次推送：Master 启动以来还没有' },
    ]);
    // Without push, nothing.
    expect(remoteSyncLines({ remote: 'origin', remoteSync: null }, now)).toEqual([]);
  });

  it('has no Chinese left in English', () => {
    setLang('en');
    const texts = [
      backlogPushText({ push: true, remote: 'origin' }),
      backlogPushText({ push: false, remote: 'origin' }),
      ...remoteSyncLines(seen, now).map((l) => l.text),
      ...remoteSyncLines(
        {
          remote: 'origin',
          remoteSync: {
            ...nothing,
            lastPull: { at: at(17, 55), commit: null },
            error: { op: 'pull', message: 'denied', at: at(17, 55) },
          },
        },
        now,
      ).map((l) => l.text),
      ...remoteSyncLines({ remote: 'origin', remoteSync: nothing }, now).map((l) => l.text),
      ...remoteSyncLines(mergedBy('master'), now).map((l) => l.text),
      ...remoteSyncLines(mergedBy('run', 'run-7'), now).map((l) => l.text),
    ];
    expect(texts).toEqual([
      'Pushed to the remote origin: each check first pulls from it and fast-forwards the target branch, and last pushes what was merged',
      'Not pushed: merges stay in the local target branch, and you push',
      'Last pull: 17:55:00, the target branch on origin at cccc3333',
      'Last push: 17:50:00 (abcdef12)',
      "Diverged since 17:40:00: the target branch and the one on the remote origin each have commits the other lacks (local aaaa1111, origin cccc3333). The Master's merge conflicted or failed the checks: merge them by hand and push; until then nothing is pushed",
      'Pushing to the remote origin failed (17:55:00); retrying at the next check: Permission denied',
      'Last pull: 17:55:00; origin has no target branch yet, which the push creates',
      'Last push: none since the Master started',
      'Pulling from the remote origin failed (17:55:00); retrying at the next check: denied',
      'Last pull: none since the Master started',
      'Last push: none since the Master started',
      'Last pull: none since the Master started',
      'Last push: none since the Master started',
      'Diverged since 17:40:00: the target branch and the one on the remote origin each have commits the other lacks (local aaaa1111, origin cccc3333). The Master merges them and pushes once the checks pass; until then nothing is pushed',
      'Last pull: none since the Master started',
      'Last push: none since the Master started',
      "Diverged since 17:40:00: the target branch and the one on the remote origin each have commits the other lacks (local aaaa1111, origin cccc3333). The Master's merge conflicted or failed the checks, so a Run merges them; pushed once it has",
    ]);
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('how a repo delivers', () => {
  afterEach(() => setLang('zh'));

  it('tells pushing the target branch from pull requests', () => {
    expect(deliveryText({ deliver: 'push', push: true })).toBe(
      '推送：合并到本地目标分支后自动推送',
    );
    expect(deliveryText({ deliver: 'push', push: false })).toBe(
      '推送：只合并到本地目标分支，由你推送',
    );
    expect(deliveryText({ deliver: 'pr', push: true })).toBe(
      'PR：推送 Run 的分支、开合并到目标分支的 PR，在 GitHub 上合并后 Run 完成；目标分支不由 Master 推送',
    );
    // deliver: pr without push disables the repo.
    expect(deliveryText({ deliver: 'pr', push: false })).toContain('这个仓库现在停用');
  });

  it('tells a GitLab repo delivering through merge requests', () => {
    expect(deliveryText({ deliver: 'mr', push: true })).toBe(
      'MR：推送 Run 的分支、开合并到目标分支的 MR，在 GitLab 上合并后 Run 完成；目标分支不由 Master 推送',
    );
    // deliver: mr without push disables the repo, as deliver: pr does.
    expect(deliveryText({ deliver: 'mr', push: false })).toBe(
      'MR，但没开 push：deliver: mr 要配 push: true，这个仓库现在停用',
    );
  });

  it("names Gitea for a Gitea repo's delivery, never GitHub", () => {
    expect(deliveryText({ deliver: 'push', push: true }, 'gitea')).toBe(
      '推送：合并到本地目标分支后自动推送',
    );
    // deliver: pr delivers through Gitea's pull requests, as on GitHub; without push it disables
    // the repo.
    expect(deliveryText({ deliver: 'pr', push: true }, 'gitea')).toBe(
      'PR：推送 Run 的分支、开合并到目标分支的 PR，在 Gitea 上合并后 Run 完成；目标分支不由 Master 推送',
    );
    expect(deliveryText({ deliver: 'pr', push: false }, 'gitea')).toBe(
      'PR，但没开 push：deliver: pr 要配 push: true，这个仓库现在停用',
    );
    // The platform given wins over the guess from deliver.
    expect(deliveryText({ deliver: 'pr', push: true }, 'github')).toContain('在 GitHub 上合并');
    setLang('en');
    const text = deliveryText({ deliver: 'pr', push: true }, 'gitea');
    expect(text).toBe(
      "Pull request: the Run's branch is pushed with a pull request into the target branch, and the Run completes once it is merged on Gitea; the Master never pushes the target branch",
    );
    const off = deliveryText({ deliver: 'pr', push: false }, 'gitea');
    expect(off).toBe(
      'Pull request, but push is off: deliver: pr needs push: true, so the repo is disabled now',
    );
    for (const s of [text, off]) expect(s).not.toMatch(/[一-鿿]|GitHub|not supported/);
  });

  it('names a change request for exactly the repos repoDeliversByPr says deliver through one', () => {
    for (const deliver of ['push', 'pr', 'mr'] as const) {
      for (const push of [true, false]) {
        const text = deliveryText({ deliver, push });
        expect(/^(PR|MR)/.test(text), `${deliver} ${push}`).toBe(repoDeliversByPr({ deliver }));
      }
    }
  });

  it('in English', () => {
    setLang('en');
    const texts = (['push', 'pr', 'mr'] as const).flatMap((deliver) =>
      [true, false].map((push) => deliveryText({ deliver, push })),
    );
    expect(texts[2]).toContain('the Master never pushes the target branch');
    expect(texts[4]).toBe(
      "Merge request: the Run's branch is pushed with a merge request into the target branch, and the Run completes once it is merged on GitLab; the Master never pushes the target branch",
    );
    expect(texts[5]).toBe(
      'Merge request, but push is off: deliver: mr needs push: true, so the repo is disabled now',
    );
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
    // GitHub's words stay out of a GitLab repo's.
    for (const text of texts.slice(4)) expect(text).not.toMatch(/GitHub|pull request|deliver: pr/);
  });
});
