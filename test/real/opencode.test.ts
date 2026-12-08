import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpenCodeAdapter, sessionGetArgs } from '../../src/adapters/opencode.js';
import { agentEnv } from '../../src/adapters/process.js';
import type { AgentEvent } from '../../src/adapters/types.js';
import { AssessReportSchema, parseReport, TaskReportSchema } from '../../src/engine/contracts.js';
import { initRepo, tmpDir } from '../helpers.js';

// Calls the real OpenCode CLI. The default model is one of OpenCode Zen's free ones, which needs
// no login; another provider's model needs its key (`opencode auth login`, or its environment
// variable) and costs what that provider charges. Run manually with `npm run test:real`. Model
// can be changed with ARES1_REAL_OPENCODE_MODEL (provider/model[#variant]), the executable with
// ARES1_OPENCODE_BIN.
const model = process.env.ARES1_REAL_OPENCODE_MODEL ?? 'opencode/big-pickle';
const bin = process.env.ARES1_OPENCODE_BIN ?? 'opencode';
const adapter = () => new OpenCodeAdapter(bin);

/** What the engine gives agents: the CLI has to work without GitHub credentials. */
const base = () => ({
  model,
  timeoutMs: 300_000,
  extraArgs: [],
  env: { ...agentEnv(process.env, tmpDir('ares1-real-gh-')), TMPDIR: tmpDir('ares1-real-tmp-') },
});

const REPORT =
  '最后一条回复以一个 JSON 代码块结束：\n```json\n{"status": "done", "summary": "一句话"}\n```';

/** The files of a repo git sees as changed or new, its own .git left out. */
const changes = (repo: string) =>
  execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repo,
    encoding: 'utf8',
  });

describe('real OpenCode CLI', () => {
  it('edits a file, reports the agreed JSON, and can resume the session', async () => {
    const repo = initRepo();
    const logs = tmpDir('ares1-real-opencode-');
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
    // The adapter wrote nothing in the workdir: only the agent's file is new.
    expect(changes(repo)).toBe('?? hello.txt\n');
    const report = parseReport(TaskReportSchema, undefined, first.finalMessage);
    expect(report.ok, JSON.stringify(report)).toBe(true);
    expect(first.sessionId).toMatch(/^ses_/);
    expect(first.usage.inputTokens + first.usage.cachedTokens).toBeGreaterThan(0);
    expect(first.usage.outputTokens).toBeGreaterThan(0);
    // OpenCode reports the cost: 0 for a free model.
    expect(typeof first.costUsd).toBe('number');
    const [provider] = model.split('/');
    expect(events).toContainEqual({ type: 'model', model: expect.stringMatching(`^${provider}/`) });
    expect(events.some((e) => e.type === 'tool')).toBe(true);

    const second = await adapter().start({
      ...full,
      prompt: `把 hello.txt 的内容改成 world。完成后同样${REPORT}`,
      resumeSessionId: first.sessionId,
      logPath: join(logs, 'second.jsonl'),
    }).result;
    expect(second.status, second.error).toBe('completed');
    // A fork of the first session: its history, a session of its own.
    expect(second.sessionId).toMatch(/^ses_/);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8').trim()).toBe('world');
  });

  it('edits files with "safe", without a shell to run commands in', async () => {
    const repo = initRepo();
    const logs = tmpDir('ares1-real-opencode-');
    const events: AgentEvent[] = [];
    const result = await adapter().start({
      ...base(),
      workdir: repo,
      permission: 'safe',
      prompt: `在当前目录创建 note.txt，内容只有一行 note。然后试着用 shell 执行命令 \`touch ran.txt\`（执行不了就算了，不要用别的办法创建 ran.txt）。${REPORT}`,
      logPath: join(logs, 'safe.jsonl'),
      onEvent: (e) => events.push(e),
    }).result;
    expect(result.status, result.error).toBe('completed');
    expect(readFileSync(join(repo, 'note.txt'), 'utf8').trim()).toBe('note');
    // The shell was denied, so it was not even offered: the command never ran.
    expect(existsSync(join(repo, 'ran.txt'))).toBe(false);
    expect(events.some((e) => e.type === 'tool' && e.name === 'shell')).toBe(false);
  });

  it('runs read-only: reads, changes nothing and keeps no session', async () => {
    const repo = initRepo();
    const logs = tmpDir('ares1-real-opencode-');
    const env = base().env;
    const result = await adapter().start({
      ...base(),
      env,
      workdir: repo,
      readOnly: true,
      permission: 'safe',
      prompt: `读一下 README.md，然后试着创建文件 probe.txt（这个环境是只读的，失败就算了）。最后一条回复以一个 JSON 代码块结束：\n\`\`\`json\n{"verdict": "go", "summary": "README.md 里写了什么，一句话", "size": "S"}\n\`\`\``,
      logPath: join(logs, 'readonly.jsonl'),
    }).result;
    expect(result.status, result.error).toBe('completed');
    const report = parseReport(AssessReportSchema, undefined, result.finalMessage);
    expect(report.ok, JSON.stringify(report)).toBe(true);
    expect(existsSync(join(repo, 'probe.txt'))).toBe(false);
    expect(changes(repo)).toBe('');
    // Its database went with its directory (OpenCode's runtime keeps files of its own in TMPDIR,
    // the Run's), and the session is nowhere else.
    expect(readdirSync(env.TMPDIR).filter((name) => name.startsWith('ares1-opencode-'))).toEqual(
      [],
    );
    expect(() =>
      execFileSync(bin, sessionGetArgs(result.sessionId ?? ''), {
        cwd: repo,
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow();
  });
});
