import { afterEach, describe, expect, it } from 'vitest';
import { TARGET_CI_STATES, type TargetCi } from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import { formatTime } from './format.js';
import {
  targetCiCheckHref,
  targetCiFailedTitle,
  targetCiLabel,
  targetCiStateLabel,
  targetCiTone,
  targetCiWhere,
} from './target-ci.js';

afterEach(() => setLang('zh'));

const NOW = new Date('2026-11-23T12:00:00Z');
const CI: TargetCi = {
  commit: 'abcdef1234567890',
  state: 'failed',
  failed: [{ name: 'test', url: 'https://ci.example/1', conclusion: 'FAILURE' }],
  at: '2026-11-23T10:55:00Z',
};

describe('the CI of a target branch on the Repos page', () => {
  it('labels and colors each state', () => {
    expect(targetCiLabel()).toBe('目标分支的 CI');
    expect(TARGET_CI_STATES.map((s) => [targetCiStateLabel(s), targetCiTone(s)])).toEqual([
      ['没有检查', 'muted'],
      ['运行中', 'active'],
      ['通过', 'success'],
      ['失败', 'danger'],
    ]);
    setLang('en');
    expect(targetCiLabel()).toBe('Target branch CI');
    expect(TARGET_CI_STATES.map(targetCiStateLabel)).toEqual([
      'no checks',
      'running',
      'passed',
      'failed',
    ]);
  });

  it('names the commit and since when', () => {
    const at = formatTime(CI.at, NOW);
    expect(targetCiWhere(CI, NOW)).toBe(`提交 abcdef12，从 ${at} 起`);
    setLang('en');
    expect(targetCiWhere(CI, NOW)).toBe(`commit abcdef12, since ${at}`);
  });

  it('titles the failed checks: all of them once failed, those so far while running', () => {
    expect(targetCiFailedTitle(CI)).toBe('失败的检查：');
    expect(targetCiFailedTitle({ ...CI, state: 'pending' })).toBe('已经失败的检查（其余还在跑）：');
    expect(targetCiFailedTitle({ ...CI, state: 'passed', failed: [] })).toBeNull();
    expect(targetCiFailedTitle({ ...CI, state: 'pending', failed: [] })).toBeNull();
    setLang('en');
    expect(targetCiFailedTitle(CI)).toBe('Failed checks:');
    expect(targetCiFailedTitle({ ...CI, state: 'pending' })).toBe(
      'Failed so far (the others still run):',
    );
  });

  it('links a check only to a web page', () => {
    expect(targetCiCheckHref({ url: 'https://ci.example/1' })).toBe('https://ci.example/1');
    expect(targetCiCheckHref({ url: 'http://jenkins.local:8080/job/1/' })).toBe(
      'http://jenkins.local:8080/job/1/',
    );
    expect(targetCiCheckHref({ url: null })).toBeNull();
    expect(targetCiCheckHref({ url: '' })).toBeNull();
    // A commit status's link is whatever the service that set it gave.
    expect(targetCiCheckHref({ url: 'javascript:alert(1)' })).toBeNull();
    expect(targetCiCheckHref({ url: 'data:text/html,<b>x</b>' })).toBeNull();
    expect(targetCiCheckHref({ url: 'not a url' })).toBeNull();
  });
});
