import { afterEach, describe, expect, it } from 'vitest';
import type { AgentOutageView } from '../../../src/api/types.js';
import { setLang } from '../../../src/i18n.js';
import {
  outageError,
  outageErrorSummary,
  outageStatusText,
  outagesNote,
  outagesOutdatedBy,
  outagesTitle,
  outageTitle,
} from './outages.js';

const BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed";

/** Local times, as the dashboard shows them. */
const at = (h: number, m: number) => new Date(2026, 11, 2, h, m).toISOString();
const NOW = new Date(2026, 11, 2, 15, 40);

const outage = (over: Partial<AgentOutageView> = {}): AgentOutageView => ({
  agentId: 'coder',
  since: at(13, 25),
  lastAt: at(15, 30),
  lastError: BLOCKED,
  notified: true,
  ...over,
});

const HAN = /[一-鿿]/;

describe('the Home page panel of agent outages', () => {
  afterEach(() => setLang('zh'));

  it('names the agent and since when it cannot reach its API', () => {
    expect(outagesTitle(1)).toBe('Agent 连不上 API');
    expect(outagesTitle(2)).toBe('2 个 Agent 连不上 API');
    expect(outageTitle(outage(), NOW)).toBe('Agent coder 从 13:25:00 起连不上 API');
    // Another day: the date too.
    expect(outageTitle(outage({ since: new Date(2026, 11, 1, 22, 5).toISOString() }), NOW)).toBe(
      'Agent coder 从 12-01 22:05 起连不上 API',
    );
  });

  it('says how long it has lasted and whether you were told', () => {
    expect(outageStatusText(outage(), NOW)).toBe(
      '已持续 2 小时 15 分，最后一次在 15:30:00 连不上；已通知，恢复时会再通知一次',
    );
    expect(
      outageStatusText(outage({ since: at(15, 20), lastAt: at(15, 36), notified: false }), NOW),
    ).toBe('已持续 20 分 0 秒，最后一次在 15:36:00 连不上；持续满 30 分钟时通知一次');
  });

  it('says nobody needs to act and how the work waits', () => {
    const note = outagesNote();
    expect(note).toContain('不用人处理');
    expect(note).toContain('不消耗重试和重做次数');
    expect(note).toContain('间隔从 1 分钟起翻倍，最长 15 分钟');
    // The scout still waits for the API: only the back-off after failures leaves it out.
    expect(note).toContain('也不计入侦察找不到需求或失败时的退避');
    expect(note).not.toContain('侦察也不退避');
  });

  it("sums up the latest error by its first line, and keeps the CLI's whole text", () => {
    expect(outageErrorSummary(outage())).toEqual({ text: BLOCKED, more: false });
    expect(outageError(outage())).toBe(BLOCKED);

    const lines = outageErrorSummary(
      outage({ lastError: '\u001b[31mAPI Error: 529\u001b[0m\n  {"type":"overloaded_error"}\n' }),
    );
    expect(lines).toEqual({ text: 'API Error: 529', more: true });

    const long = `fetch failed: ${'x'.repeat(300)}`;
    const cut = outageErrorSummary(outage({ lastError: long }));
    expect(cut?.more).toBe(true);
    expect(cut?.text).toBe(`${long.slice(0, 200)}…`);
    expect(outageError(outage({ lastError: long }))).toBe(long);

    expect(outageErrorSummary(outage({ lastError: null }))).toBeNull();
    expect(outageErrorSummary(outage({ lastError: ' \n ' }))).toBeNull();
    expect(outageError(outage({ lastError: null }))).toBeNull();
  });

  it('reloads on what may begin, end or tell of an outage', () => {
    for (const type of [
      'agent.unreachable',
      'agent.reachable',
      'attempt.finished',
      'task.unreachable',
      'task.rate_limited',
      'scout.unreachable',
      'scout.completed',
      'scout.failed',
    ]) {
      expect(outagesOutdatedBy(type), type).toBe(true);
    }
    for (const type of ['attempt.started', 'agent.selected', 'run.status', 'stage.passed']) {
      expect(outagesOutdatedBy(type), type).toBe(false);
    }
  });

  it('reads in English with no Chinese left', () => {
    setLang('en');
    const texts = [
      outagesTitle(1),
      outagesTitle(3),
      outagesNote(),
      outageTitle(outage(), NOW),
      outageStatusText(outage(), NOW),
      outageStatusText(outage({ notified: false }), NOW),
    ];
    for (const text of texts) expect(text).not.toMatch(HAN);
    expect(texts.slice(0, 2)).toEqual([
      'An agent cannot reach its API',
      '3 agents cannot reach their API',
    ]);
    expect(outageTitle(outage(), NOW)).toBe('Agent coder has not reached its API since 13:25:00');
    expect(outageStatusText(outage(), NOW)).toBe(
      'For 2h 15m now, the latest failure at 15:30:00; you were told, and will be again once it is over',
    );
    expect(outageStatusText(outage({ notified: false }), NOW)).toBe(
      'For 2h 15m now, the latest failure at 15:30:00; you will be told once it has lasted 30 minutes',
    );
    expect(outagesNote()).toContain(
      'try again after 1 minute at first, then twice as long each time, up to 15 minutes',
    );
  });
});
