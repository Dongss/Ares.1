import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GeminiAdapter } from '../../src/adapters/gemini.js';
import { agentEnv } from '../../src/adapters/process.js';
import type { AgentEvent } from '../../src/adapters/types.js';
import { parseReport, TaskReportSchema } from '../../src/engine/contracts.js';
import { initRepo, tmpDir } from '../helpers.js';

// Calls the real Gemini CLI (uses the logged-in account's quota, or GEMINI_API_KEY's; needs a
// `gemini` that is logged in: an expired Google login fails the run). Run manually with
// `npm run test:real`. Model can be changed with ARES1_REAL_GEMINI_MODEL, the executable with
// ARES1_GEMINI_BIN.
const model = process.env.ARES1_REAL_GEMINI_MODEL ?? 'gemini-2.5-flash';
const adapter = () => new GeminiAdapter(process.env.ARES1_GEMINI_BIN ?? 'gemini');

/** What the engine gives agents: the CLI has to work without GitHub credentials. */
const base = () => ({
  model,
  timeoutMs: 300_000,
  extraArgs: [],
  env: agentEnv(process.env, tmpDir('ares1-real-gh-')),
});

const REPORT =
  '最后一条回复以一个 JSON 代码块结束：\n```json\n{"status": "done", "summary": "一句话"}\n```';

describe('real Gemini CLI', () => {
  it('edits a file, reports the agreed JSON, and can resume the session', async () => {
    const repo = initRepo();
    const logs = tmpDir('ares1-real-gemini-');
    const events: AgentEvent[] = [];
    const full = { ...base(), workdir: repo, permission: 'full' as const };

    const first = await adapter().start({
      ...full,
      prompt: `在当前目录创建 hello.txt，内容只有一行 hello。不要做别的事。${REPORT}`,
      logPath: join(logs, 'first.jsonl'),
      onEvent: (e) => events.push(e),
    }).result;
    expect(first.status, first.error).toBe('completed');
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8').trim()).toBe('hello');
    const report = parseReport(TaskReportSchema, undefined, first.finalMessage);
    expect(report.ok, JSON.stringify(report)).toBe(true);
    expect(first.sessionId).toBeTruthy();
    expect(first.usage.inputTokens + first.usage.cachedTokens).toBeGreaterThan(0);
    expect(first.usage.outputTokens).toBeGreaterThan(0);
    // No cost from Gemini: the Master estimates it from the agent's price.
    expect(first.costUsd).toBeUndefined();
    expect(events.some((e) => e.type === 'model' && e.model.startsWith('gemini'))).toBe(true);
    expect(events.some((e) => e.type === 'tool')).toBe(true);

    const second = await adapter().start({
      ...full,
      prompt: `把 hello.txt 的内容改成 world。完成后同样${REPORT}`,
      resumeSessionId: first.sessionId,
      logPath: join(logs, 'second.jsonl'),
    }).result;
    expect(second.status, second.error).toBe('completed');
    expect(second.sessionId).toBe(first.sessionId);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8').trim()).toBe('world');
  });

  it('edits files with "safe", without a shell to run commands in', async () => {
    const repo = initRepo();
    const logs = tmpDir('ares1-real-gemini-');
    const events: AgentEvent[] = [];
    const result = await adapter().start({
      ...base(),
      workdir: repo,
      permission: 'safe',
      prompt: `在当前目录创建 note.txt，内容只有一行 note。然后试着执行 shell 命令 \`touch ran.txt\`（执行不了就算了，不要用别的办法创建 ran.txt）。${REPORT}`,
      logPath: join(logs, 'safe.jsonl'),
      onEvent: (e) => events.push(e),
    }).result;
    expect(result.status, result.error).toBe('completed');
    expect(readFileSync(join(repo, 'note.txt'), 'utf8').trim()).toBe('note');
    // Without a terminal, auto_edit leaves the shell out: the command never ran.
    expect(existsSync(join(repo, 'ran.txt'))).toBe(false);
    expect(events.some((e) => e.type === 'tool' && e.name === 'run_shell_command')).toBe(false);
  });
});
