import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StreamJsonParser } from '../src/adapters/claude-code.js';
import { CodexJsonParser } from '../src/adapters/codex.js';
import { CursorStreamParser } from '../src/adapters/cursor-agent.js';
import { GeminiStreamParser } from '../src/adapters/gemini.js';
import { OpenCodeJsonParser } from '../src/adapters/opencode.js';
import type { AgentAdapter, AgentResult } from '../src/adapters/types.js';
import { CLI_TRAITS, cliTraits, type KnownCli } from '../src/config/clis.js';
import { effortFieldProblem, effortInModelName } from '../src/config/effort.js';
import { agentSettingWarnings } from '../src/config/flow.js';
import { setLang } from '../src/i18n.js';
import { BUILTIN_READ_ONLY_CLIS, builtinAdapters } from '../src/master.js';

afterEach(() => setLang('zh'));

const hasChinese = (s: string) => /[一-鿿]/.test(s);

/** Feeds the lines to a parser, then its result. */
function feed(
  parser: { feed(line: string): void; toResult(exitCode: number | null): AgentResult },
  lines: object[],
): AgentResult {
  for (const line of lines) parser.feed(JSON.stringify(line));
  return parser.toResult(0);
}

/**
 * A run that went well, in each CLI's output, with all it says of tokens and cost (shapes as each
 * adapter's own tests have them), through the adapter's parser. A new CLI needs one.
 */
const SUCCESSFUL_RUN = {
  'claude-code': () =>
    feed(new StreamJsonParser(), [
      { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-4-5' },
      { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'ok' }] } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        session_id: 's1',
        total_cost_usd: 0.0123,
        usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 20 },
      },
    ]),
  'cursor-agent': () =>
    feed(new CursorStreamParser(), [
      { type: 'system', subtype: 'init', session_id: 's1', model: 'gpt-5' },
      { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'ok' }] } },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        session_id: 's1',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 5 },
      },
    ]),
  codex: () =>
    feed(new CodexJsonParser(), [
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } },
      {
        type: 'turn.completed',
        usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 80 },
      },
    ]),
  gemini: () =>
    feed(new GeminiStreamParser(), [
      { type: 'init', session_id: 's1', model: 'gemini-2.5-pro' },
      { type: 'message', role: 'assistant', content: 'ok', delta: true },
      {
        type: 'result',
        status: 'success',
        stats: {
          total_tokens: 150,
          input_tokens: 100,
          output_tokens: 50,
          cached: 0,
          input: 100,
          models: { 'gemini-2.5-pro': { total_tokens: 150 } },
        },
      },
    ]),
  opencode: () => {
    const parser = new OpenCodeJsonParser();
    const tokens = { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } };
    for (const line of [
      { type: 'step_start', sessionID: 's1', part: { messageID: 'm1' } },
      { type: 'text', sessionID: 's1', part: { messageID: 'm1', text: 'ok' } },
      { type: 'step_finish', sessionID: 's1', part: { messageID: 'm1', cost: 0.002, tokens } },
    ]) {
      parser.feed(JSON.stringify(line));
    }
    parser.readSession(JSON.stringify({ data: { id: 's1', cost: 0.0021, tokens } }));
    return parser.toResult(0);
  },
} satisfies Record<KnownCli, () => AgentResult>;

describe('CLI traits', () => {
  for (const adapter of builtinAdapters()) {
    describe(adapter.cli, () => {
      const traits = cliTraits(adapter.cli);

      it('is described', () => {
        expect(traits).toBeDefined();
      });

      it("starts the description's executable by default", () => {
        const Adapter = adapter.constructor as new () => AgentAdapter;
        expect(new Adapter().bin).toBe(traits?.bin);
        expect(adapter.bin).toBe(traits?.bin);
      });

      it('runs read-only exactly when the description says it can', () => {
        expect(adapter.supportsReadOnly === true).toBe(traits?.readOnly);
        expect(BUILTIN_READ_ONLY_CLIS.includes(adapter.cli)).toBe(traits?.readOnly);
      });
    });
  }

  it("takes config.yaml's bins over the description's executable", () => {
    const adapters = builtinAdapters({ codex: '/opt/codex', 'claude-code': '/opt/claude' });
    const bins = Object.fromEntries(adapters.map((a) => [a.cli, a.bin]));
    expect(bins).toEqual({
      'claude-code': '/opt/claude',
      'cursor-agent': CLI_TRAITS['cursor-agent'].bin,
      codex: '/opt/codex',
      gemini: CLI_TRAITS.gemini.bin,
      opencode: CLI_TRAITS.opencode.bin,
    });
  });

  it('has a built-in Gemini CLI adapter, its executable from bins or else gemini', () => {
    const gemini = (bins?: Record<string, string>) =>
      builtinAdapters(bins).find((a) => a.cli === 'gemini');
    expect(gemini()?.bin).toBe('gemini');
    expect(gemini()?.supportsReadOnly).toBe(false);
    expect(gemini({ gemini: '/x/gemini' })?.bin).toBe('/x/gemini');
    expect(builtinAdapters().map((a) => a.cli)).toEqual([
      'claude-code',
      'cursor-agent',
      'codex',
      'gemini',
      'opencode',
    ]);
  });

  it('has a built-in OpenCode adapter, its executable from bins or else opencode', () => {
    const opencode = (bins?: Record<string, string>) =>
      builtinAdapters(bins).find((a) => a.cli === 'opencode');
    expect(opencode()?.bin).toBe('opencode');
    expect(opencode()?.supportsReadOnly).toBe(true);
    expect(opencode({ opencode: '/x/opencode' })?.bin).toBe('/x/opencode');
    expect(BUILTIN_READ_ONLY_CLIS).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('describes the three CLIs as they are', () => {
    expect(cliTraits('claude-code')).toMatchObject({
      bin: 'claude',
      readOnly: true,
      effort: 'arg',
      reportsCost: true,
      strictSafe: true,
    });
    expect(cliTraits('cursor-agent')).toMatchObject({
      bin: 'cursor-agent',
      readOnly: false,
      effort: 'model',
      reportsCost: false,
      strictSafe: true,
    });
    expect(cliTraits('codex')).toMatchObject({
      bin: 'codex',
      readOnly: true,
      effort: 'arg',
      reportsCost: false,
      strictSafe: false,
    });
  });

  it('describes Gemini CLI: no read-only, no effort, no cost, safe not strict', () => {
    expect(cliTraits('gemini')).toMatchObject({
      bin: 'gemini',
      readOnly: false,
      effort: 'none',
      reportsCost: false,
      strictSafe: false,
    });
  });

  it('describes OpenCode: read-only, the effort in the model, its cost, safe strict', () => {
    expect(cliTraits('opencode')).toMatchObject({
      bin: 'opencode',
      readOnly: true,
      effort: 'model',
      effortExample: 'anthropic/claude-sonnet-4-5#high',
      reportsCost: true,
      strictSafe: true,
    });
  });

  it('reports a cost exactly where the description says the CLI does', () => {
    for (const [cli, traits] of Object.entries(CLI_TRAITS)) {
      const result = SUCCESSFUL_RUN[cli as KnownCli]();
      expect(result.status, cli).toBe('completed');
      expect(result.usage.inputTokens + result.usage.outputTokens, cli).toBeGreaterThan(0);
      expect(result.costUsd !== undefined, cli).toBe(traits.reportsCost);
      if (traits.reportsCost) expect(result.costUsd, cli).toBeGreaterThan(0);
    }
  });

  it("matches the documents' table of CLIs: executable, read-only and cost", () => {
    const doc = readFileSync(
      join(import.meta.dirname, '..', 'docs', 'running', 'agents.md'),
      'utf8',
    );
    const header = '| `cli` | 默认的可执行文件 |';
    expect(doc).toContain(header);
    const table = doc.slice(doc.indexOf(header) + header.length).split('\n\n')[0] ?? '';
    /** The table's rows by `cli`: its cells after the first. */
    const rows = new Map(
      [...table.matchAll(/^\| `([\w-]+)` \|(.*)\|$/gm)].map(([, cli, rest]) => [
        cli,
        (rest ?? '').split('|').map((cell) => cell.trim()),
      ]),
    );
    expect([...rows.keys()]).toEqual(Object.keys(CLI_TRAITS));
    for (const [cli, traits] of Object.entries(CLI_TRAITS)) {
      const [bin, readOnly, , cost] = rows.get(cli) ?? [];
      expect(bin, cli).toBe(`\`${traits.bin}\``);
      expect(readOnly, cli).toBe(traits.readOnly ? '能' : '不能');
      expect(cost, cli).toBe(
        traits.reportsCost ? 'CLI 自己报' : '不报，配了 `price` 由 Master 估算',
      );
    }
  });

  it('knows no CLI by a key of the prototype, nor an unknown one', () => {
    expect(cliTraits('constructor')).toBeUndefined();
    expect(cliTraits('toString')).toBeUndefined();
    expect(cliTraits('__proto__')).toBeUndefined();
    expect(cliTraits('aider')).toBeUndefined();
    expect(effortInModelName('constructor')).toBe(false);
    expect(effortFieldProblem('constructor')).toBeUndefined();
    expect(agentSettingWarnings({ cli: 'constructor', permission: 'safe' })).toEqual([]);
  });
});

describe('effort by CLI', () => {
  it('is part of the model names only for cursor-agent and OpenCode', () => {
    expect(effortInModelName('cursor-agent')).toBe(true);
    expect(effortInModelName('opencode')).toBe(true);
    expect(effortInModelName('claude-code')).toBe(false);
    expect(effortInModelName('codex')).toBe(false);
    expect(effortInModelName('aider')).toBe(false);
  });

  it('refuses the field only where the CLI takes no effort in it', () => {
    expect(effortFieldProblem('claude-code')).toBeUndefined();
    expect(effortFieldProblem('codex')).toBeUndefined();
    expect(effortFieldProblem('aider')).toBeUndefined();
    expect(effortFieldProblem('cursor-agent')).toBe(
      'cursor-agent 的 effort 包含在模型名里（如 grok-4.7-high），请写进 model，不要配置 effort 字段',
    );
  });

  it('says why in English', () => {
    setLang('en');
    const problem = effortFieldProblem('cursor-agent');
    expect(problem).toBe(
      "cursor-agent's effort is part of the model name (e.g. grok-4.7-high): put it in model and do not set the effort field",
    );
    expect(hasChinese(problem ?? '')).toBe(false);
  });

  it("refuses the field for OpenCode, with an example of a model's variant", () => {
    expect(effortFieldProblem('opencode')).toBe(
      'opencode 的 effort 包含在模型名里（如 anthropic/claude-sonnet-4-5#high），请写进 model，不要配置 effort 字段',
    );
    setLang('en');
    const problem = effortFieldProblem('opencode');
    expect(problem).toBe(
      "opencode's effort is part of the model name (e.g. anthropic/claude-sonnet-4-5#high): put it in model and do not set the effort field",
    );
    expect(hasChinese(problem ?? '')).toBe(false);
  });

  it('refuses the field for Gemini CLI, which takes no effort at all', () => {
    expect(effortInModelName('gemini')).toBe(false);
    expect(effortFieldProblem('gemini')).toBe('gemini 不能配置 effort，请去掉 effort 字段');
    setLang('en');
    const problem = effortFieldProblem('gemini');
    expect(problem).toBe('gemini does not take an effort: remove the effort field');
    expect(hasChinese(problem ?? '')).toBe(false);
  });
});

describe('permission: safe by CLI', () => {
  it('warns of Codex, not of the CLIs with an edits-only mode', () => {
    for (const cli of ['claude-code', 'cursor-agent', 'opencode', 'aider']) {
      expect(agentSettingWarnings({ cli, permission: 'safe' })).toEqual([]);
    }
    expect(agentSettingWarnings({ cli: 'codex', permission: 'full' })).toEqual([]);
    const [warning, ...rest] = agentSettingWarnings({ cli: 'codex', permission: 'safe' });
    expect(rest).toEqual([]);
    expect(warning).toMatch(/^Codex 没有「只改文件、不执行命令」的模式/);
  });

  it('warns of Gemini CLI, whose auto_edit mode it can leave by itself', () => {
    expect(agentSettingWarnings({ cli: 'gemini', permission: 'full' })).toEqual([]);
    const [warning, ...rest] = agentSettingWarnings({ cli: 'gemini', permission: 'safe' });
    expect(rest).toEqual([]);
    expect(warning).toMatch(/^Gemini CLI 的 permission: safe 用 auto_edit 模式/);
    expect(warning).toContain('yolo');

    setLang('en');
    const [en] = agentSettingWarnings({ cli: 'gemini', permission: 'safe' });
    expect(en).toMatch(/^Gemini CLI runs permission: safe in its auto_edit mode/);
    expect(en).toContain('yolo');
    expect(hasChinese(en ?? '')).toBe(false);
  });

  it('warns in the language in use', () => {
    setLang('en');
    const warnings = agentSettingWarnings({ cli: 'codex', permission: 'safe' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Codex has no "edits only, no commands" mode/);
    expect(hasChinese(warnings[0] ?? '')).toBe(false);
  });
});
