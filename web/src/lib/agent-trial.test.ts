import { afterEach, describe, expect, it } from 'vitest';
import type { AgentSummary, AgentTrialKind } from '../../../src/api/types.js';
import { AgentSchema } from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import {
  AGENT_TRIAL_KIND,
  type AgentTrialState,
  agentTrialable,
  agentTrialSummary,
  isAgentTrialKind,
  trialCostText,
  trialTimeLimit,
  withAgentTrial,
} from './agent-trial.js';

afterEach(() => setLang('zh'));

const KINDS: AgentTrialKind[] = [
  'not_installed',
  'auth',
  'rate_limited',
  'unreachable',
  'timeout',
  'failed',
];

const hasChinese = (s: string) => /[一-鿿]/.test(s);

describe('the kinds of a failed trial', () => {
  it('has a label and advice for each kind in both languages', () => {
    expect(Object.keys(AGENT_TRIAL_KIND).sort()).toEqual([...KINDS].sort());
    for (const kind of KINDS) {
      expect(AGENT_TRIAL_KIND[kind].label, kind).toBeTruthy();
      expect(AGENT_TRIAL_KIND[kind].advice, kind).toBeTruthy();
    }
    setLang('en');
    for (const kind of KINDS) {
      const { label, advice } = AGENT_TRIAL_KIND[kind];
      expect(label, kind).toBeTruthy();
      expect(hasChinese(label), kind).toBe(false);
      expect(hasChinese(advice), kind).toBe(false);
    }
  });

  it('tells what to do about each', () => {
    expect(AGENT_TRIAL_KIND.not_installed.advice).toBe(
      '安装这个 CLI，或者在 config.yaml 的 bins 里写对它的可执行文件。',
    );
    expect(AGENT_TRIAL_KIND.auth.advice).toBe(
      '在本机用这个 CLI 登录，或者检查 API key 和账号的权限。',
    );
    expect(AGENT_TRIAL_KIND.rate_limited.advice).toBe('等额度恢复，或者换一个 Agent。');
    expect(AGENT_TRIAL_KIND.unreachable.advice).toBe('检查网络、代理，以及所在地区是否被拦。');
    expect(AGENT_TRIAL_KIND.timeout.advice).toBe('3 分钟内没有答完，检查网络或模型名。');
    expect(AGENT_TRIAL_KIND.failed.advice).toBe('看错误信息找原因。');
    setLang('en');
    expect(AGENT_TRIAL_KIND.not_installed.advice).toBe(
      "Install the CLI, or point config.yaml's bins at its executable.",
    );
    expect(AGENT_TRIAL_KIND.auth.advice).toBe(
      "Log in with the CLI on this machine, or check the API key and the account's permissions.",
    );
    expect(AGENT_TRIAL_KIND.rate_limited.advice).toBe(
      'Wait for the quota to come back, or use another agent.',
    );
    expect(AGENT_TRIAL_KIND.unreachable.advice).toBe(
      'Check the network and the proxy, and whether your region is blocked.',
    );
    expect(AGENT_TRIAL_KIND.timeout.advice).toBe(
      'No answer within 3 minutes: check the network or the model name.',
    );
  });

  it('picks the language when read, not when imported', () => {
    const label = AGENT_TRIAL_KIND.auth.label;
    setLang('en');
    expect(AGENT_TRIAL_KIND.auth.label).not.toBe(label);
    expect(AGENT_TRIAL_KIND.auth.label).toBe('Not logged in or not allowed');
  });

  it('says the time limit from the trial timeout', () => {
    expect(trialTimeLimit()).toBe('3 分钟');
    setLang('en');
    expect(trialTimeLimit()).toBe('3 minutes');
  });

  it('knows which values are kinds', () => {
    for (const kind of KINDS) expect(isAgentTrialKind(kind)).toBe(true);
    expect(isAgentTrialKind('toString')).toBe(false);
    expect(isAgentTrialKind('crashed')).toBe(false);
    expect(isAgentTrialKind(null)).toBe(false);
  });
});

describe('which agents can be tried', () => {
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
  const NO_SCOUTS: AgentSummary['scouts'] = {
    scouts: 0,
    costUsd: 0,
    costUnknown: 0,
    lastAt: null,
  };
  const config = { ...AgentSchema.parse({ cli: 'claude-code', model: 'sonnet' }), id: 'coder' };
  const agent = (state: AgentSummary['state']): AgentSummary => ({
    id: 'coder',
    state,
    entry:
      state === 'removed'
        ? null
        : {
            id: 'coder',
            state,
            rawCli: 'claude-code',
            rawModel: 'sonnet',
            rawEnabled: null,
            config: state === 'invalid' ? null : config,
            errors: state === 'invalid' ? ['model: Required'] : [],
            warnings: [],
          },
    runs: NO_RUNS,
    scouts: NO_SCOUTS,
    quota: null,
  });

  it('tries only enabled entries of agents.yaml', () => {
    expect(agentTrialable(agent('enabled'))).toBe(true);
    expect(agentTrialable(agent('disabled'))).toBe(false);
    expect(agentTrialable(agent('invalid'))).toBe(false);
    expect(agentTrialable(agent('removed'))).toBe(false);
  });
});

describe('how a trial went', () => {
  it('sums up a success: duration, cost and model', () => {
    const s = agentTrialSummary({
      ok: true,
      durationMs: 12_400,
      costUsd: 0.0123,
      model: 'claude-sonnet-4-5',
    });
    expect(s).toEqual({
      status: { label: '成功', tone: 'success' },
      duration: '用时 12 秒',
      cost: '费用 $0.01',
      model: '模型 claude-sonnet-4-5',
      kind: null,
      message: null,
    });
    setLang('en');
    expect(
      agentTrialSummary({ ok: true, durationMs: 72_000, costUsd: 0.004, model: 'gpt-5.5' }),
    ).toEqual({
      status: { label: 'Succeeded', tone: 'success' },
      duration: 'Took 1m 12s',
      cost: 'Cost $0.0040',
      model: 'Model gpt-5.5',
      kind: null,
      message: null,
    });
  });

  it('says the cost is unknown when neither reported nor estimated', () => {
    expect(agentTrialSummary({ ok: true, durationMs: 1000, model: 'm' }).cost).toBe('费用 未知');
    setLang('en');
    expect(agentTrialSummary({ ok: true, durationMs: 1000, model: 'm' }).cost).toBe('Cost unknown');
  });

  it('sums up a failure with its kind, the advice and the message', () => {
    const s = agentTrialSummary({
      ok: false,
      durationMs: 3_000,
      model: 'sonnet',
      kind: 'auth',
      message: '  Invalid API key · Please run /login  ',
    });
    expect(s.status).toEqual({ label: '失败', tone: 'danger' });
    expect(s.kind).toEqual({
      kind: 'auth',
      label: '没有登录或没有权限',
      advice: '在本机用这个 CLI 登录，或者检查 API key 和账号的权限。',
    });
    expect(s.message).toBe('Invalid API key · Please run /login');
    expect(s.cost).toBe('费用 未知');
    setLang('en');
    const en = agentTrialSummary({ ok: false, durationMs: 3_000, kind: 'rate_limited' });
    expect(en.status.label).toBe('Failed');
    expect(en.kind?.label).toBe('Out of quota or rate-limited');
    expect(en.model).toBeNull();
    expect(en.message).toBeNull();
  });

  it('gives every kind its advice, and a failure without a kind counts as failed', () => {
    for (const kind of KINDS) {
      const s = agentTrialSummary({ ok: false, durationMs: 0, kind });
      expect(s.kind?.kind, kind).toBe(kind);
      expect(s.kind?.advice, kind).toBe(AGENT_TRIAL_KIND[kind].advice);
    }
    expect(agentTrialSummary({ ok: false, durationMs: 0 }).kind?.kind).toBe('failed');
  });

  it('costs nothing when the CLI was never started', () => {
    // Not installed: nothing ran, so no cost is not an unknown one.
    const s = agentTrialSummary({
      ok: false,
      durationMs: 2,
      kind: 'not_installed',
      message: 'The executable claude of the CLI claude-code is not on this machine',
    });
    expect(s.cost).toBe('费用 $0');
    expect(s.model).toBeNull();
  });

  it('words the cost of a recorded trial the same way', () => {
    expect(trialCostText(0.5, null)).toBe('$0.50');
    expect(trialCostText(0, 'auth')).toBe('$0');
    expect(trialCostText(null, 'not_installed')).toBe('$0');
    expect(trialCostText(null, 'auth')).toBe('未知');
    expect(trialCostText(Number.NaN, null)).toBe('未知');
    setLang('en');
    expect(trialCostText(undefined, 'timeout')).toBe('unknown');
  });

  it('has no Chinese left in English, whatever the kind', () => {
    setLang('en');
    for (const kind of KINDS) {
      const s = agentTrialSummary({ ok: false, durationMs: 90_000, kind, model: 'sonnet' });
      for (const text of [
        s.status.label,
        s.duration,
        s.cost,
        s.model,
        s.kind?.label,
        s.kind?.advice,
      ]) {
        expect(hasChinese(text ?? ''), `${kind}: ${text}`).toBe(false);
      }
    }
  });
});

describe("each agent's trial on the page", () => {
  it('keeps the trials of agents apart, and forgets a dismissed one', () => {
    const running: AgentTrialState = { status: 'running' };
    let trials = withAgentTrial({}, 'coder', running);
    trials = withAgentTrial(trials, 'reviewer', { status: 'error', error: 'busy' });
    const before = trials;
    trials = withAgentTrial(trials, 'coder', {
      status: 'done',
      result: { ok: true, durationMs: 1 },
    });
    expect(before.coder).toEqual(running);
    expect(trials).toEqual({
      coder: { status: 'done', result: { ok: true, durationMs: 1 } },
      reviewer: { status: 'error', error: 'busy' },
    });
    expect(withAgentTrial(trials, 'coder', undefined)).toEqual({
      reviewer: { status: 'error', error: 'busy' },
    });
  });
});
