import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OpenCodeAdapter,
  OpenCodeJsonParser,
  openCodeConfig,
  sessionGetArgs,
} from '../src/adapters/opencode.js';
import { AGENT_GH_TOKEN, agentEnv } from '../src/adapters/process.js';
import type { AgentEvent, StartInput } from '../src/adapters/types.js';
import { setLang } from '../src/i18n.js';
import { tmpDir, writeFile } from './helpers.js';

// `opencode run --format json` lines as OpenCode 2.1.2 printed them in runs on the machine this
// adapter was checked on: WRITE, WRITE_DONE, GLOB, REFUSED and NO_ROUTE verbatim, the others
// built in the same shapes. As there, the last step's step_finish is missing.
const SESSION = 'ses_dac99198effePiCWIS6xx46mvL';
const STEP1 = 'msg_25366e70e001Uft9kHvU6QhAsH';
const STEP2 = 'msg_25366f850001vMhwVufDWdNmtE';
const STEP3 = 'msg_25366ff18001gbFplc2PVULgq9';
const TS = 1796695583746;

const stepStart = (messageID: string, session = SESSION) =>
  JSON.stringify({
    type: 'step_start',
    timestamp: TS,
    sessionID: session,
    part: {
      id: `prt_start_${messageID}`,
      sessionID: session,
      messageID,
      type: 'step-start',
      snapshot: '886b421f7fa2b2b3fa0f27cc28dd7992bdbae22b',
    },
  });
let parts = 0;
const said = (messageID: string, text: string, session = SESSION) =>
  JSON.stringify({
    type: 'text',
    timestamp: TS,
    sessionID: session,
    part: {
      id: `prt_text_${++parts}`,
      sessionID: session,
      messageID,
      type: 'text',
      text,
      time: { start: TS, end: TS },
    },
  });
const tool = (messageID: string, id: string, name: string, input: object, output = '') =>
  JSON.stringify({
    type: 'tool_use',
    timestamp: TS,
    sessionID: SESSION,
    part: {
      partID: `prt_tool_${id}`,
      sessionID: SESSION,
      messageID,
      type: 'tool',
      id,
      tool: name,
      state: { status: 'completed', input, output, title: name, time: { start: TS, end: TS } },
    },
  });
const stepFinish = (messageID: string, tokens: object, cost: number) =>
  JSON.stringify({
    type: 'step_finish',
    timestamp: TS,
    sessionID: SESSION,
    part: {
      id: `prt_finish_${messageID}`,
      sessionID: SESSION,
      messageID,
      type: 'step-finish',
      reason: 'tool-calls',
      snapshot: '3db6551fe2b2144466da859a6a018c98d48a6cf3',
      cost,
      tokens,
    },
  });
const errorLine = (error: object, timestamp = TS, session = SESSION) =>
  JSON.stringify({ type: 'error', timestamp, sessionID: session, error });

const WRITE = `{"type":"tool_use","timestamp":1796695586840,"sessionID":"ses_dac99198effePiCWIS6xx46mvL","part":{"partID":"prt_25366f63b001BGiMMKFx2qjRzP","sessionID":"ses_dac99198effePiCWIS6xx46mvL","messageID":"msg_25366e70e001Uft9kHvU6QhAsH","type":"tool","id":"call_5c5ceec262474fccb2b8ee38","tool":"write","state":{"status":"completed","input":{"path":"/private/tmp/oc-exp/repo/edit-made.txt","content":"hi\\n"},"output":"Created file successfully: edit-made.txt","title":"write","metadata":{"metadata":{"truncated":false},"content":[{"type":"text","text":"Created file successfully: edit-made.txt"}],"providerCall":{"executed":false},"providerResult":{"executed":false},"rawInput":"{\\"path\\":\\"/private/tmp/oc-exp/repo/edit-made.txt\\",\\"content\\":\\"hi\\\\n\\"}"},"time":{"start":1796695586363,"end":1796695586840}}}}`;
const WRITE_DONE = `{"type":"step_finish","timestamp":1796695586891,"sessionID":"ses_dac99198effePiCWIS6xx46mvL","part":{"id":"prt_25366f84b001Y2M09ClH0wilYf","sessionID":"ses_dac99198effePiCWIS6xx46mvL","messageID":"msg_25366e70e001Uft9kHvU6QhAsH","type":"step-finish","reason":"tool-calls","snapshot":"3db6551fe2b2144466da859a6a018c98d48a6cf3","cost":0,"tokens":{"input":1881,"output":66,"reasoning":204,"cache":{"read":0,"write":0}}}}`;
const GLOB = `{"type":"tool_use","timestamp":1796695588608,"sessionID":"ses_dac99198effePiCWIS6xx46mvL","part":{"partID":"prt_25366fdbe001z25cxJa7R5cQPK","sessionID":"ses_dac99198effePiCWIS6xx46mvL","messageID":"msg_25366f850001vMhwVufDWdNmtE","type":"tool","id":"call_40511352d2654c33b1390b95","tool":"glob","state":{"status":"completed","input":{"pattern":"*-made.txt"},"output":"/private/tmp/oc-exp/repo/edit-made.txt","title":"glob","metadata":{"metadata":{"count":1,"truncated":false},"content":[{"type":"text","text":"/private/tmp/oc-exp/repo/edit-made.txt"}],"providerCall":{"executed":false},"providerResult":{"executed":false},"rawInput":"{\\"pattern\\":\\"*-made.txt\\"}"},"time":{"start":1796695588286,"end":1796695588608}}}}`;
const SHELL = tool(STEP2, 'call_2194debf71fa41dd89be46a6', 'shell', { command: 'npm test' }, 'ok');
const STEP2_DONE = stepFinish(
  STEP2,
  { input: 377, output: 40, reasoning: 29, cache: { read: 1792, write: 0 } },
  0.0021,
);
/** After 10 tries, with no connection to the provider's API (a proxy that refused it). */
const REFUSED = `{"type":"error","timestamp":1796695783296,"sessionID":"ses_dac9753d7ffeD5cd5mCetFtUxT","error":{"type":"provider.transport","message":"ConnectionRefused: Unable to connect. Is the computer able to access the url?"}}`;
const NO_ROUTE = `{"type":"error","timestamp":1796695659102,"sessionID":"ses_dac97ee25ffeoV0khmumLgSulb","error":{"type":"provider.no-route","message":"Model unavailable: opencode/no-such-model"}}`;

/** A whole run: it says something, writes, searches, runs the tests and answers. */
const RUN = [
  stepStart(STEP1),
  said(STEP1, '先写文件。'),
  WRITE,
  WRITE_DONE,
  stepStart(STEP2),
  GLOB,
  SHELL,
  // The same call again: shown once.
  SHELL,
  STEP2_DONE,
  stepStart(STEP3),
  said(STEP3, '全部'),
  said(STEP3, '完成。'),
];

/** `opencode api session.get` of the run's session, as 2.1.2 prints it. */
const sessionInfo = (
  opts: { id?: string; variant?: string; cost?: number; tokens?: object } = {},
): string =>
  JSON.stringify({
    data: {
      id: opts.id ?? SESSION,
      projectID: 'global',
      model: { id: 'claude-sonnet-4-5', providerID: 'anthropic', variant: opts.variant ?? 'high' },
      cost: opts.cost ?? 0.0123,
      tokens: opts.tokens ?? {
        input: 2500,
        output: 400,
        reasoning: 30,
        cache: { read: 1792, write: 100 },
      },
      outcome: 'succeeded',
      time: { created: TS, updated: TS, idle: TS },
      location: { directory: '/work' },
    },
  });

const NOW = TS + 10_000;

/** Feeds the lines (and the session, if given) to a parser; its events and result. */
function parse(lines: string[], exitCode: number | null = 0, session?: string) {
  const events: AgentEvent[] = [];
  const parser = new OpenCodeJsonParser(
    (e) => events.push(e),
    () => NOW,
  );
  for (const line of lines) parser.feed(line);
  if (session !== undefined) parser.readSession(session);
  return { events, result: parser.toResult(exitCode) };
}

afterEach(() => setLang('zh'));

describe('OpenCodeJsonParser', () => {
  it('reads a whole run: session, messages, tool calls, and the tokens and cost of its steps', () => {
    const { events, result } = parse(RUN);
    expect(events).toEqual([
      { type: 'session', sessionId: SESSION },
      { type: 'message', text: '先写文件。' },
      { type: 'tool', name: 'write', summary: '/private/tmp/oc-exp/repo/edit-made.txt' },
      { type: 'tool', name: 'glob', summary: '*-made.txt' },
      { type: 'tool', name: 'shell', summary: 'npm test' },
      { type: 'message', text: '全部' },
      { type: 'message', text: '完成。' },
    ]);
    expect(result).toEqual({
      status: 'completed',
      sessionId: SESSION,
      // The parts of the last reply, since the last tool call.
      finalMessage: '全部\n\n完成。',
      // The two steps that came: input leaves out the cached tokens; reasoning is output.
      usage: { inputTokens: 1881 + 377, outputTokens: 66 + 204 + 40 + 29, cachedTokens: 1792 },
      costUsd: 0.0021,
      permissionDenials: [],
      exitCode: 0,
    });
    // No structured result: the Master reads the report from the final message.
    expect(result).not.toHaveProperty('structured');
  });

  it("takes the model, the tokens and the cost from the session's totals", () => {
    const { events, result } = parse(RUN, 0, sessionInfo());
    expect(events.filter((e) => e.type === 'model')).toEqual([
      { type: 'model', model: 'anthropic/claude-sonnet-4-5#high' },
    ]);
    // The cache writes are input; the last step, which the stream left out, is counted.
    expect(result.usage).toEqual({ inputTokens: 2600, outputTokens: 430, cachedTokens: 1792 });
    expect(result.costUsd).toBe(0.0123);
    expect(result.status).toBe('completed');

    // The default variant is no part of the name; the session as printed without "data" too.
    const plain = parse(
      RUN,
      0,
      JSON.stringify(JSON.parse(sessionInfo({ variant: 'default' })).data),
    );
    expect(plain.events.filter((e) => e.type === 'model')).toEqual([
      { type: 'model', model: 'anthropic/claude-sonnet-4-5' },
    ]);
  });

  it('reads no other session, and nothing from a session line it cannot read', () => {
    for (const line of [sessionInfo({ id: 'ses_other' }), '', 'not json', '{"data":null}']) {
      const { events, result } = parse(RUN, 0, line);
      expect(
        events.some((e) => e.type === 'model'),
        line,
      ).toBe(false);
      expect(result.costUsd, line).toBe(0.0021);
    }
    // No session in the stream: none to read.
    const { events, result } = parse([], 0, sessionInfo());
    expect(events).toEqual([]);
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
    expect(result).not.toHaveProperty('costUsd');
  });

  it('reports no cost when no step said one', () => {
    const { result } = parse([stepStart(STEP1), said(STEP1, 'ok')]);
    expect(result).not.toHaveProperty('costUsd');
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  });

  it('ignores bad lines, the steps begun again on a retry, and events it does not know', () => {
    const { events, result } = parse([
      '',
      'Performing one time database migration, may take a few minutes...',
      '{"type":"text"',
      '[1,2]',
      stepStart(STEP1),
      stepStart(STEP1),
      `{"type":"reasoning","timestamp":${TS},"sessionID":"${SESSION}","part":{"type":"reasoning","text":"hmm"}}`,
      said(STEP1, '   '),
      said(STEP1, 'ok'),
    ]);
    expect(events).toEqual([
      { type: 'session', sessionId: SESSION },
      { type: 'message', text: 'ok' },
    ]);
    expect(result.finalMessage).toBe('ok');
  });

  it("keeps the last reply when the run ends on a tool call, and joins a step's parts only", () => {
    const { result } = parse([said(STEP1, '先看'), WRITE]);
    expect(result.finalMessage).toBe('先看');
    const steps = parse([said(STEP1, '第一步'), said(STEP2, '第二步')]);
    expect(steps.result.finalMessage).toBe('第二步');
  });

  it('fails a run that exited with an error, with the error OpenCode gave', () => {
    const { events, result } = parse([NO_ROUTE], 1);
    expect(events).toEqual([
      { type: 'session', sessionId: 'ses_dac97ee25ffeoV0khmumLgSulb' },
      { type: 'stderr', text: 'Model unavailable: opencode/no-such-model' },
    ]);
    expect(result).toMatchObject({
      status: 'failed',
      sessionId: 'ses_dac97ee25ffeoV0khmumLgSulb',
      error: 'Model unavailable: opencode/no-such-model',
      exitCode: 1,
    });
    expect(result).not.toHaveProperty('errorKind');

    // Its own server out of reach: no session, and no API of the agent's to wait for.
    const local = parse(
      [
        errorLine(
          {
            type: 'unknown',
            message: 'Transport: Unable to connect. Is the computer able to access the url?',
          },
          TS,
          '',
        ),
      ],
      1,
    ).result;
    expect(local).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(local.sessionId).toBeUndefined();
    expect(local).not.toHaveProperty('errorKind');

    // Exited with no error event: the adapter takes the reason from stderr.
    const silent = parse(RUN, 1).result;
    expect(silent.status).toBe('failed');
    expect(silent).not.toHaveProperty('error');
  });

  it('reads a rate limit and an exhausted quota by their type, with the time they come back', () => {
    const limited = parse(
      [
        stepStart(STEP1),
        errorLine(
          {
            type: 'provider.rate-limit',
            message: 'Rate limit exceeded',
            status: 429,
            retryAfterMs: 90_000,
          },
          NOW - 1000,
        ),
      ],
      1,
    ).result;
    expect(limited).toMatchObject({
      status: 'failed',
      error: 'Rate limit exceeded',
      errorKind: 'rate_limited',
      retryAt: new Date(NOW - 1000 + 90_000).toISOString(),
    });

    const quota = parse(
      [
        errorLine({
          type: 'provider.quota',
          message: 'You exceeded your current quota, please check your plan and billing details.',
          status: 429,
        }),
      ],
      1,
    ).result;
    expect(quota).toMatchObject({ errorKind: 'rate_limited' });
    expect(quota).not.toHaveProperty('retryAt');

    // OpenCode Zen's free models.
    const free = parse(
      [
        errorLine(
          {
            type: 'provider.free-limit',
            message:
              'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
            retryAfterMs: 3_600_000,
          },
          NOW,
        ),
      ],
      1,
    ).result;
    expect(free).toMatchObject({
      errorKind: 'rate_limited',
      retryAt: new Date(NOW + 3_600_000).toISOString(),
    });

    // A wait already over says nothing of when; the text may.
    const over = parse(
      [
        errorLine(
          { type: 'provider.rate-limit', message: 'Too many requests', retryAfterMs: 1000 },
          NOW - 60_000,
        ),
      ],
      1,
    ).result;
    expect(over).toMatchObject({ errorKind: 'rate_limited' });
    expect(over).not.toHaveProperty('retryAt');
    const told = parse(
      [errorLine({ type: 'provider.quota', message: 'Usage limit hit. Try again in 2 hours.' })],
      1,
    ).result;
    expect(told.errorKind).toBe('rate_limited');
    expect(Date.parse(told.retryAt ?? '') - Date.now()).toBeGreaterThan(7_100_000);
  });

  it('reads a lost connection and a timeout of the API as an API it cannot reach', () => {
    const refused = parse([stepStart(STEP1), REFUSED], 1).result;
    expect(refused).toMatchObject({
      status: 'failed',
      sessionId: 'ses_dac9753d7ffeD5cd5mCetFtUxT',
      error: 'ConnectionRefused: Unable to connect. Is the computer able to access the url?',
      errorKind: 'unreachable',
    });
    const timeout = parse(
      [errorLine({ type: 'provider.timeout', message: 'Provider request timed out' })],
      1,
    ).result;
    expect(timeout.errorKind).toBe('unreachable');
  });

  it('reads the kind of an error of no such type by its text, and never a login error', () => {
    const offline = parse([errorLine({ type: 'unknown', message: 'TypeError: fetch failed' })], 1);
    expect(offline.result.errorKind).toBe('unreachable');
    const overloaded = parse(
      [errorLine({ type: 'provider.internal', message: 'HTTP 529: overloaded_error' })],
      1,
    );
    expect(overloaded.result.errorKind).toBe('unreachable');
    const limited = parse(
      [errorLine({ type: 'unknown', message: 'HTTP 429 Too Many Requests' })],
      1,
    );
    expect(limited.result.errorKind).toBe('rate_limited');
    const login = parse(
      [
        errorLine({
          type: 'provider.auth',
          message: 'Invalid API key (rate limit and ECONNRESET aside)',
          status: 401,
        }),
      ],
      1,
    );
    expect(login.result).toMatchObject({ status: 'failed' });
    expect(login.result).not.toHaveProperty('errorKind');
  });

  it("does not take the agent's own talk for a failure", () => {
    const { result } = parse([
      stepStart(STEP1),
      said(STEP1, 'Hit a rate limit (HTTP 429), and fetch failed: ECONNREFUSED.'),
    ]);
    expect(result.status).toBe('completed');
    expect(result).not.toHaveProperty('error');
    expect(result).not.toHaveProperty('errorKind');
  });
});

describe('the config OpenCode runs with', () => {
  const workdir = (...files: string[]) => {
    const dir = tmpDir('ares1-opencode-work-');
    for (const file of files) writeFile(join(dir, file), '# rules\n');
    return dir;
  };
  const COMMON = { autoupdate: false, share: 'disabled', snapshot: false };

  it('"full": every tool allowed', () => {
    const dir = workdir();
    expect(openCodeConfig({ workdir: dir, permission: 'full' })).toEqual({
      ...COMMON,
      permission: { '*': 'allow' },
    });
  });

  it('"safe": reading, searching and editing only, no formatter or language server', () => {
    const dir = workdir();
    expect(openCodeConfig({ workdir: dir, permission: 'safe' })).toEqual({
      ...COMMON,
      formatter: false,
      lsp: false,
      permission: {
        '*': 'deny',
        read: 'allow',
        glob: 'allow',
        grep: 'allow',
        edit: 'allow',
        write: 'allow',
        patch: 'allow',
      },
    });
  });

  it('read-only: reading and searching only, whatever the permission', () => {
    const dir = workdir();
    const readOnly = {
      ...COMMON,
      formatter: false,
      lsp: false,
      permission: { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow' },
    };
    expect(openCodeConfig({ workdir: dir, permission: 'safe', readOnly: true })).toEqual(readOnly);
    expect(openCodeConfig({ workdir: dir, permission: 'full', readOnly: true })).toEqual(readOnly);
  });

  it("names the repo's AGENTS.md as instructions, else its CLAUDE.md", () => {
    const both = workdir('AGENTS.md', 'CLAUDE.md');
    expect(openCodeConfig({ workdir: both, permission: 'full' }).instructions).toEqual([
      join(both, 'AGENTS.md'),
    ]);
    const claude = workdir('CLAUDE.md');
    expect(openCodeConfig({ workdir: claude, permission: 'safe' }).instructions).toEqual([
      join(claude, 'CLAUDE.md'),
    ]);
    expect(openCodeConfig({ workdir: workdir(), permission: 'full' })).not.toHaveProperty(
      'instructions',
    );
  });

  it('allows the directories outside the workdir it is given, by their path and real path', () => {
    const dir = workdir();
    const target = tmpDir('ares1-opencode-snapshot-');
    const link = join(tmpDir('ares1-opencode-links-'), 'api-0123456789ab');
    symlinkSync(target, link);
    const missing = join(tmpDir('ares1-opencode-gone-'), 'lib-ba9876543210');
    const addDirs = [link, missing];
    const external = {
      [join(link, '*')]: 'allow',
      [join(realpathSync(target), '*')]: 'allow',
      [join(missing, '*')]: 'allow',
    };
    const modes = [
      { permission: 'full' },
      { permission: 'safe' },
      { permission: 'safe', readOnly: true },
    ] as const;
    for (const mode of modes) {
      const before = openCodeConfig({ workdir: dir, ...mode });
      const config = openCodeConfig({ workdir: dir, ...mode, addDirs });
      // After the other rules, `*` included: the last rule that matches wins.
      expect(config).toEqual({
        ...before,
        permission: { ...before.permission, external_directory: external },
      });
      expect(Object.keys(config.permission).at(-1)).toBe('external_directory');
      // None: the config as before.
      expect(openCodeConfig({ workdir: dir, ...mode, addDirs: [] })).toEqual(before);
    }
    // A directory with no other real path is named once.
    const plain = realpathSync(tmpDir('ares1-opencode-plain-'));
    expect(
      openCodeConfig({ workdir: dir, permission: 'safe', addDirs: [plain] }).permission
        .external_directory,
    ).toEqual({ [join(plain, '*')]: 'allow' });
  });
});

// A stand-in `opencode` that records how it was called (outside the workdir), with what its
// config directory held then, writes the database it is told to use, prints the lines of
// FAKE_OPENCODE_RUN_OUT (for `run`) or FAKE_OPENCODE_API_OUT (for `api`) and their _STDERR, then
// exits with their _EXIT, or never with their _HANG.
const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const env = process.env;
  const args = process.argv.slice(2);
  const kind = args[0] === 'api' ? 'API' : 'RUN';
  const configDir = env.OPENCODE_CONFIG_DIR;
  fs.appendFileSync(env.FAKE_OPENCODE_CALLS, JSON.stringify({
    args, stdin: input, cwd: process.cwd(), env,
    configDir: configDir && fs.existsSync(configDir) ? fs.readdirSync(configDir) : null,
  }) + '\\n');
  if (kind === 'RUN' && env.OPENCODE_DB) fs.writeFileSync(env.OPENCODE_DB, 'sessions');
  const out = env['FAKE_OPENCODE_' + kind + '_OUT'];
  if (out) process.stdout.write(fs.readFileSync(out, 'utf8'));
  const stderr = env['FAKE_OPENCODE_' + kind + '_STDERR'];
  if (stderr) process.stderr.write(stderr);
  if (env['FAKE_OPENCODE_' + kind + '_HANG']) {
    setInterval(() => {}, 1000);
    return;
  }
  process.exitCode = Number(env['FAKE_OPENCODE_' + kind + '_EXIT'] || 0);
});
`;

interface Fake {
  lines?: string[];
  stderr?: string;
  exit?: number;
  hang?: boolean;
  /** What `opencode api session.get` prints; its exit code. */
  session?: string;
  sessionExit?: number;
  /** `opencode api session.get` never ends. */
  sessionHang?: boolean;
}

interface Call {
  args: string[];
  stdin: string;
  cwd: string;
  env: Record<string, string | undefined>;
  configDir: string[] | null;
}

function setup() {
  const dir = tmpDir('ares1-opencode-');
  const bin = join(dir, 'opencode');
  writeFile(bin, FAKE_OPENCODE);
  chmodSync(bin, 0o755);
  const workdir = join(dir, 'work');
  writeFile(join(workdir, 'AGENTS.md'), '# rules\n');
  writeFile(join(workdir, 'README.md'), '# demo\n');
  /** The Run's TMPDIR, where each execution makes its directory. */
  const tmp = join(dir, 'tmp');
  writeFile(join(tmp, '.keep'), '');
  const callsFile = join(dir, 'calls.jsonl');
  const events: AgentEvent[] = [];
  let runs = 0;
  const out = (lines: string[]) => {
    const file = join(dir, `out-${++runs}.jsonl`);
    writeFile(file, lines.map((l) => `${l}\n`).join(''));
    return file;
  };
  /** The CLI's environment for the fake to act by. */
  const fakeEnv = (fake: Fake): Record<string, string | undefined> => ({
    ...process.env,
    TMPDIR: tmp,
    FAKE_OPENCODE_CALLS: callsFile,
    FAKE_OPENCODE_RUN_OUT: out(fake.lines ?? []),
    FAKE_OPENCODE_RUN_STDERR: fake.stderr,
    FAKE_OPENCODE_RUN_EXIT: String(fake.exit ?? 0),
    FAKE_OPENCODE_RUN_HANG: fake.hang ? '1' : undefined,
    FAKE_OPENCODE_API_HANG: fake.sessionHang ? '1' : undefined,
    FAKE_OPENCODE_API_OUT: fake.session === undefined ? undefined : out([fake.session]),
    FAKE_OPENCODE_API_STDERR:
      fake.session === undefined ? 'Error: Operation not found: session.get\n' : undefined,
    FAKE_OPENCODE_API_EXIT: String(fake.sessionExit ?? (fake.session === undefined ? 1 : 0)),
  });
  const input = (fake: Fake, extra: Partial<StartInput> = {}): StartInput => ({
    workdir,
    prompt: 'do it',
    model: 'anthropic/claude-sonnet-4-5',
    permission: 'full',
    timeoutMs: 10_000,
    extraArgs: [],
    env: fakeEnv(fake),
    logPath: join(dir, 'logs', 'a.jsonl'),
    onEvent: (e) => events.push(e),
    ...extra,
  });
  /** How much of the calls file `calls` has returned already. */
  let callsRead = 0;
  /**
   * The calls of the fake so far, and forgets them. Reads on from where the last look ended
   * rather than emptying the file, which would lose a call the fake appended between the read
   * and the emptying; a line the fake is still writing is left for the next look.
   */
  const calls = (): Call[] => {
    if (!existsSync(callsFile)) return [];
    const text = readFileSync(callsFile, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    const fresh = text.slice(callsRead, end);
    callsRead = Math.max(callsRead, end);
    return fresh
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Call);
  };
  /** What the workdir holds, to show the adapter wrote nothing there. */
  const workdirFiles = () => readdirSync(workdir).sort();
  /** The executions' directories left in the Run's TMPDIR. */
  const leftovers = () => readdirSync(tmp).filter((name) => name.startsWith('ares1-opencode-'));
  return {
    adapter: new OpenCodeAdapter(bin),
    input,
    fakeEnv,
    events,
    calls,
    workdirFiles,
    leftovers,
    dir,
    workdir,
    tmp,
  };
}

const RUN_ARGS = ['run', '--standalone', '--format', 'json', '--model'];

describe('OpenCodeAdapter', () => {
  it("starts the description's executable, and can run read-only", () => {
    const adapter = new OpenCodeAdapter();
    expect(adapter.cli).toBe('opencode');
    expect(adapter.bin).toBe('opencode');
    expect(adapter.supportsReadOnly).toBe(true);
  });

  it('passes the model as it is, resumes a session as a fork, and appends the args', () => {
    const { adapter, input } = setup();
    const model = 'openrouter/qwen/qwen3-coder#high';
    expect(adapter.buildArgs(input({}, { model, effort: 'max' }))).toEqual([...RUN_ARGS, model]);
    expect(
      adapter.buildArgs(input({}, { resumeSessionId: 'ses_old', extraArgs: ['--agent', 'build'] })),
    ).toEqual([
      ...RUN_ARGS,
      'anthropic/claude-sonnet-4-5',
      '--session',
      'ses_old',
      '--fork',
      '--agent',
      'build',
    ]);
    // A read-only run never resumes.
    expect(adapter.buildArgs(input({}, { resumeSessionId: 'ses_old', readOnly: true }))).toEqual([
      ...RUN_ARGS,
      'anthropic/claude-sonnet-4-5',
    ]);
  });

  it('runs "full", prompt on stdin, then reads the session; writes nothing in the workdir', async () => {
    const { adapter, input, events, calls, workdirFiles, leftovers, workdir, dir } = setup();
    const before = workdirFiles();
    const result = await adapter.start(
      input({ lines: RUN, session: sessionInfo() }, { prompt: '写文件，然后跑测试' }),
    ).result;

    const [run, lookup, ...rest] = calls();
    expect(rest).toEqual([]);
    expect(run?.args).toEqual([...RUN_ARGS, 'anthropic/claude-sonnet-4-5']);
    expect(run?.stdin).toBe('写文件，然后跑测试');
    expect(run?.cwd).toBe(workdir);
    // OpenCode takes its directory from PWD before its cwd.
    expect(run?.env.PWD).toBe(workdir);
    expect(JSON.parse(run?.env.OPENCODE_CONFIG_CONTENT ?? '')).toEqual(
      openCodeConfig({ workdir, permission: 'full' }),
    );
    // Its own config directory, empty: none of the user's.
    expect(run?.configDir).toEqual([]);
    expect(run?.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(lookup?.args).toEqual(sessionGetArgs(SESSION));
    expect(lookup?.env.OPENCODE_CONFIG_DIR).toBe(run?.env.OPENCODE_CONFIG_DIR);

    expect(result).toEqual({
      status: 'completed',
      sessionId: SESSION,
      finalMessage: '全部\n\n完成。',
      usage: { inputTokens: 2600, outputTokens: 430, cachedTokens: 1792 },
      costUsd: 0.0123,
      permissionDenials: [],
      exitCode: 0,
    });
    expect(events).toContainEqual({ type: 'model', model: 'anthropic/claude-sonnet-4-5#high' });
    expect(events).toContainEqual({ type: 'tool', name: 'shell', summary: 'npm test' });
    expect(workdirFiles()).toEqual(before);
    // Its directory went with it.
    expect(leftovers()).toEqual([]);
    expect(existsSync(dirname(run?.env.OPENCODE_CONFIG_DIR ?? '/'))).toBe(false);
    // Raw output is kept on disk, the session's line after the run's.
    await vi.waitFor(() =>
      expect(
        readFileSync(join(dir, 'logs', 'a.jsonl'), 'utf8')
          .trim()
          .split('\n'),
      ).toHaveLength(RUN.length + 1),
    );
  });

  it('allows the directories outside the workdir in the config it runs with, not on the command line', async () => {
    const { adapter, input, calls, workdir } = setup();
    expect(adapter.extraDirs).toBe('config');
    const addDirs = [tmpDir('ares1-opencode-snapshot-')];
    await adapter.start(
      input({ lines: RUN, session: sessionInfo() }, { permission: 'safe', addDirs }),
    ).result;
    const [run] = calls();
    expect(run?.args).toEqual([...RUN_ARGS, 'anthropic/claude-sonnet-4-5']);
    const config = JSON.parse(run?.env.OPENCODE_CONFIG_CONTENT ?? '');
    expect(config).toEqual(openCodeConfig({ workdir, permission: 'safe', addDirs }));
    expect(config.permission.external_directory).toMatchObject({
      [join(addDirs[0] ?? '', '*')]: 'allow',
    });
  });

  it('runs "safe" and read-only with their permissions, writing nothing in the workdir', async () => {
    const { adapter, input, calls, workdirFiles, leftovers, workdir } = setup();
    const before = workdirFiles();
    await adapter.start(input({ lines: RUN, session: sessionInfo() }, { permission: 'safe' }))
      .result;
    const [safe] = calls();
    expect(JSON.parse(safe?.env.OPENCODE_CONFIG_CONTENT ?? '')).toEqual(
      openCodeConfig({ workdir, permission: 'safe' }),
    );
    // Sessions are kept where OpenCode keeps them.
    expect(safe?.env.OPENCODE_DB).toBe(process.env.OPENCODE_DB);

    const readOnly = await adapter.start(
      input(
        { lines: RUN, session: sessionInfo() },
        { permission: 'safe', readOnly: true, resumeSessionId: 'ses_old' },
      ),
    ).result;
    const [run, lookup] = calls();
    expect(run?.args).toEqual([...RUN_ARGS, 'anthropic/claude-sonnet-4-5']);
    expect(JSON.parse(run?.env.OPENCODE_CONFIG_CONTENT ?? '')).toEqual(
      openCodeConfig({ workdir, permission: 'safe', readOnly: true }),
    );
    // A database of its own, which the session is read from, and which goes with it.
    const db = run?.env.OPENCODE_DB ?? '';
    expect(dirname(db)).toBe(dirname(run?.env.OPENCODE_CONFIG_DIR ?? ''));
    expect(lookup?.env.OPENCODE_DB).toBe(db);
    expect(existsSync(db)).toBe(false);
    expect(readOnly.sessionId).toBe(SESSION);
    expect(workdirFiles()).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it("runs with the agent environment it is given, OpenCode's settings over it", async () => {
    const { adapter, input, fakeEnv, calls, dir } = setup();
    const base = {
      ...fakeEnv({ lines: RUN, session: sessionInfo() }),
      GH_TOKEN: 'gho_master',
      GITHUB_TOKEN: 'ghp_master',
      ANTHROPIC_API_KEY: 'sk-ant-keep',
      // A config file of the user's, and a setting that would let the repo's config back in.
      OPENCODE_CONFIG: '/home/me/opencode.json',
      OPENCODE_CONFIG_PROJECT_DISABLE: '0',
      OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}',
    };
    const result = await adapter.start(
      input({}, { permission: 'safe', env: agentEnv(base, join(dir, 'gh-config')) }),
    ).result;
    expect(result.status).toBe('completed');
    const [run] = calls();
    const env = run?.env ?? {};
    expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    // The provider's key is passed on.
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-keep');
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');
    expect(env.OPENCODE_DISABLE_CLAUDE_CODE).toBe('1');
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '').permission['*']).toBe('deny');
    expect(run?.args.join(' ')).not.toMatch(/gh[op]_|sk-ant/);
  });

  it("keeps the stream's tokens when the session cannot be read, and reads none without one", async () => {
    const { adapter, input, events, calls } = setup();
    const result = await adapter.start(input({ lines: RUN })).result;
    expect(calls().map((c) => c.args[0])).toEqual(['run', 'api']);
    expect(result).toMatchObject({
      status: 'completed',
      usage: { inputTokens: 2258, outputTokens: 339, cachedTokens: 1792 },
      costUsd: 0.0021,
    });
    expect(events.some((e) => e.type === 'model')).toBe(false);

    await adapter.start(input({ exit: 1, stderr: 'boom\n' })).result;
    expect(calls().map((c) => c.args[0])).toEqual(['run']);
  });

  it('reports a failed run with its kind: rate-limited, unreachable or neither', async () => {
    const { adapter, input } = setup();
    const quota = await adapter.start(
      input({
        lines: [
          stepStart(STEP1),
          errorLine({ type: 'provider.rate-limit', message: 'Rate limit exceeded', status: 429 }),
        ],
        exit: 1,
        session: sessionInfo(),
      }),
    ).result;
    expect(quota).toMatchObject({
      status: 'failed',
      sessionId: SESSION,
      error: 'Rate limit exceeded',
      errorKind: 'rate_limited',
      exitCode: 1,
      // What it used on the way, from the session.
      costUsd: 0.0123,
    });

    const offline = await adapter.start(input({ lines: [stepStart(STEP1), REFUSED], exit: 1 }))
      .result;
    expect(offline).toMatchObject({ status: 'failed', errorKind: 'unreachable', exitCode: 1 });

    const route = await adapter.start(input({ lines: [NO_ROUTE], exit: 1 })).result;
    expect(route).toMatchObject({
      status: 'failed',
      error: 'Model unavailable: opencode/no-such-model',
    });
    expect(route).not.toHaveProperty('errorKind');
  });

  it('reads the kind of a failure the CLI wrote only on stderr, and resumes nothing new', async () => {
    const { adapter, input } = setup();
    const flag = await adapter.start(
      input(
        { stderr: 'ERROR\n  Unrecognized flag: --bogus in command opencode run\n', exit: 1 },
        { resumeSessionId: 'ses_old' },
      ),
    ).result;
    expect(flag).toMatchObject({
      status: 'failed',
      // No session came: the one it was to resume stays the one to resume.
      sessionId: 'ses_old',
      error: 'ERROR\n  Unrecognized flag: --bogus in command opencode run',
      exitCode: 1,
    });
    expect(flag).not.toHaveProperty('errorKind');

    const limited = await adapter.start(
      input({ stderr: 'Error: Provider request failed with HTTP 429\n', exit: 1 }),
    ).result;
    expect(limited).toMatchObject({ status: 'failed', errorKind: 'rate_limited' });

    const silent = await adapter.start(input({ exit: 1 })).result;
    expect(silent.error).toBe('进程退出码 1，没有输出结果');
    setLang('en');
    const silentEn = await adapter.start(input({ exit: 1 })).result;
    expect(silentEn.error).toBe('The process exited with code 1 and no result');
  });

  it('can be stopped, and times out, reading no session after', async () => {
    const { adapter, input, events, calls, leftovers } = setup();
    const exec = adapter.start(
      input({
        lines: [
          stepStart(STEP1),
          errorLine({ type: 'provider.rate-limit', message: 'Rate limit exceeded' }),
        ],
        hang: true,
        session: sessionInfo(),
      }),
    );
    // Starting the fake CLI's node can take over waitFor's default second when the whole suite
    // runs at once.
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'session', sessionId: SESSION }), {
      timeout: 10_000,
    });
    await exec.stop();
    const stopped = await exec.result;
    expect(stopped.status).toBe('stopped');
    expect(stopped.sessionId).toBe(SESSION);
    // A limit on the way is not why it ended.
    expect(stopped).not.toHaveProperty('error');
    expect(stopped).not.toHaveProperty('errorKind');
    expect(calls().map((c) => c.args[0])).toEqual(['run']);
    expect(leftovers()).toEqual([]);

    const slow = await adapter.start(
      input({ lines: [stepStart(STEP1)], hang: true, session: sessionInfo() }, { timeoutMs: 300 }),
    ).result;
    expect(slow.status).toBe('timeout');
    expect(slow.error).toBe('执行超时');
    expect(slow).not.toHaveProperty('errorKind');
    expect(calls().map((c) => c.args[0])).toEqual(['run']);
  });

  it('is stopped when stopped while reading the session, after the run ended', async () => {
    const { adapter, input, calls, leftovers } = setup();
    /** Starts a run whose session lookup never ends, and stops it once the lookup started. */
    const stopInLookup = async (fake: Fake) => {
      const exec = adapter.start(input({ ...fake, session: sessionInfo(), sessionHang: true }));
      const seen: string[] = [];
      await vi.waitFor(
        () => {
          seen.push(...calls().map((c) => c.args[0] ?? ''));
          expect(seen).toEqual(['run', 'api']);
        },
        { timeout: 10_000 },
      );
      await exec.stop();
      return exec.result;
    };

    // A run that went well: stopped, not completed, with what was read of it (the fake prints
    // the session before it hangs).
    const done = await stopInLookup({ lines: RUN });
    expect(done).toMatchObject({
      status: 'stopped',
      sessionId: SESSION,
      finalMessage: '全部\n\n完成。',
      usage: { inputTokens: 2600, outputTokens: 430, cachedTokens: 1792 },
      costUsd: 0.0123,
      exitCode: 0,
    });
    expect(done).not.toHaveProperty('error');

    // A run that failed: stopped too, its error not why it ended.
    const failed = await stopInLookup({
      lines: [
        stepStart(STEP1),
        errorLine({ type: 'provider.rate-limit', message: 'Rate limit exceeded', status: 429 }),
      ],
      exit: 1,
    });
    expect(failed).toMatchObject({ status: 'stopped', sessionId: SESSION, exitCode: 1 });
    expect(failed).not.toHaveProperty('error');
    expect(failed).not.toHaveProperty('errorKind');
    expect(failed).not.toHaveProperty('retryAt');
    expect(leftovers()).toEqual([]);
  });

  it('fails cleanly when the CLI is not installed', async () => {
    const { input, leftovers } = setup();
    const result = await new OpenCodeAdapter('/nonexistent/opencode').start(input({})).result;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/^无法启动 \/nonexistent\/opencode/);
    expect(result).not.toHaveProperty('errorKind');
    expect(result.notInstalled).toBe(true);
    expect(leftovers()).toEqual([]);

    setLang('en');
    const en = await new OpenCodeAdapter('/nonexistent/opencode').start(input({})).result;
    expect(en.error).toMatch(/^Cannot start \/nonexistent\/opencode/);
    expect(en.notInstalled).toBe(true);
  });
});
