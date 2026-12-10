import { afterEach, describe, expect, it } from 'vitest';
import type { TargetHealth, TargetRepairState } from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import { formatTime } from './format.js';
import { href } from './router.js';
import {
  type BrokenTarget,
  brokenRepoLine,
  brokenRepos,
  brokenReposNote,
  brokenReposTitle,
  brokenRepoText,
  repoViewOutdatedBy,
  targetBrokenNote,
  targetBrokenSince,
  targetBrokenTitle,
  targetBrokenWhat,
  targetBrokenWhatText,
  targetHealthOutdatedBy,
  targetOutputLabel,
  targetPhaseLabel,
  targetRepairLine,
} from './target-health.js';

afterEach(() => setLang('zh'));

const NOW = new Date('2026-11-23T12:00:00Z');
const SINCE = '2026-11-23T10:55:00Z';
const BROKEN: BrokenTarget = {
  status: 'broken',
  commit: 'abcdef1234567890',
  phase: 'verify',
  command: 'npm test',
  outputTail: '1 failing',
  since: SINCE,
};
const repo = (
  id: string,
  name: string,
  targetHealth: TargetHealth,
  targetRepair: TargetRepairState | null = null,
) => ({ id, name, targetHealth, targetRepair });

const ISSUE_REPAIR: TargetRepairState = {
  source: 'github',
  issue: { number: 7, url: 'https://github.com/me/demo/issues/7' },
  proposalId: null,
  auto: false,
  waiting: true,
  runId: null,
};
const PROPOSAL_REPAIR: TargetRepairState = {
  source: 'backlog',
  issue: null,
  proposalId: 'proposal-1',
  auto: false,
  waiting: true,
  runId: null,
};

describe('brokenRepos', () => {
  it('lists the repos whose target branch is broken, the one broken longest first', () => {
    const older = { ...BROKEN, since: '2026-11-22T08:00:00Z', phase: 'setup' as const };
    expect(
      brokenRepos([
        repo('r1', 'web', BROKEN),
        repo('r2', 'api', { status: 'ok' }),
        repo('r3', 'cli', older),
        repo('r4', 'app', BROKEN),
      ]),
    ).toEqual([
      { repoId: 'r3', name: 'cli', health: older, repair: null },
      // Broken since the same time: by name.
      { repoId: 'r4', name: 'app', health: BROKEN, repair: null },
      { repoId: 'r1', name: 'web', health: BROKEN, repair: null },
    ]);
    expect(brokenRepos([repo('r2', 'api', { status: 'ok' })])).toEqual([]);
    expect(brokenRepos([])).toEqual([]);
  });

  it('puts the repos whose requirement to fix it waits for a human first', () => {
    const older = { ...BROKEN, since: '2026-11-22T08:00:00Z' };
    const accepted = { ...ISSUE_REPAIR, auto: true, waiting: false, runId: 'run-1' };
    expect(
      brokenRepos([
        repo('r1', 'web', older, accepted),
        repo('r2', 'api', BROKEN, PROPOSAL_REPAIR),
        repo('r3', 'cli', older),
        repo('r4', 'app', BROKEN, ISSUE_REPAIR),
      ]).map((r) => [r.name, r.repair?.waiting ?? null]),
    ).toEqual([
      ['api', true],
      ['app', true],
      ['cli', null],
      ['web', false],
    ]);
  });
});

describe('targetHealthOutdatedBy', () => {
  it('reloads on the events that change a repo’s target health, and on no other', () => {
    expect(targetHealthOutdatedBy('repo.target_broken')).toBe(true);
    expect(targetHealthOutdatedBy('repo.target_fixed')).toBe(true);
    expect(targetHealthOutdatedBy('run.status')).toBe(false);
    expect(targetHealthOutdatedBy('github.pulled')).toBe(false);
  });
});

describe('repoViewOutdatedBy', () => {
  const e = (type: string, data: Record<string, unknown> = {}) => ({ type, data });
  it('reloads the repos on their health and the requirement to fix it filed, closed or accepted', () => {
    expect(repoViewOutdatedBy(e('repo.target_broken'))).toBe(true);
    expect(repoViewOutdatedBy(e('repo.target_fixed'))).toBe(true);
    expect(repoViewOutdatedBy(e('repo.target_repair_filed'))).toBe(true);
    expect(repoViewOutdatedBy(e('repo.target_repair_closed'))).toBe(true);
    // Its Run created: accepted by a human or by auto-accept.
    expect(repoViewOutdatedBy(e('run.created', { repo: 'demo', fixesTarget: true }))).toBe(true);
    // A local proposal rejected: one to fix the branch no longer waits.
    expect(repoViewOutdatedBy(e('proposal.rejected', { proposalId: 'p' }))).toBe(true);
    // The CI of its target branch on its code host changed.
    expect(repoViewOutdatedBy(e('repo.target_ci', { repo: 'demo', state: 'failed' }))).toBe(true);
    // A repo removed, maybe in another browser, and taken out of its related repos.
    expect(
      repoViewOutdatedBy(e('repo.related_removed', { repo: 'web', removed: 'repo-api' })),
    ).toBe(true);
  });

  it('leaves them alone on other events', () => {
    expect(repoViewOutdatedBy(e('run.created', { repo: 'demo' }))).toBe(false);
    expect(repoViewOutdatedBy(e('run.status', { status: 'running' }))).toBe(false);
    expect(repoViewOutdatedBy(e('proposal.created'))).toBe(false);
    expect(repoViewOutdatedBy(e('github.pulled'))).toBe(false);
  });
});

describe('targetRepairLine', () => {
  it('asks a human to accept an issue waiting, linked to it on its code host', () => {
    expect(targetRepairLine(ISSUE_REPAIR)).toEqual({
      waiting: true,
      name: '修复目标分支的需求 #7',
      href: 'https://github.com/me/demo/issues/7',
      external: true,
      status: '等你采纳：给它加上 ares1:ready 标签，修复 Run 就开工',
      runId: null,
    });
    setLang('en');
    expect(targetRepairLine(ISSUE_REPAIR)).toMatchObject({
      name: 'Issue #7 to fix the target branch',
      status: 'waits for you to accept it: label it ares1:ready and its Run starts',
    });
  });

  it("links a Gitea repo's issue where Gitea has it, never on github.com", () => {
    const url = 'https://codeberg.org/org/demo/issues/4';
    const line = targetRepairLine({ ...ISSUE_REPAIR, source: 'gitea', issue: { number: 4, url } });
    expect(line).toMatchObject({ name: '修复目标分支的需求 #4', href: url, external: true });
  });

  it('asks a human to accept a local proposal waiting, linked to it on the Issues page', () => {
    expect(targetRepairLine(PROPOSAL_REPAIR)).toEqual({
      waiting: true,
      name: '修复目标分支的提案',
      href: href.proposal('proposal-1'),
      external: false,
      status: '等你采纳：在「需求」页采纳它，修复 Run 就开工',
      runId: null,
    });
    setLang('en');
    expect(targetRepairLine(PROPOSAL_REPAIR)).toMatchObject({
      name: 'The proposal to fix the target branch',
      status: 'waits for you to accept it on the Issues page, and its Run starts',
    });
  });

  it('names the Run of one accepted, by a human or automatically', () => {
    const accepted = { ...ISSUE_REPAIR, waiting: false, runId: 'run-1' };
    expect(targetRepairLine(accepted)).toMatchObject({
      waiting: false,
      status: '已采纳，修复 Run：',
      runId: 'run-1',
    });
    expect(targetRepairLine({ ...accepted, auto: true })).toMatchObject({
      status: '已自动采纳，修复 Run：',
      runId: 'run-1',
    });
    // Accepted automatically, its Run not created yet.
    const soon = { ...PROPOSAL_REPAIR, auto: true, waiting: false };
    expect(targetRepairLine(soon)).toMatchObject({
      status: '已自动采纳，修复 Run 马上建出来',
      runId: null,
    });
    // A local proposal a human rejected.
    expect(targetRepairLine({ ...PROPOSAL_REPAIR, waiting: false })).toMatchObject({
      status: '没有被采纳',
      runId: null,
    });

    setLang('en');
    const english = [
      targetRepairLine(accepted),
      targetRepairLine({ ...accepted, auto: true }),
      targetRepairLine(soon),
      targetRepairLine({ ...PROPOSAL_REPAIR, waiting: false }),
      targetRepairLine(ISSUE_REPAIR),
      targetRepairLine(PROPOSAL_REPAIR),
    ];
    expect(english.map((l) => l.status)).toEqual([
      'accepted; its Run:',
      'accepted automatically; its Run:',
      'accepted automatically; its Run is about to be created',
      'was not accepted',
      'waits for you to accept it: label it ares1:ready and its Run starts',
      'waits for you to accept it on the Issues page, and its Run starts',
    ]);
    for (const l of english) expect(`${l.name} ${l.status}`).not.toMatch(/[一-鿿]/);
  });
});

describe('the texts of a broken target branch', () => {
  it('say the commit, setup or verify, the command and since when', () => {
    const from = formatTime(SINCE, NOW);
    expect(targetPhaseLabel('setup')).toBe('准备命令');
    expect(targetPhaseLabel('verify')).toBe('检查命令');
    expect(targetPhaseLabel(null)).toBe('命令');
    expect(targetBrokenTitle()).toBe('目标分支本身坏了');
    expect(targetBrokenWhat(BROKEN)).toBe('在提交 abcdef12 上，检查命令 `npm test` 失败');
    expect(targetBrokenWhat({ ...BROKEN, phase: 'setup', command: 'npm ci' })).toBe(
      '在提交 abcdef12 上，准备命令 `npm ci` 失败',
    );
    expect(targetBrokenSince(BROKEN, NOW)).toBe(`从 ${from} 起，已经 1 小时 5 分`);
    expect(brokenReposTitle(1)).toBe('仓库的目标分支本身坏了');
    expect(brokenReposTitle(2)).toBe('2 个仓库的目标分支本身坏了');
    const row = { repoId: 'r1', name: 'demo', health: BROKEN };
    expect(brokenRepoLine(row)).toBe('demo：在提交 abcdef12 上，检查命令 `npm test` 失败');
    expect(targetBrokenNote()).toContain('不是 Run 的改动弄坏的');
    expect(targetBrokenNote()).toContain('只有修复目标分支的 Run 照常做');
    expect(brokenReposNote([row])).toBe(
      '这些命令在目标分支上本身就失败，不是哪个 Run 的改动弄坏的。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做：Master 每次坏建一条修复需求交给 Agent 去修，仓库开了自动采纳时直接采纳，没开时等你采纳。目标分支前进后 Master 会再跑一次，通过就从这里消失。开了 watch_ci 的仓库因平台上的 CI 检查失败而坏的，等平台上的 CI 在更新的提交上通过才消失。',
    );
    // A setup or verify command names no checks to link: the text as a whole.
    expect(targetBrokenWhatText(BROKEN)).toEqual({
      before: '在提交 abcdef12 上，检查命令 `npm test` 失败',
      checks: [],
      after: '',
    });
    expect(brokenRepoText(row).checks).toEqual([]);
    expect(targetOutputLabel()).toBe('输出末尾');

    setLang('en');
    expect(targetPhaseLabel('setup')).toBe('setup command');
    expect(targetBrokenTitle()).toBe('The target branch is broken by itself');
    expect(targetBrokenWhat(BROKEN)).toBe(
      'On commit abcdef12, the verify command `npm test` fails',
    );
    expect(targetBrokenSince(BROKEN, NOW)).toBe(`Since ${from}, for 1h 5m now`);
    expect(brokenReposTitle(1)).toBe("A repo's target branch is broken by itself");
    expect(brokenReposTitle(3)).toBe('The target branches of 3 repos are broken by themselves');
    expect(brokenRepoLine(row)).toBe(
      'demo: on commit abcdef12, the verify command `npm test` fails',
    );
    const english = [
      targetPhaseLabel('verify'),
      targetPhaseLabel(null),
      targetBrokenTitle(),
      targetBrokenWhat(BROKEN),
      targetBrokenSince(BROKEN, NOW),
      targetBrokenNote(),
      targetOutputLabel(),
      brokenReposTitle(1),
      brokenReposTitle(2),
      brokenReposNote([row]),
      brokenRepoLine(row),
    ];
    for (const s of english) expect(s).not.toMatch(/[一-鿿]/);
  });
});

describe('the texts of a target branch broken by its CI on the code host (phase ci)', () => {
  const CI: BrokenTarget = {
    ...BROKEN,
    phase: 'ci',
    command: 'build、test',
    outputTail: 'build: FAILURE https://ci.example/1',
  };

  const CHECKS = [
    { name: 'build', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' },
    // No link, or one that is not a web page: named without one.
    { name: 'test', url: 'javascript:alert(1)', conclusion: 'FAILURE' },
  ];
  /** As recorded since the platform and the failed checks are kept. */
  const ON_GITHUB: BrokenTarget = { ...CI, platform: 'github', checks: CHECKS };
  const LINKED = [
    { name: 'build', href: 'https://github.com/me/demo/runs/1' },
    { name: 'test', href: null },
  ];

  it('name the platform and the failed checks, each linked, never a command of this machine', () => {
    expect(targetBrokenWhatText(ON_GITHUB)).toEqual({
      before: '在提交 abcdef12 上，GitHub 上的 CI 没通过：',
      checks: LINKED,
      after: '',
    });
    expect(targetBrokenWhat(ON_GITHUB)).toBe(
      '在提交 abcdef12 上，GitHub 上的 CI 没通过：build、test',
    );
    expect(brokenRepoText({ name: 'demo', health: ON_GITHUB })).toEqual({
      before: 'demo：在提交 abcdef12 上，GitHub 上的 CI 没通过：',
      checks: LINKED,
      after: '',
    });
    expect(targetBrokenWhat({ ...ON_GITHUB, platform: 'gitlab' })).toBe(
      '在提交 abcdef12 上，GitLab 上的 CI 没通过：build、test',
    );
    const note = targetBrokenNote('ci', 'github');
    expect(note).toContain('目标分支这个提交在 GitHub 上的 CI 没通过');
    expect(note).toContain('失败的是 GitHub 上的检查，不是本机的准备命令或检查命令');
    expect(note).toContain('GitHub 上的 CI 在目标分支更新的提交上通过，就记为修好');
    expect(targetBrokenNote('ci', 'gitlab')).toContain('到 GitLab 上看它们');
    for (const text of [note, targetBrokenWhat(ON_GITHUB)]) {
      expect(text).not.toMatch(/重新跑|再跑这条命令/);
    }
  });

  it('say the code host for an event recorded before the platform and checks were kept', () => {
    expect(targetPhaseLabel('ci')).toBe('平台上的 CI 检查');
    expect(targetBrokenWhatText(CI)).toEqual({
      before: '在提交 abcdef12 上，平台上的 CI 没通过：build、test',
      checks: [],
      after: '',
    });
    expect(brokenRepoLine({ name: 'demo', health: CI })).toBe(
      'demo：在提交 abcdef12 上，平台上的 CI 没通过：build、test',
    );
    const note = targetBrokenNote('ci');
    expect(note).toContain('watch_ci');
    expect(note).toContain('平台上的 CI 在目标分支更新的提交上通过，就记为修好');
    expect(note).not.toContain('重新跑');
    expect(note).not.toContain('再跑这条命令');
    // The other phases keep their words, whatever platform is passed.
    expect(targetBrokenNote('verify')).toBe(targetBrokenNote());
    expect(targetBrokenNote('verify', 'github')).toBe(targetBrokenNote());
    expect(targetOutputLabel('ci')).toBe('失败检查的结论、链接和日志末尾');
    expect(targetOutputLabel('setup')).toBe('输出末尾');
  });

  it("word the Home page's note by what broke the repos it lists", () => {
    const byCommand = { health: BROKEN };
    const byCi = { health: ON_GITHUB };
    // Only repos broken by their CI: no command of this machine is told of.
    const ci = brokenReposNote([byCi, { health: CI }]);
    expect(ci).toContain('CI 没通过');
    expect(ci).toContain('也不是本机的准备命令或检查命令失败');
    expect(ci).not.toContain('这些命令');
    expect(ci).not.toContain('Master 会再跑一次');
    // Both kinds: each told apart.
    const mixed = brokenReposNote([byCommand, byCi]);
    expect(mixed).toContain('有的是准备命令或检查命令在目标分支上本身就失败');
    expect(mixed).toContain(
      '有的是开了 watch_ci 的仓库在平台（GitHub、GitLab 或 Gitea）上的 CI 没通过',
    );
    // Only commands: as before.
    expect(brokenReposNote([byCommand])).toMatch(/^这些命令在目标分支上本身就失败/);
  });

  it('read in English without Chinese nor a rerun in a clean worktree', () => {
    setLang('en');
    const ci = { ...CI, command: 'build, test' };
    expect(targetPhaseLabel('ci')).toBe('CI checks on the code host');
    expect(targetBrokenWhat(ci)).toBe(
      'On commit abcdef12, the CI on the code host fails: build, test',
    );
    expect(brokenRepoLine({ name: 'demo', health: ci })).toBe(
      'demo: on commit abcdef12, the CI on the code host fails: build, test',
    );
    expect(targetBrokenWhatText(ON_GITHUB)).toEqual({
      before: 'On commit abcdef12, the CI on GitHub fails: ',
      checks: LINKED,
      after: '',
    });
    expect(brokenRepoText({ name: 'demo', health: ON_GITHUB }).before).toBe(
      'demo: on commit abcdef12, the CI on GitHub fails: ',
    );
    expect(targetBrokenWhat(ON_GITHUB)).toBe(
      'On commit abcdef12, the CI on GitHub fails: build, test',
    );
    const english = [
      targetPhaseLabel('ci'),
      targetBrokenWhat(ci),
      targetBrokenNote('ci'),
      targetOutputLabel('ci'),
      targetBrokenWhat(ON_GITHUB),
      targetBrokenNote('ci', 'github'),
      brokenReposNote([{ health: ci }]),
      brokenReposNote([{ health: ci }, { health: BROKEN }]),
    ];
    for (const s of english) expect(s).not.toMatch(/[一-鿿]/);
    for (const s of english.slice(0, 6)) expect(s).not.toMatch(/clean worktree|runs the command/);
  });
});
