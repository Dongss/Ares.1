import { afterEach, describe, expect, it } from 'vitest';
import type { AgentSummary, CliInfo } from '../../../src/api/types.js';
import { AgentSchema } from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import {
  agentCliMissing,
  agentPageRow,
  agentStatus,
  agentTotals,
  cliCheckRow,
  clisCheckedAt,
  clisChecking,
  errorText,
  isAgentPageEvent,
  newerClis,
  outcomeRates,
} from './agents.js';

const NO_RUNS: AgentSummary['runs'] = {
  attempts: 0,
  passed: 0,
  rework: 0,
  agentError: 0,
  stopped: 0,
  costUsd: 0,
  costUnknown: 0,
  lastAt: null,
  lastError: null,
};
const NO_SCOUTS: AgentSummary['scouts'] = { scouts: 0, costUsd: 0, costUnknown: 0, lastAt: null };

const entry = (id: string, raw: Record<string, unknown>): AgentSummary['entry'] => ({
  id,
  state: raw.enabled === false ? 'disabled' : 'enabled',
  config: { ...AgentSchema.parse(raw), id },
  rawCli: String(raw.cli),
  rawModel: String(raw.model),
  rawEnabled: typeof raw.enabled === 'boolean' ? raw.enabled : null,
  errors: [],
  warnings: raw.cli === 'codex' && raw.permission === 'safe' ? ['Codex 没有只改文件的模式'] : [],
});

const summary = (
  id: string,
  e: AgentSummary['entry'],
  runs: Partial<AgentSummary['runs']> = {},
  scouts: Partial<AgentSummary['scouts']> = {},
): AgentSummary => ({
  id,
  state: e?.state ?? 'removed',
  entry: e,
  runs: { ...NO_RUNS, ...runs },
  scouts: { ...NO_SCOUTS, ...scouts },
  quota: null,
});

const coder = summary(
  'coder',
  entry('coder', { cli: 'claude-code', model: 'opus', effort: 'xhigh' }),
  {
    attempts: 13,
    passed: 9,
    rework: 2,
    agentError: 1,
    stopped: 1,
    costUsd: 7.78,
    costUnknown: 0,
    lastAt: '2026-11-19T08:00:00.000Z',
    lastError: {
      attemptId: 'att-1',
      runId: 'run-b',
      at: '2026-11-19T07:00:00.000Z',
      message: '模型不存在\n  stderr:   no such model',
      truncated: true,
    },
  },
);

describe('agentPageRow', () => {
  it('shows the configuration, outcome counts and costs of an agent', () => {
    expect(agentPageRow(coder)).toEqual({
      id: 'coder',
      state: 'enabled',
      cli: 'claude-code',
      model: 'opus',
      effort: 'xhigh',
      defaultEffort: false,
      reason: null,
      warnings: [],
      attempts: 13,
      outcomes: '9 / 2 / 1',
      rates: '返工 17%、出错 8%',
      stopped: '另有 1 次被停止或中断',
      runCost: '$7.78',
      scoutCost: null,
      scouts: 0,
      totalCost: '$7.78',
      lastAt: '2026-11-19T08:00:00.000Z',
      lastError: {
        attemptId: 'att-1',
        runId: 'run-b',
        at: '2026-11-19T07:00:00.000Z',
        message: '模型不存在\n  stderr:   no such model',
        truncated: true,
        text: '模型不存在 stderr: no such model…',
      },
    });
  });

  it('marks unknown costs instead of counting them as $0', () => {
    const row = agentPageRow(
      summary(
        'cursor',
        entry('cursor', { cli: 'cursor-agent', model: 'gpt' }),
        { attempts: 3, passed: 3, costUsd: 0, costUnknown: 3 },
        { scouts: 2, costUsd: 0.3, costUnknown: 1, lastAt: '2026-11-19T09:00:00.000Z' },
      ),
    );
    expect(row).toMatchObject({
      effort: null,
      defaultEffort: true,
      runCost: '费用未知',
      scoutCost: '$0.30 + 未知',
      scouts: 2,
      totalCost: '$0.30 + 未知',
      rates: '返工 0%、出错 0%',
      stopped: null,
      // The latest of executions and scouts.
      lastAt: '2026-11-19T09:00:00.000Z',
    });
    const both = agentPageRow(
      summary('a', null, { attempts: 1, costUsd: 1, costUnknown: 1 }, { scouts: 1, costUsd: 0.5 }),
    );
    expect(both.totalCost).toBe('$1.50 + 未知');
  });

  it('carries what to know about an agent in use', () => {
    const row = agentPageRow(
      summary('codex', entry('codex', { cli: 'codex', model: 'gpt-5.5', permission: 'safe' })),
    );
    expect(row).toMatchObject({
      state: 'enabled',
      cli: 'codex',
      reason: null,
      warnings: ['Codex 没有只改文件的模式'],
    });
  });

  it('shows dashes for what an agent never did', () => {
    const row = agentPageRow(
      summary('off', entry('off', { cli: 'claude-code', model: 'haiku', enabled: false })),
    );
    expect(row).toMatchObject({
      state: 'disabled',
      reason: '配置了 enabled: false',
      attempts: 0,
      outcomes: null,
      rates: null,
      stopped: null,
      runCost: null,
      scoutCost: null,
      totalCost: '$0',
      lastAt: null,
      lastError: null,
    });
  });

  it('describes invalid and removed agents', () => {
    const invalid = agentPageRow(
      summary('broken', {
        id: 'broken',
        state: 'invalid',
        config: null,
        rawCli: 'claude-code',
        rawModel: null,
        rawEnabled: null,
        errors: ['model: 必填'],
        warnings: [],
      }),
    );
    expect(invalid).toMatchObject({
      cli: 'claude-code',
      model: null,
      effort: null,
      defaultEffort: false,
      reason: 'model: 必填',
      warnings: [],
    });
    const removed = agentPageRow(summary('old', null, { attempts: 2, rework: 1, agentError: 1 }));
    expect(removed).toMatchObject({
      state: 'removed',
      cli: null,
      model: null,
      effort: null,
      defaultEffort: false,
      reason: 'agents.yaml 中已经没有这一项，这里是它留下的记录',
      outcomes: '0 / 1 / 1',
      rates: '返工 50%、出错 50%',
    });
    expect(agentStatus(removed.state)).toEqual({ label: '已不在配置中', tone: 'muted' });
  });
});

describe('outcomeRates', () => {
  it('only counts executions with an outcome', () => {
    expect(outcomeRates({ ...NO_RUNS, attempts: 3, stopped: 3 })).toBeNull();
    expect(outcomeRates({ ...NO_RUNS, attempts: 5, passed: 2, rework: 1, stopped: 2 })).toBe(
      '返工 33%、出错 0%',
    );
    expect(outcomeRates({ ...NO_RUNS, attempts: 300, passed: 299, agentError: 1 })).toBe(
      '返工 0%、出错 <1%',
    );
  });
});

describe('errorText', () => {
  it('puts the error on one line and marks a cut', () => {
    expect(errorText({ message: '  a\n\n b\tc ', truncated: false })).toBe('a b c');
    expect(errorText({ message: 'abc', truncated: true })).toBe('abc…');
  });
});

describe('agentTotals', () => {
  it('adds up every agent, keeping unknown costs marked', () => {
    const scout = summary('scout', null, {}, { scouts: 2, costUsd: 0.3, costUnknown: 1 });
    const cursor = summary('cursor', null, { attempts: 2, costUnknown: 2 });
    expect(agentTotals([coder, scout, cursor])).toEqual({
      attempts: 15,
      scouts: 2,
      runCost: '$7.78 + 未知',
      scoutCost: '$0.30 + 未知',
      totalCost: '$8.08 + 未知',
    });
    expect(agentTotals([coder])).toMatchObject({
      runCost: '$7.78',
      scoutCost: '$0',
      totalCost: '$7.78',
    });
    expect(agentTotals([])).toEqual({
      attempts: 0,
      scouts: 0,
      runCost: '$0',
      scoutCost: '$0',
      totalCost: '$0',
    });
  });
});

describe('isAgentPageEvent', () => {
  it('reloads when executions, outcomes, scouts or agents.yaml change', () => {
    for (const type of [
      'attempt.finished',
      'task.rework',
      'task.passed',
      'stage.passed',
      'run.blocked',
      'run.status',
      'scout.completed',
      'scout.failed',
      'scout.rate_limited',
      'scout.unreachable',
      'config.reloaded',
      'agents.changed',
    ]) {
      expect(isAgentPageEvent({ type }), type).toBe(true);
    }
    for (const type of ['scout.started', 'run.created', 'approval.requested', 'merge.done']) {
      expect(isAgentPageEvent({ type }), type).toBe(false);
    }
  });
});

describe('in English', () => {
  afterEach(() => setLang('zh'));

  it('describes rates, stopped executions and removed agents without Chinese', () => {
    setLang('en');
    expect(outcomeRates({ ...NO_RUNS, attempts: 4, passed: 2, rework: 1, agentError: 1 })).toBe(
      'Rework 25%, error 25%',
    );
    const one = agentPageRow(summary('old', null, { attempts: 2, rework: 1, stopped: 1 }));
    expect(one.stopped).toBe('1 more was stopped or interrupted');
    expect(one.reason).not.toMatch(/[\u4e00-\u9fff]/);
    const two = agentPageRow(summary('old', null, { attempts: 2, stopped: 2 }));
    expect(two.stopped).toBe('2 more were stopped or interrupted');
    expect(agentStatus('removed')).toEqual({ label: 'No longer configured', tone: 'muted' });
  });
});

/** A CLI as GET /api/config tells it once checked: found, unless `extra` says otherwise. */
const cli = (name: string, extra: Partial<CliInfo> = {}): CliInfo => ({
  cli: name,
  readOnly: true,
  bin: name === 'claude-code' ? 'claude' : name,
  found: true,
  path: `~/.local/bin/${name}`,
  version: '1.0.0',
  problem: null,
  checkedAt: '2026-12-04T08:00:00.000Z',
  checking: false,
  ...extra,
});

const missing = cli('claude-code', {
  found: false,
  path: null,
  version: null,
  problem: 'not_found',
});
const unusable = cli('codex', {
  found: false,
  path: '~/bin/codex',
  version: null,
  problem: 'not_executable',
});
const noVersion = cli('codex', { version: null, problem: 'version_failed' });
const unchecked = cli('cursor-agent', {
  readOnly: false,
  found: null,
  path: null,
  version: null,
  checkedAt: null,
  checking: true,
});
const fake = cli('fake', { bin: null, found: null, path: null, version: null, checkedAt: null });

describe('cliCheckRow', () => {
  afterEach(() => setLang('zh'));

  it('shows a CLI found with where it is and its version', () => {
    expect(cliCheckRow(cli('codex'))).toEqual({
      cli: 'codex',
      status: { label: '找到了', tone: 'success' },
      where: '~/.local/bin/codex',
      version: '1.0.0',
      readOnly: '能',
      note: null,
    });
  });

  it('says what to do about a CLI that is not there, or cannot be executed', () => {
    expect(cliCheckRow(missing)).toEqual({
      cli: 'claude-code',
      status: { label: '没找到', tone: 'danger' },
      where: 'claude',
      version: null,
      readOnly: '能',
      note: '没找到 claude：安装它，或在 config.yaml 的 bins 里写路径（键是 claude-code），改了 bins 要重启 Master。',
    });
    expect(cliCheckRow(unusable)).toMatchObject({
      status: { label: '不能执行', tone: 'danger' },
      where: '~/bin/codex',
      note: '~/bin/codex 不能执行：给它加上执行权限，或在 config.yaml 的 bins 里写别的路径（键是 codex），改了 bins 要重启 Master。',
    });
  });

  it('warns of a CLI whose --version failed, and waits for one being checked', () => {
    expect(cliCheckRow(noVersion)).toMatchObject({
      status: { label: '找到了，读不到版本', tone: 'attention' },
      version: null,
      note: 'codex --version 出错或超过 10 秒没有结束，这个 CLI 可能没装好，Agent 用它时也可能出错。',
    });
    expect(cliCheckRow(unchecked)).toEqual({
      cli: 'cursor-agent',
      status: { label: '检查中…', tone: 'active' },
      where: 'cursor-agent',
      version: null,
      readOnly: '不能',
      note: null,
    });
    expect(cliCheckRow(fake)).toMatchObject({
      status: { label: '不检查', tone: 'muted' },
      where: null,
    });
  });

  it('says it all in English without Chinese', () => {
    setLang('en');
    const rows = [cli('codex'), missing, unusable, noVersion, unchecked, fake].map(cliCheckRow);
    expect(rows.map((r) => r.status.label)).toEqual([
      'Found',
      'Not found',
      'Not executable',
      'Found, no version',
      'Checking…',
      'Not checked',
    ]);
    expect(rows[1]?.note).toBe(
      "claude was not found: install it, or write its path in config.yaml's bins (under claude-code); a change of bins needs a Master restart.",
    );
    for (const row of rows) expect(JSON.stringify(row)).not.toMatch(/[一-鿿]/);
  });
});

describe('the CLIs together', () => {
  it('tell whether a check goes on, and when the last one ended', () => {
    expect(clisChecking([cli('codex'), unchecked])).toBe(true);
    expect(clisChecking([cli('codex'), fake])).toBe(false);
    expect(clisCheckedAt([])).toBeNull();
    expect(clisCheckedAt([unchecked, fake])).toBeNull();
    expect(
      clisCheckedAt([
        cli('codex', { checkedAt: '2026-12-04T08:00:01.000Z' }),
        unchecked,
        cli('claude-code', { checkedAt: '2026-12-04T08:00:03.000Z' }),
      ]),
    ).toBe('2026-12-04T08:00:03.000Z');
  });

  it('show the answer of checking again until the configuration tells a later check', () => {
    const at = (time: string, extra: Partial<CliInfo> = {}) => [
      cli('codex', { checkedAt: `2026-12-04T08:00:0${time}.000Z`, ...extra }),
    ];
    const loaded = at('1', { found: false, problem: 'not_found' });
    const answered = at('2');
    // Nothing answered yet, or nothing loaded yet: the one there is.
    expect(newerClis(loaded, undefined)).toBe(loaded);
    expect(newerClis(undefined, answered)).toBe(answered);
    expect(newerClis(undefined, undefined)).toBeUndefined();
    // The answer of a check that ended after the configuration was loaded.
    expect(newerClis(loaded, answered)).toBe(answered);
    // A check under way since, loaded after the answer: each CLI keeps its last time meanwhile.
    const checking = at('2', { checking: true });
    expect(newerClis(checking, answered)).toBe(checking);
    // A later check, after a reload of the configuration, say.
    const later = at('3');
    expect(newerClis(later, answered)).toBe(later);
    // An answer of no check at all never hides what was loaded.
    expect(newerClis(loaded, [unchecked])).toBe(loaded);
    expect(newerClis([unchecked], answered)).toBe(answered);
  });
});

describe('agentCliMissing', () => {
  afterEach(() => setLang('zh'));

  it('marks an agent whose CLI is not there or cannot be executed, and no other', () => {
    expect(agentCliMissing('claude-code', [missing, cli('codex')])).toBe('CLI 没装');
    expect(agentCliMissing('codex', [missing, unusable])).toBe('CLI 不能执行');
    // Found (its version unknown or not), being checked, never checked, unknown, or no CLI.
    expect(agentCliMissing('codex', [missing, cli('codex')])).toBeNull();
    expect(agentCliMissing('codex', [noVersion])).toBeNull();
    expect(agentCliMissing('cursor-agent', [unchecked])).toBeNull();
    expect(agentCliMissing('fake', [fake])).toBeNull();
    expect(agentCliMissing('nope', [missing])).toBeNull();
    expect(agentCliMissing(null, [missing])).toBeNull();
    setLang('en');
    expect(agentCliMissing('claude-code', [missing])).toBe('CLI not installed');
    expect(agentCliMissing('codex', [unusable])).toBe('CLI not executable');
  });
});
