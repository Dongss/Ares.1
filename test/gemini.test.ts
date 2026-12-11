import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiAdapter, GeminiStreamParser } from '../src/adapters/gemini.js';
import { AGENT_GH_TOKEN, agentEnv } from '../src/adapters/process.js';
import type { AgentEvent, StartInput } from '../src/adapters/types.js';
import { setLang } from '../src/i18n.js';
import { tmpDir, writeFile } from './helpers.js';

// `gemini --output-format stream-json` lines as Gemini CLI 0.46.0 writes them: shapes and error
// texts as its source has them (the login of the machine they were checked on had expired, so
// they could not be recorded from a run). The login failure is as that CLI printed it.
const TS = '2026-12-08T01:23:45.678Z';
const SESSION = '3f2b9c4e-8a71-4d0e-9b6f-2c5d7e1a9b30';
const init = (model = 'gemini-2.5-pro', session = SESSION) =>
  `{"type":"init","timestamp":"${TS}","session_id":"${session}","model":"${model}"}`;
const USER = `{"type":"message","timestamp":"${TS}","role":"user","content":"读一下 note.txt，然后跑测试"}`;
const said = (content: string) =>
  `{"type":"message","timestamp":"${TS}","role":"assistant","content":${JSON.stringify(content)},"delta":true}`;
const READ = `{"type":"tool_use","timestamp":"${TS}","tool_name":"read_file","tool_id":"read_file_1765157025678_0","parameters":{"file_path":"note.txt"}}`;
const READ_DONE = `{"type":"tool_result","timestamp":"${TS}","tool_id":"read_file_1765157025678_0","status":"success","output":""}`;
const SHELL = `{"type":"tool_use","timestamp":"${TS}","tool_name":"run_shell_command","tool_id":"run_shell_command_1765157027001_1","parameters":{"command":"npm test","description":"Run the tests"}}`;
const SHELL_DONE = `{"type":"tool_result","timestamp":"${TS}","tool_id":"run_shell_command_1765157027001_1","status":"success","output":"Tests passed"}`;
const EDIT = `{"type":"tool_use","timestamp":"${TS}","tool_name":"replace","tool_id":"replace_1765157029002_2","parameters":{"file_path":"/work/src/a.ts","old_string":"a","new_string":"b","instruction":"Rename a to b"}}`;
const SEARCH = `{"type":"tool_use","timestamp":"${TS}","tool_name":"google_web_search","tool_id":"google_web_search_1765157030003_3","parameters":{"query":"gemini cli stream-json"}}`;
/** Two models: the one asked for, and a small one for a side task (routing, say). */
const STATS = `{"total_tokens":2150,"input_tokens":1800,"output_tokens":150,"cached":1200,"input":600,"duration_ms":5123,"tool_calls":3,"models":{"gemini-2.5-pro":{"total_tokens":2040,"input_tokens":1700,"output_tokens":140,"cached":1200,"input":500},"gemini-2.5-flash-lite":{"total_tokens":110,"input_tokens":100,"output_tokens":10,"cached":0,"input":100}}}`;
const SUCCESS = `{"type":"result","timestamp":"${TS}","status":"success","stats":${STATS}}`;
const NO_STATS = `{"total_tokens":0,"input_tokens":0,"output_tokens":0,"cached":0,"input":0,"duration_ms":0,"tool_calls":0,"models":{}}`;
const failed = (message: string, type = 'Error') =>
  `{"type":"result","timestamp":"${TS}","status":"error","error":{"type":"${type}","message":${JSON.stringify(message)}},"stats":${NO_STATS}}`;
const warning = (message: string) =>
  `{"type":"error","timestamp":"${TS}","severity":"warning","message":${JSON.stringify(message)}}`;
const errorEvent = (message: string) =>
  `{"type":"error","timestamp":"${TS}","severity":"error","message":${JSON.stringify(message)}}`;
/** The text of an error event that is no warning. */
const MAX_TURNS = 'Maximum session turns exceeded';

/** A whole run: it reads, runs the tests, edits, searches, and answers. */
const RUN = [
  init(),
  USER,
  said('先看一下'),
  said(' note.txt。'),
  READ,
  READ_DONE,
  // The same call again: shown once.
  READ,
  SHELL,
  SHELL_DONE,
  EDIT,
  SEARCH,
  said('全部'),
  said('完成。'),
  SUCCESS,
];

/** Lines of a run that failed: it started, then the result says why. */
const failedRun = (message: string, type?: string) => [
  init(),
  USER,
  said('先看一下 note.txt。'),
  failed(message, type),
];

const QUOTA =
  '[API Error: You have exhausted your capacity on this model. Your quota will reset after 2h9m22s.]';
const RESOURCE_EXHAUSTED =
  '[API Error: Resource has been exhausted (e.g. check quota). (Status: RESOURCE_EXHAUSTED)]\nPlease wait and try again later. To increase your limits, request a quota increase through AI Studio, or switch to another /auth method';
const RETRY_IN =
  '[API Error: You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. Please retry in 19.5s.]';
const FETCH_FAILED = '[API Error: exception TypeError: fetch failed sending request]';
const REFUSED =
  '[API Error: request to https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse failed, reason: connect ECONNREFUSED 142.250.72.10:443]';
const OVERLOADED = '[API Error: The model is overloaded. Please try again later.]';
const TURNS =
  'Reached max session turns for this session. Increase the number of turns by specifying maxSessionTurns in settings.json.';

/** Feeds the lines to a parser; its events and result. */
function parse(lines: string[], exitCode: number | null = 0) {
  const events: AgentEvent[] = [];
  const parser = new GeminiStreamParser((e) => events.push(e));
  for (const line of lines) parser.feed(line);
  return { events, result: parser.toResult(exitCode) };
}

afterEach(() => setLang('zh'));

describe('GeminiStreamParser', () => {
  it('reads a whole run: session, model, messages, tool calls, tokens', () => {
    const { events, result } = parse(RUN);
    expect(events).toEqual([
      { type: 'session', sessionId: SESSION },
      { type: 'model', model: 'gemini-2.5-pro' },
      // The pieces of a reply, as one message once a tool call comes.
      { type: 'message', text: '先看一下 note.txt。' },
      { type: 'tool', name: 'read_file', summary: 'note.txt' },
      { type: 'tool', name: 'run_shell_command', summary: 'npm test' },
      { type: 'tool', name: 'replace', summary: '/work/src/a.ts' },
      { type: 'tool', name: 'google_web_search', summary: '{"query":"gemini cli stream-json"}' },
      { type: 'message', text: '全部完成。' },
    ]);
    expect(result).toEqual({
      status: 'completed',
      sessionId: SESSION,
      finalMessage: '全部完成。',
      // input leaves out the cached tokens; the thinking (total_tokens less input_tokens and
      // output_tokens) is output.
      usage: { inputTokens: 600, outputTokens: 350, cachedTokens: 1200 },
      permissionDenials: [],
      exitCode: 0,
    });
    // No cost, and no structured result: the Master reads the report from the final message.
    expect(result.costUsd).toBeUndefined();
    expect(result).not.toHaveProperty('structured');
  });

  it('takes the input tokens from input_tokens less the cached ones when input is missing', () => {
    const stats = `{"total_tokens":330,"input_tokens":300,"output_tokens":30,"cached":100}`;
    const { result } = parse([
      init(),
      `{"type":"result","timestamp":"${TS}","status":"success","stats":${stats}}`,
    ]);
    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 30, cachedTokens: 100 });
  });

  it('reports the model that did the work when the one asked for is an alias', () => {
    const { events } = parse([init('auto'), said('ok'), SUCCESS]);
    expect(events.filter((e) => e.type === 'model')).toEqual([
      { type: 'model', model: 'auto' },
      { type: 'model', model: 'gemini-2.5-pro' },
    ]);
  });

  it("ignores the user's message, bad lines and events it does not know", () => {
    const { events, result } = parse([
      '',
      'Opening authentication page in your browser. Do you want to continue? [Y/n]: ',
      '{"type":"init"',
      '[1,2]',
      init(),
      USER,
      `{"type":"thought","timestamp":"${TS}","content":"hmm"}`,
      said('ok'),
      SUCCESS,
    ]);
    expect(events.filter((e) => e.type === 'message')).toEqual([{ type: 'message', text: 'ok' }]);
    expect(result.status).toBe('completed');
    expect(result.finalMessage).toBe('ok');
  });

  it('fails a run that ended with no result, keeping the reply it got', () => {
    const { events, result } = parse([init(), USER, said('先看'), said('一下')], 1);
    expect(result).toEqual({
      status: 'failed',
      sessionId: SESSION,
      finalMessage: '先看一下',
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      permissionDenials: [],
      exitCode: 1,
    });
    expect(events).toContainEqual({ type: 'message', text: '先看一下' });
  });

  it('fails a run whose result is an error, with the error the CLI gave', () => {
    const { result } = parse(failedRun(TURNS, 'FatalTurnLimitedError'), 53);
    expect(result).toMatchObject({
      status: 'failed',
      sessionId: SESSION,
      finalMessage: '先看一下 note.txt。',
      error: TURNS,
      exitCode: 53,
    });
    expect(result).not.toHaveProperty('errorKind');
  });

  it('shows error events as stderr, and gives the last error when the result has no error', () => {
    const { events, result } = parse([init(), errorEvent(MAX_TURNS)], 1);
    expect(events).toContainEqual({ type: 'stderr', text: MAX_TURNS });
    expect(result.error).toBe(MAX_TURNS);
    // The result's error is the one that counts.
    const both = parse([init(), errorEvent(MAX_TURNS), failed(TURNS)], 1);
    expect(both.result.error).toBe(TURNS);
    // An error event that says no severity counts as an error.
    const bare = parse([init(), `{"type":"error","timestamp":"${TS}","message":"boom"}`], 1);
    expect(bare.result.error).toBe('boom');
  });

  it('shows warnings as stderr, but never takes one for why the run failed', () => {
    const loop = 'Loop detected, stopping execution';
    const alone = parse([init(), warning(loop)], 1);
    expect(alone.events).toContainEqual({ type: 'stderr', text: loop });
    expect(alone.result.status).toBe('failed');
    // No reason of its own: the adapter takes stderr's.
    expect(alone.result.error).toBeUndefined();
    expect(alone.result).not.toHaveProperty('errorKind');

    // A warning that talks of a rate limit or a network, before the error or after it: the error
    // is why, and of no kind.
    for (const lines of [
      [init(), warning('status 429 Too Many Requests, retrying'), errorEvent(MAX_TURNS)],
      [init(), errorEvent(MAX_TURNS), warning('fetch failed: ECONNREFUSED, retrying')],
    ]) {
      const { result } = parse(lines, 1);
      expect(result.error).toBe(MAX_TURNS);
      expect(result).not.toHaveProperty('errorKind');
    }
    // Nor does one stand for the result's error.
    const quota = parse([init(), warning('fetch failed, retrying'), failed(QUOTA)], 1).result;
    expect(quota).toMatchObject({ error: QUOTA, errorKind: 'rate_limited' });
  });

  it('reads an exhausted quota as a rate limit, with the time it comes back', () => {
    const before = Date.now();
    const { result } = parse(failedRun(QUOTA), 1);
    expect(result).toMatchObject({ status: 'failed', error: QUOTA, errorKind: 'rate_limited' });
    const wait = ((2 * 60 + 9) * 60 + 22) * 1000;
    const retryAt = Date.parse(result.retryAt ?? '');
    expect(retryAt).toBeGreaterThanOrEqual(before + wait);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + wait);
  });

  it('reads RESOURCE_EXHAUSTED and an exceeded quota as rate limits', () => {
    const exhausted = parse(failedRun(RESOURCE_EXHAUSTED), 1).result;
    expect(exhausted).toMatchObject({ status: 'failed', errorKind: 'rate_limited' });
    expect(exhausted).not.toHaveProperty('retryAt');

    const before = Date.now();
    const retry = parse(failedRun(RETRY_IN), 1).result;
    expect(retry).toMatchObject({ status: 'failed', errorKind: 'rate_limited' });
    const retryAt = Date.parse(retry.retryAt ?? '');
    expect(retryAt).toBeGreaterThanOrEqual(before + 19_000);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 20_000);
  });

  it('reads network errors and an overloaded model as an API it cannot reach', () => {
    for (const message of [FETCH_FAILED, REFUSED, OVERLOADED]) {
      const { result } = parse(failedRun(message), 1);
      expect(result, message).toMatchObject({
        status: 'failed',
        error: message,
        errorKind: 'unreachable',
      });
      expect(result).not.toHaveProperty('retryAt');
    }
  });

  it("does not take the agent's own talk, or warnings of a run that succeeded, for a failure", () => {
    const talk = parse([
      init(),
      said('Hit a rate limit (HTTP 429, RESOURCE_EXHAUSTED), and fetch failed: ECONNREFUSED.'),
      SUCCESS,
    ]).result;
    expect(talk.status).toBe('completed');
    expect(talk.error).toBeUndefined();
    expect(talk).not.toHaveProperty('errorKind');

    const warned = parse([
      init(),
      warning('status 429 Too Many Requests, retrying'),
      SUCCESS,
    ]).result;
    expect(warned.status).toBe('completed');
    expect(warned.error).toBeUndefined();
    expect(warned).not.toHaveProperty('errorKind');

    const failedTalk = parse([
      init(),
      said('Hit a rate limit (HTTP 429), and fetch failed.'),
      failed(TURNS),
    ]).result;
    expect(failedTalk.error).toBe(TURNS);
    expect(failedTalk).not.toHaveProperty('errorKind');
  });
});

// A stand-in `gemini` that records how it was called, prints the lines of FAKE_GEMINI_OUT and
// FAKE_GEMINI_STDERR, then exits with FAKE_GEMINI_EXIT, or never with FAKE_GEMINI_HANG.
const FAKE_GEMINI = `#!/usr/bin/env node
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync('.fake-gemini-call.json', JSON.stringify({ args: process.argv.slice(2), stdin: input, env: process.env }));
  if (process.env.FAKE_GEMINI_OUT) process.stdout.write(fs.readFileSync(process.env.FAKE_GEMINI_OUT, 'utf8'));
  if (process.env.FAKE_GEMINI_STDERR) process.stderr.write(process.env.FAKE_GEMINI_STDERR);
  if (process.env.FAKE_GEMINI_HANG) {
    setInterval(() => {}, 1000);
    return;
  }
  process.exitCode = Number(process.env.FAKE_GEMINI_EXIT || 0);
});
`;

/** What every run passes before the settings that differ. */
const COMMON = ['--output-format', 'stream-json', '--model', 'gemini-2.5-pro', '--approval-mode'];
const ISOLATION = [
  '--skip-trust',
  '--extensions',
  'none',
  '--allowed-mcp-server-names',
  'ares1-none',
];

interface Fake {
  lines?: string[];
  stderr?: string;
  exit?: number;
  hang?: boolean;
}

function setup() {
  const dir = tmpDir('ares1-gemini-');
  const bin = join(dir, 'gemini');
  writeFile(bin, FAKE_GEMINI);
  chmodSync(bin, 0o755);
  const workdir = join(dir, 'work');
  writeFile(join(workdir, '.keep'), '');
  const events: AgentEvent[] = [];
  let runs = 0;
  /** The CLI's environment for the fake to print `fake` by. */
  const fakeEnv = (fake: Fake): Record<string, string | undefined> => {
    const out = join(dir, `out-${++runs}.jsonl`);
    writeFile(out, (fake.lines ?? []).map((l) => `${l}\n`).join(''));
    return {
      ...process.env,
      FAKE_GEMINI_OUT: out,
      FAKE_GEMINI_STDERR: fake.stderr,
      FAKE_GEMINI_EXIT: String(fake.exit ?? 0),
      FAKE_GEMINI_HANG: fake.hang ? '1' : undefined,
    };
  };
  const input = (fake: Fake, extra: Partial<StartInput> = {}): StartInput => ({
    workdir,
    prompt: 'do it',
    model: 'gemini-2.5-pro',
    permission: 'full',
    timeoutMs: 10_000,
    extraArgs: [],
    env: fakeEnv(fake),
    logPath: join(dir, 'logs', 'a.jsonl'),
    onEvent: (e) => events.push(e),
    ...extra,
  });
  const call = () =>
    JSON.parse(readFileSync(join(workdir, '.fake-gemini-call.json'), 'utf8')) as {
      args: string[];
      stdin: string;
      env: Record<string, string>;
    };
  return { adapter: new GeminiAdapter(bin), input, fakeEnv, events, call, dir };
}

describe('GeminiAdapter', () => {
  it("starts the description's executable, and cannot run read-only", () => {
    const adapter = new GeminiAdapter();
    expect(adapter.cli).toBe('gemini');
    expect(adapter.bin).toBe('gemini');
    expect(adapter.supportsReadOnly).toBe(false);
  });

  it('runs "full" in yolo mode, prompt on stdin, and parses the run', async () => {
    const { adapter, input, events, call, dir } = setup();
    const result = await adapter.start(
      input({ lines: RUN }, { prompt: '读一下 note.txt，然后跑测试', effort: 'high' }),
    ).result;

    const { args, stdin } = call();
    expect(stdin).toBe('读一下 note.txt，然后跑测试');
    expect(args).toEqual([...COMMON, 'yolo', ...ISOLATION]);
    expect(result).toEqual({
      status: 'completed',
      sessionId: SESSION,
      finalMessage: '全部完成。',
      usage: { inputTokens: 600, outputTokens: 350, cachedTokens: 1200 },
      permissionDenials: [],
      exitCode: 0,
    });
    expect(events).toContainEqual({ type: 'session', sessionId: SESSION });
    expect(events).toContainEqual({ type: 'tool', name: 'run_shell_command', summary: 'npm test' });
    // Raw output is kept on disk; the result does not wait for the file to be flushed.
    await vi.waitFor(() =>
      expect(
        readFileSync(join(dir, 'logs', 'a.jsonl'), 'utf8')
          .trim()
          .split('\n'),
      ).toHaveLength(RUN.length),
    );
  });

  it('runs "safe" in auto_edit mode, and passes no effort, ever', async () => {
    const { adapter, input, call } = setup();
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      await adapter.start(input({ lines: RUN }, { permission: 'safe', effort })).result;
      const { args } = call();
      expect(args).toEqual([...COMMON, 'auto_edit', ...ISOLATION]);
      expect(args.join(' ')).not.toMatch(/effort|thinking/i);
    }
  });

  it("resumes a session by id, then appends the agent's args", async () => {
    const { adapter, input, call } = setup();
    const result = await adapter.start(
      input(
        { lines: [init('gemini-2.5-pro', 'sess-9'), said('ok'), SUCCESS] },
        { resumeSessionId: 'sess-9', extraArgs: ['--include-directories', '/opt/cache'] },
      ),
    ).result;
    expect(call().args).toEqual([
      ...COMMON,
      'yolo',
      ...ISOLATION,
      '--resume',
      'sess-9',
      '--include-directories',
      '/opt/cache',
    ]);
    expect(result.sessionId).toBe('sess-9');
  });

  it('adds each directory outside the workdir to the workspace with its own --include-directories', async () => {
    const { adapter, input, call } = setup();
    const addDirs = ['/data/related/r1/api-0123456789ab', '/data/related/r1/lib-ba9876543210'];
    await adapter.start(
      input({ lines: RUN }, { addDirs, resumeSessionId: 'sess-9', extraArgs: ['--debug'] }),
    ).result;
    expect(call().args).toEqual([
      ...COMMON,
      'yolo',
      ...ISOLATION,
      '--include-directories',
      addDirs[0],
      '--include-directories',
      addDirs[1],
      '--resume',
      'sess-9',
      '--debug',
    ]);
    // None: the command line as before.
    for (const none of [undefined, []]) {
      expect(
        adapter.buildArgs(input({ lines: RUN }, { addDirs: none, permission: 'safe' })),
      ).toEqual([...COMMON, 'auto_edit', ...ISOLATION]);
    }
  });

  it('keeps the resumed session when the CLI reports none', async () => {
    const { adapter, input } = setup();
    const result = await adapter.start(
      input(
        { stderr: 'Error resuming session: Invalid session identifier\n', exit: 42 },
        {
          resumeSessionId: 'sess-9',
        },
      ),
    ).result;
    expect(result).toMatchObject({
      status: 'failed',
      sessionId: 'sess-9',
      error: 'Error resuming session: Invalid session identifier',
      exitCode: 42,
    });
    expect(result).not.toHaveProperty('errorKind');
  });

  it('never resumes a read-only run, which it runs as "safe"', async () => {
    const { adapter, input, call } = setup();
    const result = await adapter.start(
      input({ lines: RUN }, { readOnly: true, permission: 'safe', resumeSessionId: 'sess-old' }),
    ).result;
    expect(call().args).toEqual([...COMMON, 'auto_edit', ...ISOLATION]);
    // A new session, not the one asked to resume.
    expect(result.sessionId).toBe(SESSION);
  });

  it('starts the CLI with the environment it is given: the agent one has no GitHub access', async () => {
    const { adapter, input, fakeEnv, call, dir } = setup();
    const base = {
      ...fakeEnv({ lines: RUN }),
      GH_TOKEN: 'gho_master',
      GITHUB_TOKEN: 'ghp_master',
      GEMINI_API_KEY: 'AIza-keep',
    };
    const result = await adapter.start(input({}, { env: agentEnv(base, join(dir, 'gh-config')) }))
      .result;
    expect(result.status).toBe('completed');
    const { env, args } = call();
    expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    // The CLI's own login is passed on.
    expect(env.GEMINI_API_KEY).toBe('AIza-keep');
    expect(args.join(' ')).not.toMatch(/gh[op]_|token|AIza/i);
  });

  it('reports a failed run with its kind: rate-limited, unreachable or neither', async () => {
    const { adapter, input } = setup();
    const quota = await adapter.start(input({ lines: failedRun(QUOTA), exit: 1 })).result;
    expect(quota).toMatchObject({
      status: 'failed',
      sessionId: SESSION,
      error: QUOTA,
      errorKind: 'rate_limited',
      exitCode: 1,
    });
    expect(quota.retryAt).toBeDefined();

    const offline = await adapter.start(input({ lines: failedRun(FETCH_FAILED), exit: 1 })).result;
    expect(offline).toMatchObject({ status: 'failed', errorKind: 'unreachable', exitCode: 1 });

    const turns = await adapter.start(input({ lines: failedRun(TURNS), exit: 53 })).result;
    expect(turns).toMatchObject({ status: 'failed', error: TURNS, exitCode: 53 });
    expect(turns).not.toHaveProperty('errorKind');
  });

  it('reads the kind of a failure the CLI wrote only on stderr', async () => {
    const { adapter, input } = setup();
    const limited = await adapter.start(
      input({
        stderr:
          'Error when talking to Gemini API GaxiosError: Request failed with status code 429\n',
        exit: 1,
      }),
    ).result;
    expect(limited).toMatchObject({
      status: 'failed',
      error: 'Error when talking to Gemini API GaxiosError: Request failed with status code 429',
      errorKind: 'rate_limited',
    });

    const offline = await adapter.start(
      input({
        stderr:
          'request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com\n',
        exit: 1,
      }),
    ).result;
    expect(offline).toMatchObject({ status: 'failed', errorKind: 'unreachable' });

    // An expired Google login, as the CLI printed it: the prompt answered its question.
    const login = await adapter.start(
      input({
        lines: [
          '',
          'Opening authentication page in your browser. Do you want to continue? [Y/n]: ',
        ],
        stderr:
          'Error authenticating: FatalCancellationError: Authentication cancelled by user.\nNo input provided via stdin. Input can be provided by piping data into gemini or using the --prompt option.\n',
        exit: 42,
      }),
    ).result;
    expect(login.status).toBe('failed');
    expect(login.error).toContain('Authentication cancelled by user.');
    expect(login.exitCode).toBe(42);
    expect(login).not.toHaveProperty('errorKind');

    // A warning on the way is not why: stderr says it.
    const warned = await adapter.start(
      input({
        lines: [init(), warning('[API Error: exception TypeError: fetch failed], retrying')],
        stderr: 'Error authenticating: FatalCancellationError: Authentication cancelled by user.\n',
        exit: 42,
      }),
    ).result;
    expect(warned).toMatchObject({
      status: 'failed',
      error: 'Error authenticating: FatalCancellationError: Authentication cancelled by user.',
    });
    expect(warned).not.toHaveProperty('errorKind');

    const silent = await adapter.start(input({ exit: 1 })).result;
    expect(silent.error).toBe('进程退出码 1，没有输出结果');
    setLang('en');
    const silentEn = await adapter.start(input({ exit: 1 })).result;
    expect(silentEn.error).toBe('The process exited with code 1 and no result');
  });

  it('can be stopped, and times out', async () => {
    const { adapter, input, events } = setup();
    const exec = adapter.start(input({ lines: [init(), warning('still going')], hang: true }));
    // Stopped once the session started: what it reported on the way is kept. Starting the fake
    // CLI's node can take over waitFor's default second when the whole suite runs at once.
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'session', sessionId: SESSION }), {
      timeout: 10_000,
    });
    await exec.stop();
    const stopped = await exec.result;
    expect(stopped.status).toBe('stopped');
    expect(stopped.sessionId).toBe(SESSION);
    // The warning on the way is not why it ended.
    expect(stopped).not.toHaveProperty('error');

    // A quota on the way is not why it ended either.
    const slow = await adapter.start(
      input({ lines: [init(), failed(QUOTA)], hang: true }, { timeoutMs: 300 }),
    ).result;
    expect(slow.status).toBe('timeout');
    expect(slow.error).toBe('执行超时');
    expect(slow).not.toHaveProperty('errorKind');
    expect(slow).not.toHaveProperty('retryAt');
  });

  it('fails cleanly when the CLI is not installed', async () => {
    const { input } = setup();
    const result = await new GeminiAdapter('/nonexistent/gemini').start(input({})).result;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/^无法启动 \/nonexistent\/gemini/);
    expect(result).not.toHaveProperty('errorKind');
    expect(result.notInstalled).toBe(true);

    setLang('en');
    const en = await new GeminiAdapter('/nonexistent/gemini').start(input({})).result;
    expect(en.error).toMatch(/^Cannot start \/nonexistent\/gemini/);
    expect(en.notInstalled).toBe(true);
  });
});
