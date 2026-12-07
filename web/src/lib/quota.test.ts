import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../../../src/i18n.js';
import {
  agentQuotaText,
  agentsOutOfQuota,
  quotaOut,
  quotasNote,
  quotasOutdatedBy,
  quotasTitle,
  quotaTitle,
} from './quota.js';

/** Local times, as the dashboard shows them. */
const at = (h: number, m: number) => new Date(2026, 11, 2, h, m).toISOString();
const NOW = new Date(2026, 11, 2, 14, 0);
const QUOTA = { since: at(13, 25), until: at(15, 1) };

const HAN = /[一-鿿]/;

describe('agents out of quota', () => {
  afterEach(() => setLang('zh'));

  it('holds until the quota is expected back', () => {
    expect(quotaOut(null, NOW)).toBe(false);
    expect(quotaOut(QUOTA, NOW)).toBe(true);
    expect(quotaOut(QUOTA, new Date(2026, 11, 2, 15, 1))).toBe(false);
  });

  it('says on the Agent page since when and when it is expected back', () => {
    expect(agentQuotaText(QUOTA, NOW)).toBe('额度用尽（从 13:25 起），预计 15:01 恢复');
    // Another day: the date too.
    expect(
      agentQuotaText({ since: new Date(2026, 11, 1, 22, 5).toISOString(), until: at(15, 1) }, NOW),
    ).toBe('额度用尽（从 12-01 22:05 起），预计 15:01 恢复');
    expect(
      agentQuotaText({ since: at(13, 25), until: new Date(2026, 11, 3, 9, 1).toISOString() }, NOW),
    ).toBe('额度用尽（从 13:25 起），预计 12-03 09:01 恢复');
    // None, or back by now.
    expect(agentQuotaText(null, NOW)).toBeNull();
    expect(agentQuotaText(QUOTA, new Date(2026, 11, 2, 15, 2))).toBeNull();
  });

  it('lists on the Home page the agents out of quota now, the longest first', () => {
    const agents = [
      { id: 'reviewer', quota: { since: at(13, 40), until: at(15, 0) } },
      { id: 'coder', quota: QUOTA },
      { id: 'scout', quota: null },
      // Back by now.
      { id: 'old', quota: { since: at(12, 0), until: at(13, 0) } },
    ];
    expect(agentsOutOfQuota(agents, NOW)).toEqual([
      { agentId: 'coder', quota: QUOTA },
      { agentId: 'reviewer', quota: { since: at(13, 40), until: at(15, 0) } },
    ]);
    expect(agentsOutOfQuota([], NOW)).toEqual([]);

    expect(quotasTitle(1)).toBe('Agent 额度用尽');
    expect(quotasTitle(2)).toBe('2 个 Agent 额度用尽');
    expect(quotaTitle({ agentId: 'coder', quota: QUOTA }, NOW)).toBe(
      'Agent coder 额度用尽（从 13:25 起），预计 15:01 恢复',
    );
  });

  it('says nobody needs to act and how the work waits', () => {
    const note = quotasNote();
    expect(note).toContain('不用人处理');
    expect(note).toContain('不消耗重试和重做次数');
    expect(note).toContain('重置时间再加 1 分钟');
    expect(note).toContain('on_rate_limit: switch_agent 的阶段先换到额度还在的 Agent 接着做');
    // The scout still waits for the quota: only the back-off after failures leaves it out.
    expect(note).toContain('也不计入侦察找不到需求或失败时的退避');
    expect(note).not.toContain('侦察也不退避');
  });

  it('reads in English with no Chinese left', () => {
    setLang('en');
    const texts = [
      agentQuotaText(QUOTA, NOW),
      quotasTitle(1),
      quotasTitle(2),
      quotaTitle({ agentId: 'coder', quota: QUOTA }, NOW),
      quotasNote(),
    ];
    expect(texts.slice(0, 4)).toEqual([
      'Out of quota since 13:25; expected back at 15:01',
      'An agent is out of quota',
      '2 agents are out of quota',
      'Agent coder has been out of quota since 13:25; expected back at 15:01',
    ]);
    expect(quotasNote()).toContain('1 minute after the reset time');
    for (const text of texts) expect(text).not.toMatch(HAN);
  });

  it('reloads on what may begin or end it', () => {
    for (const type of [
      'attempt.finished',
      'task.rate_limited',
      'task.agent_switched',
      'scout.completed',
      'scout.rate_limited',
      'config.reloaded',
      'agents.changed',
    ]) {
      expect(quotasOutdatedBy({ type }), type).toBe(true);
    }
    for (const type of ['run.status', 'task.unreachable', 'agent.unreachable']) {
      expect(quotasOutdatedBy({ type }), type).toBe(false);
    }
  });
});
