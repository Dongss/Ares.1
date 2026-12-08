import { afterEach, describe, expect, it } from 'vitest';
import type { TargetHealth } from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import { formatTime } from './format.js';
import {
  type BrokenTarget,
  brokenRepoLine,
  brokenRepos,
  brokenReposNote,
  brokenReposTitle,
  targetBrokenNote,
  targetBrokenSince,
  targetBrokenTitle,
  targetBrokenWhat,
  targetHealthOutdatedBy,
  targetOutputLabel,
  targetPhaseLabel,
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
const repo = (id: string, name: string, targetHealth: TargetHealth) => ({ id, name, targetHealth });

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
      { repoId: 'r3', name: 'cli', health: older },
      // Broken since the same time: by name.
      { repoId: 'r4', name: 'app', health: BROKEN },
      { repoId: 'r1', name: 'web', health: BROKEN },
    ]);
    expect(brokenRepos([repo('r2', 'api', { status: 'ok' })])).toEqual([]);
    expect(brokenRepos([])).toEqual([]);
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
      brokenReposNote(),
      brokenRepoLine(row),
    ];
    for (const s of english) expect(s).not.toMatch(/[一-鿿]/);
  });
});
