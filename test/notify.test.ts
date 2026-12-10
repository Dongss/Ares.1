import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCOUT_FAILURE_NOTIFY_AFTER } from '../src/config/flow.js';
import type { LoadedConfig } from '../src/config/load.js';
import { writeRepoEnv } from '../src/config/repo-env.js';
import { WebhookSchema } from '../src/config/schema.js';
import { MIN_SECRET_LENGTH } from '../src/github/redact.js';
import { setLang } from '../src/i18n.js';
import {
  BLOCK_KIND,
  blockKindText,
  dashboardLink,
  LOGIN_FAILURE_NOTIFY_AFTER,
  NOTICE_KINDS,
  noticeFor,
  noticePath,
} from '../src/notify/notice.js';
import {
  type ExecFile,
  makeSystemNotice,
  NOTICE_KILL_SIGNAL,
  NOTICE_TIMEOUT_MS,
  type NoticeFailure,
  noticeScript,
  SystemNotifier,
  sendSystemNotice,
  systemNoticeSupported,
} from '../src/notify/system.js';
import {
  escapeCurlConfigValue,
  type Fetch,
  saveWebhookCurlFile,
  WEBHOOK_TIMEOUT_MS,
  type WebhookNotice,
  WebhookNotifier,
  type WebhookPayload,
  webhookCurlConfig,
  webhookCurlFile,
  webhookLinkLine,
  webhookRequest,
  writeWebhookCurlFile,
} from '../src/notify/webhook.js';
import type { EventRow } from '../src/store/types.js';
import {
  blockOnAgentError,
  FakeGitHub,
  type Harness,
  harness,
  initRepo,
  type Script,
  tmpDir,
  writeFile,
} from './helpers.js';

/**
 * An execFile that records its calls and answers each with `fail()`'s error, if any, and
 * `stderr()` as what the command wrote to its standard error.
 */
function fakeExecFile(fail: () => Error | null = () => null, stderr: () => string = () => '') {
  const calls: { file: string; args: string[]; timeout: number; killSignal: string }[] = [];
  const execFile: ExecFile = (file, args, options, callback) => {
    calls.push({ file, args, timeout: options.timeout, killSignal: options.killSignal });
    callback(fail(), '', stderr());
  };
  return { calls, execFile };
}

function enoent(file: string): Error {
  return Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
}

/** The error Node's execFile gives for a command that exited with `code`: the command line in it. */
function exited(code: number, commandLine: string): Error {
  return Object.assign(new Error(`Command failed: ${commandLine}\n`), {
    code,
    killed: false,
    signal: null,
  });
}

const NO_NOTIFY_SEND = '找不到 notify-send，Linux 上需要安装 libnotify（提供 notify-send）';

/** An execFile that fails every command with `err`, passing no stderr on. */
const fail =
  (err: Error): ExecFile =>
  (_file, _args, _options, callback) =>
    callback(err);

/** An error as execFile gives for a command that ran and failed: the command line comes first. */
function commandFailed(
  file: string,
  printed: string,
  how: { code?: number; killed?: boolean; signal?: string },
): Error {
  return Object.assign(
    new Error(`Command failed: ${file} -e display notification "正文"\n${printed}`),
    { code: how.code ?? null, killed: how.killed ?? false, signal: how.signal ?? null },
  );
}

let h: Harness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * A webhook receiver on 127.0.0.1 and a random port, answering every request with `status()`;
 * `hang` never answers.
 */
async function hookServer(opts: { status?: () => number; hang?: boolean } = {}) {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (opts.hang) return;
      res.statusCode = opts.status?.() ?? 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    received,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

let servers: Awaited<ReturnType<typeof hookServer>>[] = [];

async function startHook(opts?: Parameters<typeof hookServer>[0]) {
  const server = await hookServer(opts);
  servers.push(server);
  return server;
}

/** An address nothing listens on: a server that was closed right away. */
async function deadUrl(): Promise<string> {
  const server = await hookServer();
  await server.close();
  return server.url;
}

afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

/** The token the tests put in the webhook's address and headers: never to be logged. */
const TOKEN = 'tk_secret_token';

const webhookYaml = (url: string, extra = '') =>
  `notify:\n  webhook:\n    url: ${url}/hook?auth=${TOKEN}\n    headers:\n      Authorization: Bearer ${TOKEN}\n${extra}`;

/** A Master's configuration with `webhook()` as its webhook, read on every call. */
function withWebhook(
  config: () => LoadedConfig,
  webhook: () => { url: string; headers?: Record<string, string> } | undefined,
): () => LoadedConfig {
  return () => {
    const base = config();
    const raw = webhook();
    return {
      ...base,
      master: {
        ...base.master,
        notify: { ...base.master.notify, webhook: raw ? WebhookSchema.parse(raw) : undefined },
      },
    };
  };
}

const scoutFailed = (streak: number) => ({
  scoutId: 'scout_1',
  repo: 'demo',
  message: '侦察结果不符合约定',
  streak,
});

describe('system notifications', () => {
  it('notifies only when a human is needed, and only when enabled', async () => {
    const sent: string[] = [];
    h = await harness({
      config: 'notify:\n  system: true\n',
      master: { notice: (title, body) => sent.push(`${title}|${body}`) },
    });
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const run = h.run('做一件事\n细节', blockOnAgentError());
    await h.waitStatus(run.id, 'blocked');
    expect(sent).toEqual(['Run 卡住了：Agent 执行出错|做一件事']);

    const ok = h.run('另一件事', { stages: { merge: { gate: false } } });
    h.scripts.coder = undefined as never;
    await h.master.engine.cancel(run.id);
    expect(ok.id).toBeTruthy();
    expect(sent).toHaveLength(1); // cancelled by a human: no notice
  });

  it('does not notify a Run waiting for its pull request, only one closed unmerged', async () => {
    const sent: string[] = [];
    h = await harness({
      config: `notify:\n  system: true\ngithub:\n  repos:\n    demo:\n      template: dev\n      push: true\n      deliver: pr\n`,
      github: new FakeGitHub(),
      master: { notice: (title, body) => sent.push(`${title}|${body}`) },
    });
    const run = h.run('做一件事', { stages: { merge: { gate: false } } });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('pr_open');
    const event = h.master.store.listEvents(run.id).find((e) => e.type === 'run.blocked');
    expect(event && noticeFor(event, run.goal)).toBeNull();
    expect(sent).toEqual([]);

    const pr = { number: 7, url: 'https://github.com/me/demo/pull/7' };
    expect(h.master.engine.pullRequestClosed(blocked, pr)).toBe(true);
    expect(sent).toEqual(['Run 失败了|做一件事']);
  });

  it('titles a macOS notification with the project name, quoting the texts', () => {
    expect(noticeScript('Run 卡住了', '做 "一件" 事')).toBe(
      'display notification "做 \\"一件\\" 事" with title "战神一号" subtitle "Run 卡住了" sound name "default"',
    );
  });

  it('sends through notify-send on Linux, passing the texts as they are, without a shell', () => {
    const { calls, execFile } = fakeExecFile();
    const results: (NoticeFailure | null)[] = [];
    const send = makeSystemNotice({ platform: 'linux', execFile });
    const body = `做 "一件" 事 \\ 'x' $HOME \`id\``;
    send('Run 卡住了', body, (failure) => results.push(failure));
    expect(calls).toEqual([
      {
        file: 'notify-send',
        args: ['--app-name', '战神一号', 'Run 卡住了', body],
        timeout: 10_000,
        killSignal: 'SIGTERM',
      },
    ]);
    expect(NOTICE_TIMEOUT_MS).toBe(10_000);
    // Node's own default for a timeout, passed on explicitly: the reason tells a timeout by it.
    expect(NOTICE_KILL_SIGNAL).toBe('SIGTERM');
    expect(results).toEqual([null]);
    // Nobody listening for the result is fine too.
    expect(() => send('Run 卡住了', body)).not.toThrow();
  });

  it('still sends through osascript on macOS', () => {
    const { calls, execFile } = fakeExecFile();
    const send = makeSystemNotice({ platform: 'darwin', execFile });
    send('Run 卡住了', '做 "一件" 事');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      file: 'osascript',
      args: ['-e', noticeScript('Run 卡住了', '做 "一件" 事')],
    });
  });

  it('runs nothing on other platforms, and reports nothing', () => {
    const { calls, execFile } = fakeExecFile(() => enoent('notify-send'));
    const results: (NoticeFailure | null)[] = [];
    for (const platform of ['win32', 'freebsd', 'aix'] as const) {
      makeSystemNotice({ platform, execFile })('标题', '正文', (f) => results.push(f));
    }
    expect(calls).toEqual([]);
    expect(results).toEqual([]);
    expect(systemNoticeSupported('darwin')).toBe(true);
    expect(systemNoticeSupported('linux')).toBe(true);
    expect(systemNoticeSupported('win32')).toBe(false);
  });

  it('reports each failure without throwing (no notify-send installed)', () => {
    const { calls, execFile } = fakeExecFile(() => enoent('notify-send'));
    const results: (NoticeFailure | null)[] = [];
    const send = makeSystemNotice({ platform: 'linux', execFile });
    for (let i = 0; i < 3; i++) {
      expect(() => send('标题', `正文 ${i}`, (f) => results.push(f))).not.toThrow();
    }
    expect(calls).toHaveLength(3); // it keeps trying: the command may be installed later
    expect(results).toEqual(Array(3).fill({ command: 'notify-send', reason: NO_NOTIFY_SEND }));
  });

  it('reports an error execFile throws right away, without throwing it', () => {
    const results: (NoticeFailure | null)[] = [];
    const send = makeSystemNotice({
      platform: 'linux',
      execFile: () => {
        throw new Error('参数里有 NUL\n第二行');
      },
    });
    expect(() => send('标题', '正文\0', (f) => results.push(f))).not.toThrow();
    expect(() => send('标题', '正文\0')).not.toThrow();
    expect(results).toEqual([{ command: 'notify-send', reason: '参数里有 NUL' }]);
  });

  it('hears the result once, even when the listener throws', () => {
    for (const fail of [() => null, () => enoent('osascript')]) {
      const { execFile } = fakeExecFile(fail);
      let heard = 0;
      const send = makeSystemNotice({ platform: 'darwin', execFile });
      expect(() =>
        send('标题', '正文', () => {
          heard++;
          throw new Error('炸了');
        }),
      ).not.toThrow();
      expect(heard).toBe(1);
    }
  });

  it('keeps the command line and the texts out of the reason: exit code and the first error line', () => {
    const goal = '做一件不该进日志的事';
    const script = noticeScript('Run 卡住了', goal);
    const reasonOf = (err: Error, stderr = '') => {
      const results: (NoticeFailure | null)[] = [];
      const { execFile } = fakeExecFile(
        () => err,
        () => stderr,
      );
      makeSystemNotice({ platform: 'darwin', execFile })('Run 卡住了', goal, (f) =>
        results.push(f),
      );
      expect(results).toHaveLength(1);
      expect(results[0]?.command).toBe('osascript');
      return results[0]?.reason;
    };
    const failed = exited(1, `osascript -e ${script}`);
    expect(reasonOf(failed, '0:120: execution error: 不允许发送通知。 (-1743)\n更多\n')).toBe(
      '退出码 1：0:120: execution error: 不允许发送通知。 (-1743)',
    );
    expect(reasonOf(failed)).toBe('退出码 1');
    expect(reasonOf(failed, `  ${'x'.repeat(300)}`)).toBe(`退出码 1：${'x'.repeat(200)}…`);
    const killed = Object.assign(new Error(`Command failed: osascript -e ${script}`), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    });
    expect(reasonOf(killed)).toBe('10 秒内无响应被终止');
    const signalled = Object.assign(new Error(`Command failed: osascript -e ${script}`), {
      code: null,
      killed: false,
      signal: 'SIGKILL',
    });
    expect(reasonOf(signalled)).toBe('被信号 SIGKILL 终止');
    expect(reasonOf(signalled, 'oops')).toBe('被信号 SIGKILL 终止：oops');
    // Killed by execFile, but not with the timeout's signal: told by its signal, not as timed out.
    const killedOtherwise = Object.assign(new Error(`Command failed: osascript -e ${script}`), {
      code: null,
      killed: true,
      signal: 'SIGKILL',
    });
    expect(reasonOf(killedOtherwise)).toBe('被信号 SIGKILL 终止');
    expect(reasonOf(killedOtherwise, 'oops')).toBe('被信号 SIGKILL 终止：oops');
    expect(reasonOf(enoent('osascript'))).toBe('找不到 osascript');
  });

  it('reports how a real command failed: missing, exiting with an error, killed or hanging', async () => {
    // The real execFile, running `file` in place of the notification command.
    const result = (file: string, args: string[], timeout?: number) =>
      new Promise<NoticeFailure | null>((resolve) => {
        const send = makeSystemNotice({
          platform: 'linux',
          execFile: (_file, _args, options, callback) =>
            execFile(
              file,
              args,
              { timeout: timeout ?? options.timeout, killSignal: options.killSignal },
              callback,
            ),
        });
        send('标题', '正文', resolve);
      });
    const node = process.execPath;
    const failure = (reason: string) => ({ command: 'notify-send', reason });
    expect(await result(`ares1-no-such-command-${process.pid}`, [])).toEqual(
      failure(NO_NOTIFY_SEND),
    );
    expect(
      await result(node, [
        '-e',
        'process.stderr.write("Failed to connect to bus\\nmore"); process.exit(3)',
      ]),
    ).toEqual(failure('退出码 3：Failed to connect to bus'));
    expect(await result(node, ['-e', 'process.exit(2)'])).toEqual(failure('退出码 2'));
    expect(await result(node, ['-e', 'process.kill(process.pid, "SIGKILL")'])).toEqual(
      failure('被信号 SIGKILL 终止'),
    );
    expect(await result(node, ['-e', 'setTimeout(() => {}, 10000)'], 200)).toEqual(
      failure('10 秒内无响应被终止'),
    );
    expect(await result(node, ['-e', ''])).toBeNull();
  });

  it('stays quiet when notify.system is off', async () => {
    const sent: string[] = [];
    h = await harness({ master: { notice: (title) => sent.push(title) } });
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const run = h.run('添加 feature.txt', blockOnAgentError());
    await h.waitStatus(run.id, 'blocked');
    expect(sent).toEqual([]);
  });
});

describe('system notifications that fail', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLang('zh');
  });

  const systemLogs = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('[通知] 系统通知'));

  it('records the first failure of each streak on the Events page, notifying nobody of it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hook = await startHook();
    // What the next notification command does: fail with this error (and stderr), or work.
    let error: Error | null = enoent('notify-send');
    let stderr = '';
    const { calls, execFile } = fakeExecFile(
      () => error,
      () => stderr,
    );
    h = await harness({
      config: `notify:\n  system: true\n  webhook:\n    url: ${hook.url}/hook\n`,
      master: { notice: makeSystemNotice({ platform: 'linux', execFile }) },
    });
    const store = h.master.store;
    const failures = () => store.listEventsOfType('notify.system_failed', '');
    const notify = () =>
      expect(() =>
        store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER)),
      ).not.toThrow();

    // Failures in a row: told once.
    for (let i = 0; i < 3; i++) notify();
    expect(calls).toHaveLength(3); // it keeps trying: the command may be installed later
    expect(failures().map((e) => [e.runId, e.data])).toEqual([
      [null, { command: 'notify-send', reason: NO_NOTIFY_SEND }],
    ]);
    expect(systemLogs(warn)).toEqual([
      `[通知] 系统通知发送失败（notify-send）：${NO_NOTIFY_SEND}。之后的失败不再记录，直到有通知发送成功。`,
    ]);

    // One got through, then it broke again: told again, in the log and on the Events page.
    error = null;
    notify();
    expect(failures()).toHaveLength(1);
    error = exited(1, 'notify-send --app-name 战神一号 侦察连续失败：demo 侦察结果不符合约定');
    stderr = 'Failed to connect to bus: No such file or directory\n';
    notify();
    notify();
    expect(failures()).toHaveLength(2);
    expect(failures()[1]?.data).toEqual({
      command: 'notify-send',
      reason: '退出码 1：Failed to connect to bus: No such file or directory',
    });
    expect(systemLogs(warn)).toHaveLength(2);

    // The recorded failures notified nobody: no system notification, no POST to the webhook.
    expect(calls).toHaveLength(6);
    await h.master.webhook.idle();
    expect(hook.received.map((r) => JSON.parse(r.body).eventType)).toEqual(
      Array(6).fill('scout.failed'),
    );
    for (const e of failures()) expect(noticeFor(e, undefined)).toBeNull();
  });

  it('never notifies of a failed system notification, so a failure cannot set off another', () => {
    const event: EventRow = {
      id: 1,
      runId: null,
      ts: '2026-11-24T00:00:00.000Z',
      type: 'notify.system_failed',
      data: { command: 'notify-send', reason: NO_NOTIFY_SEND },
    };
    expect(noticeFor(event, undefined)).toBeNull();
  });

  it('never notifies of an agent trial: whoever asked for it sees how it went', () => {
    for (const ok of [true, false]) {
      const event: EventRow = {
        id: 1,
        runId: null,
        ts: '2026-12-07T00:00:00.000Z',
        type: 'agent.trialed',
        data: {
          agent: 'coder',
          ok,
          kind: ok ? null : 'auth',
          costUsd: ok ? 0.01 : null,
          durationMs: 1500,
        },
      };
      expect(noticeFor(event, undefined)).toBeNull();
    }
  });

  it('records nothing where the platform has no system notifications', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { calls, execFile } = fakeExecFile(() => enoent('notify-send'));
    h = await harness({
      config: 'notify:\n  system: true\n',
      master: { notice: makeSystemNotice({ platform: 'win32', execFile }) },
    });
    h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    expect(calls).toEqual([]);
    expect(h.master.store.listEventsOfType('notify.system_failed', '')).toEqual([]);
    expect(systemLogs(warn)).toEqual([]);
  });

  it('records nothing while notify.system is off', async () => {
    const { calls, execFile } = fakeExecFile(() => enoent('notify-send'));
    h = await harness({ master: { notice: makeSystemNotice({ platform: 'linux', execFile }) } });
    h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    expect(calls).toEqual([]);
    expect(h.master.store.listEventsOfType('notify.system_failed', '')).toEqual([]);
  });

  it('swallows a failure that comes back after the Master stopped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The commands answer only when the test says so.
    const answers: (() => void)[] = [];
    const execFile: ExecFile = (_file, _args, _options, callback) => {
      answers.push(() => callback(enoent('notify-send'), '', ''));
    };
    h = await harness({
      config: 'notify:\n  system: true\n',
      master: { notice: makeSystemNotice({ platform: 'linux', execFile }) },
    });
    h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    expect(answers).toHaveLength(1);
    await h.close();
    h = undefined;
    expect(() => answers[0]?.()).not.toThrow();
  });
});

describe('a scout that keeps failing', () => {
  afterEach(() => setLang('zh'));
  const failed = (data: Record<string, unknown>) => ({
    id: 7,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type: 'scout.failed',
    data: { scoutId: 'scout_1', repo: 'demo', message: '侦察结果不符合约定\n细节', ...data },
  });

  it('is notified once, when the failures in a row reach the threshold', () => {
    expect(SCOUT_FAILURE_NOTIFY_AFTER).toBe(3);
    expect(noticeFor(failed({ streak: 3 }), undefined)).toEqual({
      kind: 'scout',
      title: '侦察连续失败：demo',
      body: '侦察结果不符合约定',
      runId: null,
      about: 'issues',
    });
    for (const streak of [0, 1, 2, 4, 10]) {
      expect(noticeFor(failed({ streak }), undefined)).toBeNull();
    }
    // Events from before the streak was recorded, and scouts the Master cut short, have none.
    expect(noticeFor(failed({}), undefined)).toBeNull();
    expect(noticeFor(failed({ streak: '3' }), undefined)).toBeNull();
  });

  it('cuts a long error to its first line of 200 characters', () => {
    const notice = noticeFor(failed({ streak: 3, message: `  ${'x'.repeat(300)}\nmore` }), 'g');
    expect(notice?.body).toBe(`${'x'.repeat(200)}…`);
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const notice = noticeFor(
      failed({ streak: 3, message: 'The scout did not end normally (timeout)\ndetails' }),
      undefined,
    );
    expect(notice).toMatchObject({
      kind: 'scout',
      title: 'Scout keeps failing: demo',
      body: 'The scout did not end normally (timeout)',
    });
    const text = `${notice?.title}\n${notice?.body}\n${NOTICE_KINDS.scout.when}`;
    expect(text).not.toMatch(/[一-鿿]/);
  });
});

describe('wrong access tokens in a row', () => {
  afterEach(() => setLang('zh'));
  const failed = (data: Record<string, unknown>) => ({
    id: 8,
    runId: null,
    ts: '2026-12-04T00:00:00.000Z',
    type: 'api.login_failed',
    data: { address: '203.0.113.7', ...data },
  });

  it('is notified once, when the wrong tokens from one address reach the threshold', () => {
    expect(LOGIN_FAILURE_NOTIFY_AFTER).toBe(5);
    expect(noticeFor(failed({ failures: 5 }), undefined)).toEqual({
      kind: 'login',
      title: '看板登录连续输错：203.0.113.7',
      body: '来源地址 203.0.113.7 连续 5 次输错访问令牌，之后每输错一次，要等的时间都会翻倍。如果不是你自己，在 Master 所在的机器上调用 POST /api/session/rotate 换一个令牌，旧令牌和所有登录随之失效',
      runId: null,
      about: 'master',
    });
    for (const failures of [1, 4, 6, 10]) {
      expect(noticeFor(failed({ failures }), undefined)).toBeNull();
    }
    expect(noticeFor(failed({}), undefined)).toBeNull();
    expect(noticeFor(failed({ failures: '5' }), undefined)).toBeNull();
  });

  it('still reads without the address', () => {
    expect(noticeFor(failed({ failures: 5, address: 42 }), undefined)).toMatchObject({
      kind: 'login',
      title: '看板登录连续输错',
      body: expect.stringMatching(/^同一个来源地址连续 5 次输错访问令牌/),
    });
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const notice = noticeFor(failed({ failures: 5 }), undefined);
    expect(notice).toMatchObject({
      kind: 'login',
      title: 'Dashboard logins keep failing: 203.0.113.7',
      body: expect.stringMatching(
        /^The source address 203\.0\.113\.7 gave a wrong access token 5 times in a row;/,
      ),
    });
    const anonymous = noticeFor(failed({ failures: 5, address: '' }), undefined);
    expect(anonymous?.title).toBe('Dashboard logins keep failing');
    const texts = [
      notice?.title,
      notice?.body,
      anonymous?.body,
      NOTICE_KINDS.login.label,
      NOTICE_KINDS.login.when,
    ];
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  it('goes to the webhook once per streak', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url) });
    const { store, webhook } = h.master;
    for (let failures = 1; failures <= 7; failures++) {
      store.event(null, 'api.login_failed', failed({ failures }).data);
    }
    await webhook.idle();
    expect(hook.received.map((r) => JSON.parse(r.body))).toEqual([
      expect.objectContaining({
        kind: 'login',
        title: '看板登录连续输错：203.0.113.7',
        runId: null,
        about: 'master',
        eventType: 'api.login_failed',
      }),
    ]);
  });
});

describe('proposals waiting for a human', () => {
  afterEach(() => setLang('zh'));
  const completed = (data: Record<string, unknown>) => ({
    id: 9,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type: 'scout.completed',
    data: { scoutId: 'scout_1', repo: 'demo', created: 3, auto: 1, ...data },
  });

  it('says where to decide them: on GitHub, or on the dashboard for the local backlog', () => {
    expect(noticeFor(completed({ pending: 2 }), undefined)).toEqual({
      kind: 'proposals',
      title: '有提案等你决定：2 条',
      body: '这些提案不能自动采纳（太大或超出自动采纳的风险），去 GitHub 上采纳或关闭',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(completed({ pending: 2, backlog: true }), undefined)).toEqual({
      kind: 'proposals',
      title: '有提案等你决定：2 条',
      body: '这些提案没有自动采纳（太大、超出自动采纳的风险，或今天的自动采纳额度用完了），去看板的需求页上采纳或拒绝',
      runId: null,
      about: 'issues',
    });
    // A repo of gitlab.repos has its proposals on GitLab.
    expect(noticeFor(completed({ pending: 2, platform: 'gitlab' }), undefined)).toEqual({
      kind: 'proposals',
      title: '有提案等你决定：2 条',
      body: '这些提案不能自动采纳（太大或超出自动采纳的风险），去 GitLab 上采纳或关闭',
      runId: null,
      about: 'issues',
    });
    // Only when some wait for a human, whatever the source.
    expect(noticeFor(completed({ pending: 0, auto: 3, backlog: true }), undefined)).toBeNull();
    expect(noticeFor(completed({ pending: 0, auto: 3 }), undefined)).toBeNull();
    expect(noticeFor(completed({ pending: 0, auto: 3, platform: 'gitlab' }), undefined)).toBeNull();
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const notice = noticeFor(completed({ pending: 1, backlog: true }), undefined);
    expect(notice).toMatchObject({
      kind: 'proposals',
      title: 'Proposals waiting for your decision: 1',
      about: 'issues',
    });
    expect(notice?.body).toContain("accept or reject them on the dashboard's Issues page");
    expect(`${notice?.title}\n${notice?.body}`).not.toMatch(/[一-鿿]/);
    for (const [platform, host] of [
      [undefined, 'GitHub'],
      ['gitlab', 'GitLab'],
    ] as const) {
      const onHost = noticeFor(completed({ pending: 2, platform }), undefined);
      expect(onHost?.body).toBe(
        `These proposals cannot be accepted automatically (too large or above the auto-accept risk); accept or close them on ${host}`,
      );
    }
  });
});

describe('an iteration that got blocked', () => {
  afterEach(() => setLang('zh'));
  const blocked = (data: Record<string, unknown> = {}, type = 'iteration.blocked') => ({
    id: 11,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    data: {
      repo: 'demo',
      iterationId: 'iteration-1',
      issue: 20,
      position: 2,
      child: 22,
      reason: 'failed',
      ...data,
    },
  });
  /** As recorded without issues (the local backlog): no numbers but the step's. */
  const local = { issue: undefined, child: undefined, proposalId: 'proposal-1' };

  it('says which step held it up and what comes next, titled with the repo', () => {
    expect(noticeFor(blocked(), undefined)).toEqual({
      kind: 'iteration',
      title: '迭代受阻：demo',
      body: '迭代 #20 的第 2 步（#22）用完重做次数后失败了，依赖它的子 issue 开不了工。侦察下次会换个做法补一个子 issue 替换它；也可以重新打开它、加上 ares1:ready 重做，或者关掉迭代 issue，不做剩下的',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(blocked({ reason: 'dropped' }), undefined)?.body).toMatch(
      /^迭代 #20 的第 2 步（#22）被人关成了不做，依赖它的子 issue 开不了工。/,
    );
    expect(noticeFor(blocked(local), undefined)?.body).toMatch(
      /^迭代的第 2 步用完重做次数后失败了/,
    );
    expect(noticeFor(blocked({ position: undefined, ...local }), undefined)?.body).toMatch(
      /^迭代的一个子项用完重做次数后失败了/,
    );
    // The rest of what happens to an iteration needs nobody: getting going again, being turned
    // down by a human, a scout's change to its plan, a step's progress, being done.
    for (const type of [
      'iteration.unblocked',
      'iteration.cancelled',
      'iteration.adjusted',
      'iteration.child_status',
      'iteration.completed',
      'iteration.accepted',
      'iteration.auto_accepted',
    ]) {
      expect(noticeFor(blocked({}, type), undefined)).toBeNull();
    }
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(blocked(), undefined)).toEqual({
      kind: 'iteration',
      title: 'Iteration blocked: demo',
      body: 'Step 2 (#22) of iteration #20 failed after using up its attempts, so the sub-issues depending on it cannot start. The next scout adds a sub-issue replacing it with another approach; you can also reopen it and add ares1:ready to redo it, or close the iteration issue to drop the rest',
      runId: null,
      about: 'issues',
    });
    const others = [
      noticeFor(blocked({ reason: 'dropped' }), undefined),
      noticeFor(blocked({ position: undefined, ...local, reason: 'dropped' }), undefined),
    ];
    expect(others[0]?.body).toMatch(/^Step 2 \(#22\) of iteration #20 was closed as not planned/);
    expect(others[1]?.body).toMatch(
      /^A step of the iteration was closed as not planned by a human/,
    );
    for (const notice of others) {
      expect(`${notice?.title}\n${notice?.body}`).not.toMatch(/[一-鿿]/);
    }
    expect(`${NOTICE_KINDS.iteration.label}\n${NOTICE_KINDS.iteration.when}`).not.toMatch(
      /[一-鿿]/,
    );
  });

  it('goes to the webhook like any other notification', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url) });
    const { store, webhook } = h.master;
    store.event(null, 'iteration.unblocked', { repo: 'demo', iterationId: 'iteration-1' });
    store.event(null, 'iteration.blocked', blocked().data);
    await webhook.idle();
    expect(hook.received.map((r) => JSON.parse(r.body))).toEqual([
      expect.objectContaining({
        kind: 'iteration',
        title: '迭代受阻：demo',
        runId: null,
        about: 'issues',
        eventType: 'iteration.blocked',
      }),
    ]);
  });
});

describe('an agent that cannot reach its API', () => {
  afterEach(() => setLang('zh'));
  const BLOCKED =
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed";
  // In local time, which the notification shows.
  const since = new Date(2026, 11, 2, 21, 25).toISOString();
  const reachableAt = new Date(2026, 11, 2, 23, 46).toISOString();
  const outage = (type: string, data: Record<string, unknown>) => ({
    id: 12,
    runId: null,
    ts: '2026-12-02T16:00:00.000Z',
    type,
    data: { agentId: 'claude-coder', since, ...data },
  });
  const unreachable = (data: Record<string, unknown> = {}) =>
    outage('agent.unreachable', { error: `${BLOCKED}\n  at fetch`, scope: 'run', ...data });
  const reachable = (data: Record<string, unknown> = {}) =>
    outage('agent.reachable', { reachableAt, ...data });

  it('is told with the agent, when it began and the first line of the error', () => {
    expect(noticeFor(unreachable(), undefined)).toEqual({
      kind: 'unreachable',
      title: 'Agent 连不上 API：claude-coder',
      body: `从 2026-12-02 21:25 起连不上它的 API，Run 和侦察都在原地等它恢复，不消耗重试和重做次数。报错：${BLOCKED}`,
      runId: null,
      about: 'master',
    });
    // From a scout alike; a long error is cut, none is left out.
    expect(noticeFor(unreachable({ scope: 'scout' }), undefined)?.title).toBe(
      'Agent 连不上 API：claude-coder',
    );
    expect(noticeFor(unreachable({ error: 'x'.repeat(300) }), undefined)?.body).toMatch(
      new RegExp(`。报错：${'x'.repeat(200)}…$`),
    );
    expect(noticeFor(unreachable({ error: null }), undefined)?.body).toBe(
      '从 2026-12-02 21:25 起连不上它的 API，Run 和侦察都在原地等它恢复，不消耗重试和重做次数。',
    );
    expect(
      noticeFor(unreachable({ since: undefined, agentId: undefined }), undefined),
    ).toMatchObject({
      title: 'Agent 连不上 API',
      body: expect.stringMatching(/^连不上它的 API，/),
    });
  });

  it('is told once more when it is over, with how long it lasted', () => {
    expect(noticeFor(reachable(), undefined)).toEqual({
      kind: 'unreachable',
      title: 'Agent 又连上了 API：claude-coder',
      body: '从 2026-12-02 21:25 到 2026-12-02 23:46，连不上了 2 小时 21 分钟；等着它的 Run 和侦察接着做',
      runId: null,
      about: 'master',
    });
    const lastedFor = (minutes: number) =>
      noticeFor(
        reachable({ reachableAt: new Date(Date.parse(since) + minutes * 60_000).toISOString() }),
        undefined,
      )?.body;
    expect(lastedFor(45)).toMatch(/，连不上了 45 分钟；/);
    expect(lastedFor(120)).toMatch(/，连不上了 2 小时；/);
    expect(noticeFor(reachable({ since: undefined }), undefined)?.body).toBe(
      '它的 API 又有回应了；等着它的 Run 和侦察接着做',
    );
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(unreachable(), undefined)).toMatchObject({
      kind: 'unreachable',
      title: 'Agent cannot reach its API: claude-coder',
      body: `It has not reached its API since 2026-12-02 21:25; Runs and scouts wait for it in place, using up no retry or attempt. The error: ${BLOCKED}`,
    });
    expect(noticeFor(reachable(), undefined)).toMatchObject({
      kind: 'unreachable',
      title: 'Agent reaches its API again: claude-coder',
      body: 'It could not reach its API from 2026-12-02 21:25 to 2026-12-02 23:46, for 2 hours 21 minutes; the Runs and scouts waiting for it go on',
    });
    const one = noticeFor(
      reachable({ reachableAt: new Date(Date.parse(since) + 61 * 60_000).toISOString() }),
      undefined,
    );
    expect(one?.body).toMatch(/, for 1 hour 1 minute;/);
    const texts = [
      noticeFor(unreachable({ error: null, since: undefined }), undefined),
      noticeFor(reachable({ since: undefined }), undefined),
      one,
    ].map((n) => `${n?.title}\n${n?.body}`);
    texts.push(`${NOTICE_KINDS.unreachable.label}\n${NOTICE_KINDS.unreachable.when}`);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  it('says when it is sent: after 30 minutes, once each way', () => {
    expect(NOTICE_KINDS.unreachable.when).toContain('持续了 30 分钟以上');
    expect(NOTICE_KINDS.unreachable.when).toContain('每次故障只通知这一对');
  });

  it('goes to the webhook like any other notification', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url) });
    const { store, webhook } = h.master;
    store.event(null, 'agent.unreachable', unreachable().data);
    store.event(null, 'agent.reachable', reachable().data);
    await webhook.idle();
    expect(hook.received.map((r) => JSON.parse(r.body))).toEqual([
      expect.objectContaining({
        kind: 'unreachable',
        title: 'Agent 连不上 API：claude-coder',
        runId: null,
        about: 'master',
        eventType: 'agent.unreachable',
      }),
      expect.objectContaining({
        kind: 'unreachable',
        title: 'Agent 又连上了 API：claude-coder',
        eventType: 'agent.reachable',
      }),
    ]);
  });
});

describe('an agent out of quota with work waiting for it', () => {
  afterEach(() => setLang('zh'));
  // In local time, which the notification shows.
  const since = new Date(2026, 11, 2, 21, 25).toISOString();
  const until = new Date(2026, 11, 2, 23, 1).toISOString();
  const restoredAt = new Date(2026, 11, 2, 23, 46).toISOString();
  const quota = (type: string, data: Record<string, unknown>) => ({
    id: 13,
    runId: null,
    ts: new Date(2026, 11, 2, 21, 56).toISOString(),
    type,
    data: { agentId: 'claude-coder', since, ...data },
  });
  const exhausted = (data: Record<string, unknown> = {}) =>
    quota('agent.quota_exhausted', { until, waitingRuns: 2, waitingScouts: 1, ...data });
  const restored = (data: Record<string, unknown> = {}) =>
    quota('agent.quota_restored', { restoredAt, ...data });

  it('is told with the agent and when the quota is expected back, since when and what waits', () => {
    expect(noticeFor(exhausted(), undefined)).toEqual({
      kind: 'quota',
      title: 'Agent claude-coder 额度用尽，工作在等，预计 23:01 恢复',
      body: '从 2026-12-02 21:25 起额度用尽，有 2 个 Run、1 个侦察在等它，没有别的 Agent 接手。它们在原地等，不算出错，不消耗重试和重做次数，额度恢复后自动接着做',
      runId: null,
      about: 'agents',
    });
    // A part that is 0 is left out; a time of another day comes with its date.
    expect(noticeFor(exhausted({ waitingRuns: 0 }), undefined)?.body).toMatch(
      /，有 1 个侦察在等它，/,
    );
    expect(noticeFor(exhausted({ waitingScouts: 0 }), undefined)?.body).toMatch(
      /，有 2 个 Run在等它，/,
    );
    const tomorrow = new Date(2026, 11, 3, 9, 0).toISOString();
    expect(noticeFor(exhausted({ until: tomorrow }), undefined)?.title).toBe(
      'Agent claude-coder 额度用尽，工作在等，预计 12-03 09:00 恢复',
    );
    expect(
      noticeFor(exhausted({ agentId: undefined, until: undefined, since: undefined }), undefined),
    ).toMatchObject({
      title: 'Agent 额度用尽，工作在等',
      body: expect.stringMatching(/^额度用尽，/),
    });
  });

  it('is told once more when it is over, with how long it lasted', () => {
    expect(noticeFor(restored(), undefined)).toEqual({
      kind: 'quota',
      title: 'Agent claude-coder 额度已恢复',
      body: '从 2026-12-02 21:25 到 2026-12-02 23:46，额度用尽了 2 小时 21 分钟；等着它的 Run 和侦察接着做',
      runId: null,
      about: 'agents',
    });
    expect(noticeFor(restored({ since: undefined }), undefined)?.body).toBe(
      '它的额度又能用了；等着它的 Run 和侦察接着做',
    );
  });

  it('leads to the Agents page', () => {
    expect(noticePath(exhausted(), { runId: null, about: 'agents' })).toBe('#/agents');
    const notice = noticeFor(restored(), undefined);
    expect(notice && noticePath(restored(), notice)).toBe('#/agents');
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(exhausted(), undefined)).toMatchObject({
      kind: 'quota',
      title: 'Agent claude-coder is out of quota and work is waiting; expected back at 23:01',
      body: 'It has been out of quota since 2026-12-02 21:25, and 2 Runs and 1 scout are waiting for it, with no other agent to take over. They wait in place, which is no error and uses up no retry or attempt, and go on by themselves once the quota is back',
    });
    expect(noticeFor(exhausted({ waitingRuns: 1, waitingScouts: 0 }), undefined)?.body).toMatch(
      /, and 1 Run is waiting for it,/,
    );
    expect(noticeFor(restored(), undefined)).toMatchObject({
      title: 'Agent claude-coder has its quota back',
      body: 'It was out of quota from 2026-12-02 21:25 to 2026-12-02 23:46, for 2 hours 21 minutes; the Runs and scouts waiting for it go on',
    });
    const texts = [
      noticeFor(exhausted(), undefined),
      noticeFor(exhausted({ waitingRuns: 0, waitingScouts: 0, since: undefined }), undefined),
      noticeFor(restored({ since: undefined }), undefined),
    ].map((n) => `${n?.title}\n${n?.body}`);
    texts.push(`${NOTICE_KINDS.quota.label}\n${NOTICE_KINDS.quota.when}`);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  it('says when it is sent: after 30 minutes with work waiting, once each way', () => {
    expect(NOTICE_KINDS.quota.when).toContain('超过 30 分钟');
    expect(NOTICE_KINDS.quota.when).toContain('每次额度用尽只通知这一对');
    expect(NOTICE_KINDS.quota.when).toContain('没有工作在等它');
  });

  it('goes to the webhook, linked to the Agents page with dashboard_url', async () => {
    const hook = await startHook();
    h = await harness({
      config: `dashboard_url: https://ares.example.com\n${webhookYaml(hook.url)}`,
    });
    const { store, webhook } = h.master;
    store.event(null, 'agent.quota_exhausted', exhausted().data);
    store.event(null, 'agent.quota_restored', restored().data);
    await webhook.idle();
    const link = 'https://ares.example.com/#/agents';
    expect(hook.received.map((r) => JSON.parse(r.body))).toEqual([
      expect.objectContaining({
        kind: 'quota',
        // Recorded now: the day comes with the time.
        title: 'Agent claude-coder 额度用尽，工作在等，预计 12-02 23:01 恢复',
        runId: null,
        about: 'agents',
        eventType: 'agent.quota_exhausted',
        url: link,
      }),
      expect.objectContaining({
        kind: 'quota',
        title: 'Agent claude-coder 额度已恢复',
        eventType: 'agent.quota_restored',
        url: link,
      }),
    ]);
  });
});

describe('a target branch broken by itself', () => {
  afterEach(() => setLang('zh'));
  const COMMIT = 'abc12345def67890';
  // In local time, which the notification shows.
  const brokenAt = new Date(2026, 11, 2, 21, 25).toISOString();
  const fixedAt = new Date(2026, 11, 2, 23, 46).toISOString();
  const OUTPUT = [
    '> demo@1.0.0 test',
    '> vitest run',
    '',
    '\u001b[31m FAIL \u001b[39m test/a.test.ts > adds',
    'AssertionError: expected 3 to be 4',
    ' Test Files  1 failed (1)',
    '   Duration  1.2s',
    '',
  ].join('\n');
  const target = (type: string, data: Record<string, unknown>, ts = brokenAt) => ({
    id: 14,
    runId: null,
    ts,
    type,
    data: { repo: 'demo', ...data },
  });
  const broken = (data: Record<string, unknown> = {}) =>
    target('repo.target_broken', {
      commit: COMMIT,
      phase: 'verify',
      command: 'npm test',
      outputTail: OUTPUT,
      ...data,
    });
  const fixed = (data: Record<string, unknown> = {}) =>
    target(
      'repo.target_fixed',
      { commit: 'fedcba9876543210', brokenAt, waiting: 2, ...data },
      fixedAt,
    );

  it('is told with the repo, the commit, the command and a line of its output', () => {
    expect(noticeFor(broken(), undefined)).toEqual({
      kind: 'target',
      title: '目标分支坏了：demo',
      body: 'demo 的目标分支在提交 abc12345 上本身就坏了：检查命令 `npm test` 在干净的工作目录里重跑也失败，不是 Run 的改动弄坏的。修好之前，这个仓库的 Run 停下来等它修好，不算失败，也不消耗重做次数。Master 会建一条修复需求交给 Agent 去修，它的 Run 不用等，排在最前。目标分支前进后，Master 会在新提交上再跑这条命令，通过了再通知你，等着的 Run 随后自动接着做。输出里写着：AssertionError: expected 3 to be 4',
      runId: null,
      about: 'repos',
    });
    // A setup command; output with no line naming a failure gives its last line; none, nothing.
    expect(
      noticeFor(broken({ phase: 'setup', command: 'npm ci', outputTail: 'a\nlast\n\n' }), undefined)
        ?.body,
    ).toMatch(/：准备命令 `npm ci` 在干净的.*。输出里写着：last$/);
    expect(noticeFor(broken({ outputTail: '' }), undefined)?.body).toMatch(
      /通过了再通知你，等着的 Run 随后自动接着做。$/,
    );
    expect(noticeFor(broken({ outputTail: `${'x'.repeat(300)}\n` }), undefined)?.body).toMatch(
      new RegExp(`输出里写着：${'x'.repeat(200)}…$`),
    );
    // What a field missing leaves.
    expect(
      noticeFor(
        target('repo.target_broken', { repo: undefined, phase: 'verify', outputTail: '' }),
        undefined,
      ),
    ).toMatchObject({
      title: '目标分支坏了',
      body: expect.stringMatching(/^目标分支本身就坏了：一条检查命令在干净的工作目录里重跑也失败/),
    });
  });

  it('quotes the line that says what failed before a summary that only counts failures', () => {
    const quoted = (outputTail: string) =>
      noticeFor(broken({ outputTail }), undefined)?.body.split('输出里写着：')[1];
    // The error after the FAIL line, though a summary comes after both.
    expect(quoted(OUTPUT)).toBe('AssertionError: expected 3 to be 4');
    // A FAIL line in capitals, a failed test's mark, npm's ERR! and a panic say what failed; the
    // last of them is quoted.
    expect(quoted(' FAIL  test/a.test.ts > adds\n Tests  1 failed (1)\n')).toBe(
      'FAIL  test/a.test.ts > adds',
    );
    expect(quoted(' ✗ adds two numbers\nTests: 1 failed, 3 passed\n')).toBe('✗ adds two numbers');
    expect(quoted('npm ERR! code ELIFECYCLE\n1 failure\n')).toBe('npm ERR! code ELIFECYCLE');
    expect(quoted('panic: runtime error\ngoroutine 1 [running]:\nexit status 2\n')).toBe(
      'panic: runtime error',
    );
    // With none of those, the last line counting failures, in whatever case; then the last line.
    expect(quoted('ran 4 tests\nTests: 1 failed, 3 passed\nDone in 2s\n')).toBe(
      'Tests: 1 failed, 3 passed',
    );
    expect(quoted('2 Failures\nsee above\n')).toBe('2 Failures');
    expect(quoted('compiling\nexited with 1\n')).toBe('exited with 1');
  });

  it('is not told again for another command failing before it is fixed', () => {
    expect(noticeFor(broken({ command: 'npm run lint', repeated: true }), undefined)).toBeNull();
  });

  it('is told once more when it is fixed, with how long it was broken and the Runs that go on', () => {
    expect(noticeFor(fixed(), undefined)).toEqual({
      kind: 'target',
      title: '目标分支又好了：demo',
      body: '从 2026-12-02 21:25 到 2026-12-02 23:46，目标分支坏了 2 小时 21 分钟；在新提交 fedcba98 上，弄坏它的那条命令又通过了，等着它修好的 2 个 Run 自动接着做',
      runId: null,
      about: 'repos',
    });
    expect(noticeFor(fixed({ waiting: 0 }), undefined)?.body).toMatch(
      /又通过了，没有 Run 在等它修好$/,
    );
    // An event recorded before Runs were counted, or a count of another type: no number.
    for (const waiting of [undefined, -1, 1.5, '2']) {
      expect(
        noticeFor(fixed({ brokenAt: undefined, commit: undefined, waiting }), undefined)?.body,
      ).toBe('在新提交上，弄坏它的那条命令又通过了，等着它修好的 Run 自动接着做');
    }
  });

  it('leads to the Repos page', () => {
    for (const event of [broken(), fixed()]) {
      const notice = noticeFor(event, undefined);
      expect(notice && noticePath(event, notice)).toBe('#/repos');
    }
  });

  describe('by its CI on the code host (phase ci)', () => {
    const CI_OUTPUT = 'build: FAILURE https://ci.example/1\ntest: FAILURE https://ci.example/2';
    const ciBroken = (data: Record<string, unknown> = {}) =>
      broken({ phase: 'ci', command: 'build、test', outputTail: CI_OUTPUT, ...data });

    const CHECKS = [
      { name: 'build', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' },
      { name: 'test', url: 'https://github.com/me/demo/runs/2', conclusion: 'FAILURE' },
    ];
    const onGitHub = (data: Record<string, unknown> = {}) =>
      ciBroken({ platform: 'github', checks: CHECKS, ...data });

    it('is titled and opened as its CI failing on the platform, with the checks linked', () => {
      expect(noticeFor(onGitHub(), undefined)).toEqual({
        kind: 'target',
        title: '目标分支在 GitHub 上的 CI 没通过：demo',
        body: 'demo 的目标分支在 GitHub 上的 CI 没通过：build、test（提交 abc12345）。去 GitHub 上看失败的检查：build（https://github.com/me/demo/runs/1）、test（https://github.com/me/demo/runs/2）。修好之前，这个仓库的 Run 停下来等它修好，不算失败，也不消耗重做次数。Master 会建一条修复需求交给 Agent 去修，它的 Run 不用等，排在最前。GitHub 上的 CI 在目标分支更新的提交上通过后，Master 再通知你，等着的 Run 随后自动接着做。',
        runId: null,
        about: 'repos',
      });
      const body = noticeFor(onGitHub(), undefined)?.body ?? '';
      // No command of this machine to run.
      expect(body).not.toMatch(/重跑|再跑这条命令|准备命令|检查命令/);
      expect(noticeFor(onGitHub({ repeated: true }), undefined)).toBeNull();
      expect(noticeFor(fixed({ phase: 'ci', platform: 'github' }), undefined)?.body).toBe(
        '从 2026-12-02 21:25 到 2026-12-02 23:46，目标分支坏了 2 小时 21 分钟；GitHub 上的 CI 在新提交 fedcba98 上通过了，等着它修好的 2 个 Run 自动接着做',
      );
    });

    it('names GitLab for a pipeline that failed there', () => {
      const lab = noticeFor(
        ciBroken({
          platform: 'gitlab',
          checks: [
            { name: 'test', url: 'https://gitlab.com/me/demo/-/jobs/9', conclusion: 'failed' },
          ],
        }),
        undefined,
      );
      expect(lab?.title).toBe('目标分支在 GitLab 上的 CI 没通过：demo');
      expect(lab?.body).toContain(
        '去 GitLab 上看失败的检查：test（https://gitlab.com/me/demo/-/jobs/9）。',
      );
      expect(noticeFor(fixed({ phase: 'ci', platform: 'gitlab' }), undefined)?.body).toContain(
        'GitLab 上的 CI 在新提交 fedcba98 上通过了',
      );
    });

    it('links only web pages, a few of them, and says how many more', () => {
      const many = Array.from({ length: 8 }, (_, i) => ({
        name: `job-${i}`,
        url: `https://ci.example/${i}`,
        conclusion: 'FAILURE',
      }));
      const unlinked = [
        { name: 'lint', url: null, conclusion: 'FAILURE' },
        { name: 'evil', url: 'javascript:alert(1)', conclusion: 'FAILURE' },
      ];
      const body = noticeFor(onGitHub({ checks: [...unlinked, ...many] }), undefined)?.body ?? '';
      expect(body).toContain('job-4（https://ci.example/4），还有 3 个。');
      expect(body).not.toContain('job-5（');
      expect(body).not.toContain('javascript:');
      expect(body).not.toContain('lint（');
      // No link at all: no sentence of links.
      expect(noticeFor(onGitHub({ checks: unlinked }), undefined)?.body).not.toContain('去 GitHub');
    });

    it('says the code host for an event recorded before the platform and checks were kept', () => {
      expect(noticeFor(ciBroken(), undefined)).toMatchObject({
        title: '目标分支在平台上的 CI 没通过：demo',
        body: expect.stringMatching(
          /^demo 的目标分支在平台上的 CI 没通过：build、test（提交 abc12345）。修好之前/,
        ),
      });
      expect(noticeFor(fixed({ phase: 'ci' }), undefined)?.body).toContain(
        '平台上的 CI 在新提交 fedcba98 上通过了',
      );
    });

    it('is told in English without Chinese nor a rerun in a clean worktree', () => {
      setLang('en');
      const notice = noticeFor(onGitHub({ command: 'build, test' }), undefined);
      expect(notice?.title).toBe('Target branch CI failed on GitHub: demo');
      expect(notice?.body).toBe(
        "The CI on GitHub failed for the target branch of demo: build, test (commit abc12345). See the failed checks on GitHub: build (https://github.com/me/demo/runs/1), test (https://github.com/me/demo/runs/2). Until it is fixed, the repo's Runs stop and wait for it, neither failing nor using up their redos. The Master files a requirement for an agent to fix it, whose Run waits for nothing and goes first. Once the CI on GitHub passes on a newer commit of the branch, the Master tells you, and the waiting Runs then go on by themselves.",
      );
      const fixedBody = noticeFor(
        fixed({ phase: 'ci', platform: 'github', brokenAt: undefined }),
        undefined,
      )?.body;
      expect(fixedBody).toBe(
        'The CI on GitHub passes on its new commit fedcba98, and the 2 Runs that waited for the fix go on by themselves',
      );
      const old = noticeFor(ciBroken({ command: 'build, test' }), undefined);
      expect(old?.title).toBe('Target branch CI failed on the code host: demo');
      const many = Array.from({ length: 7 }, (_, i) => ({
        name: `job-${i}`,
        url: `https://ci.example/${i}`,
        conclusion: 'FAILURE',
      }));
      const more = noticeFor(onGitHub({ checks: many }), undefined)?.body;
      expect(more).toContain('job-4 (https://ci.example/4), and 2 more.');
      for (const text of [notice?.title, notice?.body, fixedBody, old?.title, old?.body, more]) {
        expect(text).not.toMatch(/\p{Script=Han}/u);
        expect(text).not.toMatch(/clean worktree|runs the command again/);
      }
      expect(NOTICE_KINDS.target.when).toContain('watch_ci');
      expect(NOTICE_KINDS.target.when).toContain('Target branch CI failed on GitHub');
    });
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(broken(), undefined)).toMatchObject({
      title: 'Target branch broken: demo',
      body: "The target branch of demo is broken by itself on commit abc12345: the verify command `npm test` fails as well when run again in a clean worktree, so no Run's changes broke it. Until it is fixed, the repo's Runs stop and wait for it, neither failing nor using up their redos. The Master files a requirement for an agent to fix it, whose Run waits for nothing and goes first. Once the branch moves on, the Master runs the command again on the new commit and tells you when it passes, and the waiting Runs then go on by themselves. Its output says: AssertionError: expected 3 to be 4",
    });
    expect(noticeFor(fixed(), undefined)).toMatchObject({
      title: 'Target branch fixed: demo',
      body: 'It was broken from 2026-12-02 21:25 to 2026-12-02 23:46, for 2 hours 21 minutes; the command that broke it passes again on its new commit fedcba98, and the 2 Runs that waited for the fix go on by themselves',
    });
    const texts = [
      noticeFor(broken(), undefined),
      noticeFor(broken({ phase: 'setup', command: undefined, outputTail: '' }), undefined),
      noticeFor(target('repo.target_broken', { repo: undefined }), undefined),
      noticeFor(fixed({ brokenAt: undefined }), undefined),
      noticeFor(fixed({ commit: undefined, repo: undefined }), undefined),
      noticeFor(fixed({ waiting: 0 }), undefined),
      noticeFor(fixed({ waiting: undefined }), undefined),
    ].map((n) => `${n?.title}\n${n?.body}`);
    texts.push(`${NOTICE_KINDS.target.label}\n${NOTICE_KINDS.target.when}`);
    for (const text of texts) expect(text).not.toMatch(/\p{Script=Han}/u);
    expect(noticeFor(fixed({ brokenAt: undefined, waiting: 1 }), undefined)?.body).toBe(
      'The command that broke it passes again on its new commit fedcba98, and the Run that waited for the fix goes on by itself',
    );
    expect(noticeFor(fixed({ waiting: 0 }), undefined)?.body).toMatch(
      /passes again on its new commit fedcba98, and no Run was waiting for the fix$/,
    );
    expect(noticeFor(fixed({ waiting: undefined }), undefined)?.body).toMatch(
      /, and the Runs that waited for the fix go on by themselves$/,
    );
  });

  it('says when it is sent: once each way, not again before it is fixed', () => {
    expect(NOTICE_KINDS.target.when).toContain('目标分支又好了');
    expect(NOTICE_KINDS.target.when).toContain('坏了、修好每次各只通知一次');
    // The requirement to fix it, when it waits for a human; not when closed.
    expect(NOTICE_KINDS.target.when).toContain('修复目标分支的需求等你采纳');
    expect(NOTICE_KINDS.target.when).toContain('因为目标分支被别的方式修好而关掉时不另外通知');
  });

  it('goes to the webhook once each way, linked to the Repos page and masked', async () => {
    const hook = await startHook();
    h = await harness({
      config: `dashboard_url: https://ares.example.com\n${webhookYaml(hook.url)}`,
    });
    const { paths, store, webhook } = h.master;
    const secret = 'sk-target-1a2b3c4d5e';
    writeRepoEnv(paths, h.repo.id, { TOKEN: secret });
    const home = homedir();
    const outputTail = `Error: ${join(home, 'demo', 'a.ts')} leaked ${secret}\n`;
    store.event(null, 'repo.target_broken', broken({ outputTail }).data);
    // Another command failing meanwhile: the same time broken.
    store.event(
      null,
      'repo.target_broken',
      broken({ command: 'npm run lint', repeated: true }).data,
    );
    store.event(null, 'repo.target_fixed', fixed().data);
    await webhook.idle();
    const link = 'https://ares.example.com/#/repos';
    const sent = hook.received.map((r) => JSON.parse(r.body) as WebhookPayload);
    expect(sent).toEqual([
      expect.objectContaining({
        kind: 'target',
        title: '目标分支坏了：demo',
        runId: null,
        about: 'repos',
        eventType: 'repo.target_broken',
        url: link,
      }),
      expect.objectContaining({
        kind: 'target',
        title: '目标分支又好了：demo',
        about: 'repos',
        eventType: 'repo.target_fixed',
        url: link,
      }),
    ]);
    expect(sent[0]?.body).toMatch(
      new RegExp(`输出里写着：Error: ${join('~', 'demo', 'a.ts')} leaked \\*\\*\\*$`),
    );
    expect(sent[0]?.text).toBe(`${sent[0]?.title}\n${sent[0]?.body}\n看板：${link}`);
    for (const r of hook.received) {
      expect(r.body).not.toContain(secret.slice(0, MIN_SECRET_LENGTH));
      expect(r.body).not.toContain(home);
    }
  });
});

describe('a requirement to fix the target branch', () => {
  afterEach(() => setLang('zh'));
  const brokenAt = '2026-12-02T13:25:00.000Z';
  const issue = { number: 7, url: 'https://github.com/me/demo/issues/7' };
  const event = (type: string, data: Record<string, unknown>) => ({
    id: 20,
    runId: null,
    ts: brokenAt,
    type,
    data: {
      repo: 'demo',
      brokenAt,
      commit: 'abc12345def67890',
      phase: 'verify',
      command: 'npm test',
      ...data,
    },
  });
  const filed = (data: Record<string, unknown>) => event('repo.target_repair_filed', data);
  const onGitHub = filed({ source: 'github', issue, auto: false });
  const onGitLab = filed({
    source: 'gitlab',
    issue: { number: 3, url: 'https://gitlab.com/me/demo/-/issues/3' },
    auto: false,
  });
  const local = filed({ source: 'backlog', proposalId: 'proposal-1', auto: false });

  it('is told when it waits for a human: which command fails where, the issue and how to accept it', () => {
    expect(noticeFor(onGitHub, undefined)).toEqual({
      kind: 'target',
      title: '修复目标分支的需求等你采纳：demo',
      body: 'demo 的目标分支在提交 abc12345 上本身就坏了（检查命令 `npm test` 失败），Master 在 GitHub 上开了修复它的 issue #7（https://github.com/me/demo/issues/7）。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你采纳：给它加上 ares1:ready 标签。采纳后它的 Run 排在这个仓库其他 Run 前面，修好后等着的 Run 接着做',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(onGitLab, undefined)?.body).toContain(
      'Master 在 GitLab 上开了修复它的 issue #3（https://gitlab.com/me/demo/-/issues/3）',
    );
    const onGitea = filed({
      source: 'gitea',
      issue: { number: 4, url: 'https://codeberg.org/me/demo/issues/4' },
      auto: false,
    });
    expect(noticeFor(onGitea, undefined)?.body).toContain(
      'Master 在 Gitea 上开了修复它的 issue #4（https://codeberg.org/me/demo/issues/4）',
    );
    expect(noticeFor(local, undefined)).toEqual({
      kind: 'target',
      title: '修复目标分支的需求等你采纳：demo',
      body: 'demo 的目标分支在提交 abc12345 上本身就坏了（检查命令 `npm test` 失败），Master 在本地提案池里建了修复它的提案。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你在看板「需求」页采纳它。采纳后它的 Run 排在这个仓库其他 Run 前面，修好后等着的 Run 接着做',
      runId: null,
      about: 'issues',
    });
    expect(
      noticeFor(
        filed({ source: 'backlog', proposalId: 'p', auto: false, phase: 'setup' }),
        undefined,
      )?.body,
    ).toContain('（准备命令 `npm test` 失败）');
  });

  it('opens with the CI failing on the platform and links the checks, for a branch broken by its CI', () => {
    const checks = [
      { name: 'build', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' },
      { name: 'test', url: null, conclusion: 'FAILURE' },
    ];
    const ci = (data: Record<string, unknown> = {}) =>
      filed({
        source: 'github',
        issue,
        auto: false,
        phase: 'ci',
        command: 'build、test',
        platform: 'github',
        checks,
        ...data,
      });
    expect(noticeFor(ci(), undefined)).toEqual({
      kind: 'target',
      title: '修复目标分支的需求等你采纳：demo',
      body: 'demo 的目标分支在 GitHub 上的 CI 没通过：build、test（提交 abc12345）。去 GitHub 上看失败的检查：build（https://github.com/me/demo/runs/1）。Master 在 GitHub 上开了修复它的 issue #7（https://github.com/me/demo/issues/7）。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你采纳：给它加上 ares1:ready 标签。采纳后它的 Run 排在这个仓库其他 Run 前面，修好后等着的 Run 接着做',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(ci(), undefined)?.body).not.toMatch(/准备命令|检查命令/);
    // Recorded before the platform and checks were kept: the code host, no links.
    expect(noticeFor(ci({ platform: undefined, checks: undefined }), undefined)?.body).toMatch(
      /^demo 的目标分支在平台上的 CI 没通过：build、test（提交 abc12345）。Master 在/,
    );
    setLang('en');
    const body = noticeFor(ci({ command: 'build, test' }), undefined)?.body ?? '';
    expect(body).toBe(
      "The CI on GitHub failed for the target branch of demo: build, test (commit abc12345). See the failed checks on GitHub: build (https://github.com/me/demo/runs/1). The Master opened issue #7 on GitHub to fix it (https://github.com/me/demo/issues/7). The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you: label it ares1:ready to accept it. Once accepted, its Run goes before the repo's other Runs, and the waiting Runs go on once it is fixed",
    );
    expect(body).not.toMatch(/\p{Script=Han}/u);
  });

  it('is not told when accepted at once, closed, or recorded without its fields', () => {
    expect(noticeFor(filed({ source: 'github', issue, auto: true }), undefined)).toBeNull();
    expect(
      noticeFor(filed({ source: 'backlog', proposalId: 'proposal-1', auto: true }), undefined),
    ).toBeNull();
    expect(noticeFor(filed({ source: 'github', auto: false }), undefined)).toBeNull();
    expect(
      noticeFor(event('repo.target_repair_closed', { issue, runId: 'run-1' }), undefined),
    ).toBeNull();
    expect(
      noticeFor(event('repo.target_repair_closed', { proposalId: 'proposal-1' }), undefined),
    ).toBeNull();
  });

  it('leads to the proposal on the Issues page, or to the Issues page for an issue', () => {
    for (const [e, path] of [
      [local, '#/issues/proposals/proposal-1'],
      [onGitHub, '#/issues'],
      [onGitLab, '#/issues'],
    ] as const) {
      const notice = noticeFor(e, undefined);
      expect(notice && noticePath(e, notice)).toBe(path);
    }
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(onGitHub, undefined)).toMatchObject({
      title: 'Requirement to fix the target branch waits for you: demo',
      body: "The target branch of demo is broken by itself on commit abc12345 (the verify command `npm test` fails), so the Master opened issue #7 on GitHub to fix it (https://github.com/me/demo/issues/7). The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you: label it ares1:ready to accept it. Once accepted, its Run goes before the repo's other Runs, and the waiting Runs go on once it is fixed",
    });
    expect(noticeFor(local, undefined)?.body).toBe(
      "The target branch of demo is broken by itself on commit abc12345 (the verify command `npm test` fails), so the Master filed a local proposal to fix it. The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you to accept it on the dashboard's Issues page. Once accepted, its Run goes before the repo's other Runs, and the waiting Runs go on once it is fixed",
    );
    for (const e of [onGitHub, onGitLab, local]) {
      const n = noticeFor(e, undefined);
      expect(`${n?.title}\n${n?.body}`).not.toMatch(/\p{Script=Han}/u);
    }
  });

  it('goes to the webhook only while it waits for a human, linked to the proposal', async () => {
    const hook = await startHook();
    h = await harness({
      config: `dashboard_url: https://ares.example.com\n${webhookYaml(hook.url)}`,
    });
    const { store, webhook } = h.master;
    store.event(
      null,
      'repo.target_repair_filed',
      filed({ source: 'github', issue, auto: true }).data,
    );
    store.event(null, 'repo.target_repair_filed', local.data);
    store.event(null, 'repo.target_repair_closed', event('x', { proposalId: 'proposal-1' }).data);
    await webhook.idle();
    const sent = hook.received.map((r) => JSON.parse(r.body) as WebhookPayload);
    expect(sent).toEqual([
      expect.objectContaining({
        kind: 'target',
        title: '修复目标分支的需求等你采纳：demo',
        about: 'issues',
        eventType: 'repo.target_repair_filed',
        url: 'https://ares.example.com/#/issues/proposals/proposal-1',
      }),
    ]);
  });
});

describe('the target branch cannot take the commits on GitHub', () => {
  afterEach(() => setLang('zh'));
  const ev = (type: string, data: Record<string, unknown>) => ({
    id: 8,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    data: { repo: 'demo', branch: 'main', ...data },
  });
  const diverged = ev('github.diverged', { local: 'aaaaaaaa1111', remote: 'bbbbbbbb2222' });
  const blocked = ev('github.pull_blocked', {
    reason: 'dirty',
    worktree: '/w/demo',
    status: ' M a.ts',
  });

  it('notifies a divergence the first time and a refused fast-forward, not a pull', () => {
    expect(noticeFor(diverged, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取 GitHub 上的新提交：demo',
      body: 'main 和 GitHub 上的已经分叉（本地 aaaaaaa，GitHub bbbbbbb），要你手动合并后推送；在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
      runId: null,
      about: 'issues',
    });
    // The same divergence again, after a Run merged or more was pushed.
    expect(noticeFor({ ...diverged, data: { ...diverged.data, repeated: true } }, undefined)).toBe(
      null,
    );
    expect(noticeFor(blocked, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取 GitHub 上的新提交：demo',
      body: 'main 检出在 /w/demo 有未提交的改动，不能快进到 GitHub 上的新提交；提交或丢弃这些改动后，下一轮检查会自动拉取',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(ev('github.pulled', { from: 'a', to: 'b' }), undefined)).toBeNull();
    // Without the data it still says something.
    expect(noticeFor(ev('github.diverged', { repo: null, branch: null }), undefined)?.title).toBe(
      '没能拉取 GitHub 上的新提交',
    );
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const texts = [diverged, blocked].map((e) => {
      const notice = noticeFor(e, undefined);
      return `${notice?.title}\n${notice?.body}`;
    });
    expect(texts).toEqual([
      "Could not pull new commits from GitHub: demo\nmain has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb); merge the two by hand and push. Until then the Master pushes nothing and the issues of completed Runs stay open",
      'Could not pull new commits from GitHub: demo\nmain is checked out in /w/demo with uncommitted changes, so it cannot be fast-forwarded to the new commits on GitHub; once they are committed or discarded, the next check pulls by itself',
    ]);
    for (const text of [...texts, NOTICE_KINDS.pull.when]) expect(text).not.toMatch(/[一-鿿]/);
  });

  const pair = { local: 'aaaaaaaa1111', remote: 'bbbbbbbb2222' };
  const conflict = ev('github.diverged', { ...pair, conflict: true, files: ['a.ts', 'b.ts'] });
  const failed = ev('github.diverged', {
    ...pair,
    failed: { command: 'npm test', kind: 'verify', exitCode: 1, timedOut: false },
    log: '/h/data/logs/github-merge-demo.log',
  });
  const missing = ev('github.diverged', {
    ...pair,
    failed: { command: 'npm ci', kind: 'setup', missing: 'npm' },
  });

  it("says whether the Master's merge of a divergence conflicted or failed the checks", () => {
    const body = (e: typeof diverged) => noticeFor(e, undefined)?.body;
    expect(body(conflict)).toBe(
      'main 和 GitHub 上的已经分叉（本地 aaaaaaa，GitHub bbbbbbb），自动合并有冲突（a.ts、b.ts），要你手动合并后推送；在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
    );
    expect(body(failed)).toBe(
      'main 和 GitHub 上的已经分叉（本地 aaaaaaa，GitHub bbbbbbb），自动合并后检查命令 `npm test` 没通过（退出码 1），要你手动合并后推送；在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
    );
    expect(body(missing)).toBe(
      'main 和 GitHub 上的已经分叉（本地 aaaaaaa，GitHub bbbbbbb），自动合并后要运行的准备命令 `npm ci` 在运行环境里找不到 npm；装好后下一轮检查会自动再合并，在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
    );
    for (const e of [conflict, failed, missing]) {
      expect(noticeFor({ ...e, data: { ...e.data, repeated: true } }, undefined)).toBeNull();
    }
    // A divergence the Master merged by itself is nobody's business.
    const merged = ev('github.merged_remote', { ...pair, merge: 'cccccccc3333' });
    expect(noticeFor(merged, undefined)).toBeNull();

    setLang('en');
    const texts = [conflict, failed, missing].map((e) => body(e) ?? '');
    expect(texts).toEqual([
      "main has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb), and the Master's merge conflicts in a.ts, b.ts. Merge the two by hand and push; until then the Master pushes nothing and the issues of completed Runs stay open",
      "main has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb), and the verify command `npm test` failed on the Master's merge (exit code 1). Merge the two by hand and push; until then the Master pushes nothing and the issues of completed Runs stay open",
      "main has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb), and the setup command `npm ci` to run on the Master's merge cannot find npm. Once it is installed, the next check merges by itself; until then the Master pushes nothing and the issues of completed Runs stay open",
    ]);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  it('says a divergence was handed to a Run, and opens that Run', () => {
    const handed = (e: typeof diverged) => ({ ...e, data: { ...e.data, runId: 'run-m1' } });
    const notice = noticeFor(handed(conflict), undefined);
    expect(notice).toEqual({
      kind: 'pull',
      title: '没能拉取 GitHub 上的新提交：demo',
      body: 'main 和 GitHub 上的已经分叉（本地 aaaaaaa，GitHub bbbbbbb），自动合并有冲突（a.ts、b.ts）；已交给 Run run-m1 处理：编码 Agent 合并两边，评审并合并后自动推送。在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
      runId: 'run-m1',
      about: 'run',
    });
    expect(noticeFor(handed(failed), undefined)?.body).toContain(
      '自动合并后检查命令 `npm test` 没通过（退出码 1）；已交给 Run run-m1 处理',
    );
    // Told once per Run.
    const again = handed(conflict);
    expect(noticeFor({ ...again, data: { ...again.data, repeated: true } }, undefined)).toBeNull();
    // The Run's creation is told by the divergence recorded with it.
    const created = ev('github.diverged_run', { ...pair, runId: 'run-m1' });
    expect(noticeFor(created, undefined)).toBeNull();

    setLang('en');
    const texts = [handed(conflict), handed(failed)].map((e) => noticeFor(e, undefined)?.body);
    expect(texts).toEqual([
      "main has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb), and the Master's merge conflicts in a.ts, b.ts. Run run-m1 takes it over: its coding agent merges the two, and once reviewed and merged it is pushed by itself; until then the Master pushes nothing and the issues of completed Runs stay open",
      "main has diverged from GitHub's (local aaaaaaa, GitHub bbbbbbb), and the verify command `npm test` failed on the Master's merge (exit code 1). Run run-m1 takes it over: its coding agent merges the two, and once reviewed and merged it is pushed by itself; until then the Master pushes nothing and the issues of completed Runs stay open",
    ]);
    for (const text of [...texts, NOTICE_KINDS.pull.when]) expect(text).not.toMatch(/[一-鿿]/);
  });
});

describe("the code host of GitLab's events", () => {
  afterEach(() => setLang('zh'));
  // The GitLab bridge records the same github.* events, with platform: 'gitlab'.
  const ev = (type: string, data: Record<string, unknown>) => ({
    id: 9,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    data: { repo: 'demo', branch: 'main', platform: 'gitlab', ...data },
  });
  const pair = { local: 'aaaaaaaa1111', remote: 'bbbbbbbb2222' };
  const error = ev('github.error', { message: 'glab: 401 Unauthorized' });
  const diverged = ev('github.diverged', pair);
  const conflict = ev('github.diverged', { ...pair, conflict: true, files: ['a.ts'] });
  const handed = ev('github.diverged', { ...pair, conflict: true, files: ['a.ts'], runId: 'r1' });
  const blocked = ev('github.pull_blocked', { reason: 'dirty', worktree: '/w/demo' });

  it('names GitLab in the title and the body, of the same kinds as for GitHub', () => {
    expect(noticeFor(error, undefined)).toEqual({
      kind: 'github',
      title: 'GitLab 访问失败',
      body: 'glab: 401 Unauthorized',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(diverged, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取 GitLab 上的新提交：demo',
      body: 'main 和 GitLab 上的已经分叉（本地 aaaaaaa，GitLab bbbbbbb），要你手动合并后推送；在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(handed, undefined)).toMatchObject({
      kind: 'pull',
      title: '没能拉取 GitLab 上的新提交：demo',
      runId: 'r1',
      about: 'run',
    });
    expect(noticeFor(blocked, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取 GitLab 上的新提交：demo',
      body: 'main 检出在 /w/demo 有未提交的改动，不能快进到 GitLab 上的新提交；提交或丢弃这些改动后，下一轮检查会自动拉取',
      runId: null,
      about: 'issues',
    });
    for (const e of [error, diverged, conflict, handed, blocked]) {
      const notice = noticeFor(e, undefined);
      expect(`${notice?.title}\n${notice?.body}`, e.type).not.toContain('GitHub');
    }
    // What is not told for GitHub is not told for GitLab either.
    expect(noticeFor(ev('github.pulled', { from: 'a', to: 'b' }), undefined)).toBeNull();
    expect(noticeFor(ev('github.merged_remote', { ...pair, merge: 'c' }), undefined)).toBeNull();
    expect(noticeFor({ ...diverged, data: { ...diverged.data, repeated: true } }, undefined)).toBe(
      null,
    );
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const notices = [error, diverged, conflict, handed, blocked].map((e) =>
      noticeFor(e, undefined),
    );
    expect(notices.map((n) => n?.title)).toEqual([
      'GitLab access failed',
      'Could not pull new commits from GitLab: demo',
      'Could not pull new commits from GitLab: demo',
      'Could not pull new commits from GitLab: demo',
      'Could not pull new commits from GitLab: demo',
    ]);
    expect(notices[2]?.body).toBe(
      "main has diverged from GitLab's (local aaaaaaa, GitLab bbbbbbb), and the Master's merge conflicts in a.ts. Merge the two by hand and push; until then the Master pushes nothing and the issues of completed Runs stay open",
    );
    for (const notice of notices) {
      const text = `${notice?.title}\n${notice?.body}`;
      expect(text).not.toContain('GitHub');
      expect(text).not.toMatch(/[一-鿿]/);
    }
    expect(NOTICE_KINDS.github.when).toContain('GitLab');
    expect(NOTICE_KINDS.github.when).not.toMatch(/[一-鿿]/);
  });
});

describe("the git remote of a local backlog repo's events", () => {
  afterEach(() => setLang('zh'));
  // A repo of the local backlog with push: true records the same github.* events, with
  // platform: 'git' and the name of its git remote.
  const ev = (type: string, data: Record<string, unknown>) => ({
    id: 10,
    runId: null,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    data: { repo: 'demo', branch: 'main', platform: 'git', remoteName: 'origin', ...data },
  });
  const pair = { local: 'aaaaaaaa1111', remote: 'bbbbbbbb2222' };
  const pushed = ev('github.pushed', { head: 'cccccccc3333' });
  const pulled = ev('github.pulled', { from: 'a', to: 'b' });
  const blocked = ev('github.pull_blocked', { reason: 'dirty', worktree: '/w/demo' });
  const diverged = ev('github.diverged', pair);
  const error = ev('github.error', {
    message: '推送 main 到远端 origin 失败：Permission denied (publickey).\nfatal: Could not read',
  });
  const again = <E extends { data: Record<string, unknown> }>(e: E): E => ({
    ...e,
    data: { ...e.data, repeated: true },
  });

  it('names the remote repository, not a code host, and tells each failure in a row once', () => {
    // A push or a pull goes by itself.
    expect(noticeFor(pushed, undefined)).toBeNull();
    expect(noticeFor(pulled, undefined)).toBeNull();
    expect(noticeFor(blocked, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取远端仓库上的新提交：demo',
      body: 'main 检出在 /w/demo 有未提交的改动，不能快进到远端仓库 origin 上的新提交；提交或丢弃这些改动后，下一轮检查会自动拉取',
      runId: null,
      about: 'issues',
    });
    // No issue to keep open, and nothing merges it by itself yet.
    expect(noticeFor(diverged, undefined)).toEqual({
      kind: 'pull',
      title: '没能拉取远端仓库上的新提交：demo',
      body: 'main 和远端仓库 origin 上的已经分叉（本地 aaaaaaa，origin bbbbbbb），要你手动合并后推送；在此之前不推送',
      runId: null,
      about: 'issues',
    });
    expect(noticeFor(again(diverged), undefined)).toBeNull();
    // The title names the repo whose remote failed; the body is the error's first line.
    expect(noticeFor(error, undefined)).toEqual({
      kind: 'github',
      title: '远端仓库访问失败：demo',
      body: '推送 main 到远端 origin 失败：Permission denied (publickey).',
      runId: null,
      about: 'issues',
    });
    // The same repo failing again in a row: told the first time only.
    expect(noticeFor(again(error), undefined)).toBeNull();
    for (const e of [blocked, diverged, error]) {
      const notice = noticeFor(e, undefined);
      const text = `${notice?.title}\n${notice?.body}`;
      expect(text, e.type).not.toMatch(/GitHub|GitLab|issue/);
    }
    // Without the remote's name it still says something.
    const unnamed = { ...diverged, data: { ...diverged.data, remoteName: undefined } };
    expect(noticeFor(unnamed, undefined)?.body).toBe(
      'main 和远端仓库上的已经分叉（本地 aaaaaaa，远端 bbbbbbb），要你手动合并后推送；在此之前不推送',
    );
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    const english = ev('github.error', {
      message: 'Pushing main to the remote origin failed: Permission denied (publickey).',
    });
    const notices = [blocked, diverged, english].map((e) => noticeFor(e, undefined));
    expect(notices.map((n) => `${n?.title}\n${n?.body}`)).toEqual([
      'Could not pull new commits from the remote repository: demo\nmain is checked out in /w/demo with uncommitted changes, so it cannot be fast-forwarded to the new commits on the remote origin; once they are committed or discarded, the next check pulls by itself',
      'Could not pull new commits from the remote repository: demo\nmain has diverged from the one on the remote origin (local aaaaaaa, origin bbbbbbb); merge the two by hand and push. Until then nothing is pushed',
      'Remote repository access failed: demo\nPushing main to the remote origin failed: Permission denied (publickey).',
    ]);
    expect(noticeFor(again(english), undefined)).toBeNull();
    expect(noticeFor(again(diverged), undefined)).toBeNull();
    const texts = [
      ...notices.map((n) => `${n?.title}\n${n?.body}`),
      NOTICE_KINDS.github.when,
      NOTICE_KINDS.pull.when,
    ];
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
    expect(NOTICE_KINDS.github.when).toContain('Remote repository access failed');
    expect(NOTICE_KINDS.pull.when).toContain(
      'Could not pull new commits from the remote repository',
    );
  });
});

describe('notifications in English', () => {
  afterEach(() => setLang('zh'));

  it('titles notifications and block reasons in the language in use', () => {
    const blocked = {
      id: 1,
      runId: 'run-1',
      ts: '2026-11-19T00:00:00.000Z',
      type: 'run.blocked',
      data: { kind: 'merge_conflict' },
    };
    expect(noticeFor(blocked, 'Add a thing')?.title).toBe('Run 卡住了：合并冲突');
    setLang('en');
    expect(noticeFor(blocked, 'Add a thing')).toMatchObject({
      title: 'Run is stuck: Merge conflict',
      body: 'Add a thing',
    });
    // The shared records follow the language too.
    expect(BLOCK_KIND.budget).toBe('Over budget');
    expect(Object.values(NOTICE_KINDS).every((k) => !/[\u4e00-\u9fff]/.test(k.label))).toBe(true);
    expect(noticeScript('Run is stuck', 'Add a thing')).toContain('with title "Ares.1"');
  });

  it("names a pull request on GitHub and a merge request on GitLab, either when it doesn't know", () => {
    // Not knowing the Run: either code host's.
    expect(BLOCK_KIND.pr_open).toBe('\u7b49 PR/MR \u5408\u5e76');
    expect(blockKindText('pr_open')).toBe('\u7b49 PR/MR \u5408\u5e76');
    expect(blockKindText('pr_open', 'github')).toBe('\u7b49 PR \u5408\u5e76');
    expect(blockKindText('pr_open', 'gitlab')).toBe('\u7b49 MR \u5408\u5e76');
    // Other reasons are the same on every code host.
    expect(blockKindText('budget', 'gitlab')).toBe('\u8d85\u51fa\u9884\u7b97');
    expect(NOTICE_KINDS.failed.when).toContain(
      '\u901a\u8fc7 PR/MR \u4ea4\u4ed8\uff08GitHub \u7684 deliver: pr\u3001GitLab \u7684 deliver: mr\uff09\u65f6 PR/MR \u6ca1\u5408\u5e76\u5c31\u88ab\u5173\u6389',
    );
    setLang('en');
    expect(BLOCK_KIND.pr_open).toBe('Waiting for the PR/MR to merge');
    expect(blockKindText('pr_open', 'github')).toBe('Waiting for the PR to merge');
    expect(blockKindText('pr_open', 'gitlab')).toBe('Waiting for the MR to merge');
    expect(NOTICE_KINDS.failed.when).toContain(
      'its pull request or merge request closed unmerged when the repo delivers through them (deliver: pr on GitHub, deliver: mr on GitLab)',
    );
    expect(NOTICE_KINDS.failed.when).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('names the app, and logs and records a failure in English', async () => {
    h = await harness({ config: 'language: en\nnotify:\n  system: true\n' });
    const store = h.master.store;
    const { calls, execFile } = fakeExecFile(() => enoent('notify-send'));
    const logs: string[] = [];
    const notifier = new SystemNotifier(
      store,
      () => h?.master.config as LoadedConfig,
      makeSystemNotice({ platform: 'linux', execFile }),
      { log: (m) => logs.push(m) },
    );
    notifier.start();
    try {
      store.event(null, 'scout.failed', { ...scoutFailed(3), message: 'A thing' });
    } finally {
      notifier.stop();
    }
    expect(calls[0]?.args).toEqual([
      '--app-name',
      'Ares.1',
      'Scout keeps failing: demo',
      'A thing',
    ]);
    expect(logs).toEqual([
      '[notify] Sending a system notification failed (notify-send): notify-send was not found; on Linux, install libnotify (it provides notify-send). Later failures are not logged until a notification gets through.',
    ]);
    const [failure] = store.listEventsOfType('notify.system_failed', '');
    expect(failure?.data).toEqual({
      command: 'notify-send',
      reason: 'notify-send was not found; on Linux, install libnotify (it provides notify-send)',
    });
    for (const text of [...logs, JSON.stringify(failure?.data)]) {
      expect(text).not.toMatch(/[一-鿿]/);
    }

    const reasonOf = (err: Error, stderr = '') => {
      const results: (NoticeFailure | null)[] = [];
      const fake = fakeExecFile(
        () => err,
        () => stderr,
      );
      makeSystemNotice({ platform: 'darwin', execFile: fake.execFile })('Stuck', 'A thing', (f) =>
        results.push(f),
      );
      return results[0]?.reason;
    };
    expect(reasonOf(exited(1, 'osascript -e …'), 'execution error')).toBe(
      'exit code 1: execution error',
    );
    expect(reasonOf(Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM' }))).toBe(
      'killed after no answer within 10 seconds',
    );
    expect(reasonOf(Object.assign(new Error('x'), { killed: false, signal: 'SIGKILL' }))).toBe(
      'terminated by signal SIGKILL',
    );
    expect(reasonOf(Object.assign(new Error('x'), { killed: true, signal: 'SIGKILL' }))).toBe(
      'terminated by signal SIGKILL',
    );
    expect(reasonOf(enoent('osascript'))).toBe('osascript was not found');
  });

  it('tells how a system notification failed in English', async () => {
    setLang('en');
    const reason = async (err: Error) =>
      (await sendSystemNotice('Test', 'A thing', { platform: 'darwin', execFile: fail(err) }))
        ?.reason;
    expect(await reason(commandFailed('osascript', 'execution error', { code: 1 }))).toBe(
      'exit code 1: execution error',
    );
    expect(await reason(commandFailed('osascript', '', { killed: true, signal: 'SIGTERM' }))).toBe(
      'killed after no answer within 10 seconds',
    );
    expect(await reason(commandFailed('osascript', '', { signal: 'SIGKILL' }))).toBe(
      'terminated by signal SIGKILL',
    );
    expect(await reason(commandFailed('osascript', 'oops', {}))).toBe('failed: oops');
  });

  it('tells a timeout only by the signal the timeout kills with, in both languages', async () => {
    const reason = async (err: Error) =>
      (await sendSystemNotice('Test', 'A thing', { platform: 'darwin', execFile: fail(err) }))
        ?.reason;
    const timedOut = () => commandFailed('osascript', '', { killed: true, signal: 'SIGTERM' });
    const killed = (printed: string) =>
      commandFailed('osascript', printed, { killed: true, signal: 'SIGKILL' });

    expect(await reason(timedOut())).toBe('10 秒内无响应被终止');
    expect(await reason(killed(''))).toBe('被信号 SIGKILL 终止');
    expect(await reason(killed('oops\nmore'))).toBe('被信号 SIGKILL 终止：oops');
    // Killed without a signal: not a timeout either, but a command that ran and failed.
    expect(await reason(commandFailed('osascript', '', { killed: true }))).toBe('运行失败');

    setLang('en');
    const english = [
      await reason(timedOut()),
      await reason(killed('')),
      await reason(killed('oops\nmore')),
      await reason(commandFailed('osascript', '', { killed: true })),
    ];
    expect(english).toEqual([
      'killed after no answer within 10 seconds',
      'terminated by signal SIGKILL',
      'terminated by signal SIGKILL: oops',
      'failed',
    ]);
    for (const text of english) expect(text).not.toMatch(/[一-鿿]/);
  });
});

describe('a system notification whose outcome is wanted (the test notification)', () => {
  it('resolves with how it went, running nothing where the platform has no command', async () => {
    const { calls, execFile } = fakeExecFile();
    expect(sendSystemNotice('标题', '正文', { platform: 'win32', execFile })).toBeNull();
    expect(calls).toEqual([]);
    expect(await sendSystemNotice('标题', '正文', { platform: 'darwin', execFile })).toEqual({
      ok: true,
      file: 'osascript',
      reason: null,
    });
    expect(calls).toEqual([
      {
        file: 'osascript',
        args: ['-e', noticeScript('标题', '正文')],
        timeout: 10_000,
        killSignal: NOTICE_KILL_SIGNAL,
      },
    ]);
  });

  it('says why it failed, without the command line and the texts it carried', async () => {
    const outcome = (err: Error, platform: NodeJS.Platform = 'darwin') =>
      sendSystemNotice('标题', '正文', { platform, execFile: fail(err) });
    expect(
      await outcome(
        commandFailed('osascript', '0:5: execution error: 出错了 (-1728)\n', { code: 1 }),
      ),
    ).toEqual({
      ok: false,
      file: 'osascript',
      reason: '退出码 1：0:5: execution error: 出错了 (-1728)',
    });
    expect(
      (
        await outcome(
          commandFailed('notify-send', '', { killed: true, signal: NOTICE_KILL_SIGNAL }),
          'linux',
        )
      )?.reason,
    ).toBe('10 秒内无响应被终止');
    expect(
      (
        await outcome(
          commandFailed('notify-send', 'oops', { killed: true, signal: 'SIGKILL' }),
          'linux',
        )
      )?.reason,
    ).toBe('被信号 SIGKILL 终止：oops');
    // A command that ran and failed with neither an exit code nor a signal: still no command line.
    expect((await outcome(commandFailed('osascript', '', {})))?.reason).toBe('运行失败');
    expect((await outcome(enoent('notify-send'), 'linux'))?.reason).toContain('libnotify');
    // Not execFile's own wording: as it is.
    expect((await outcome(new Error('参数里有 NUL')))?.reason).toBe('参数里有 NUL');
    // execFile throwing right away fails it the same.
    const throwing = await sendSystemNotice('标题', '正文\0', {
      platform: 'linux',
      execFile: () => {
        throw new Error('参数里有 NUL');
      },
    });
    expect(throwing).toEqual({ ok: false, file: 'notify-send', reason: '参数里有 NUL' });
  });

  it('reads a command that really failed', async () => {
    const outcome = await sendSystemNotice('标题', '正文', {
      platform: 'linux',
      // The real execFile, running a command that prints why and exits 3.
      execFile: (_file, _args, options, callback) =>
        execFile('sh', ['-c', 'echo 没有桌面会话 >&2; exit 3'], options, (err) => callback(err)),
    });
    expect(outcome).toEqual({ ok: false, file: 'notify-send', reason: '退出码 3：没有桌面会话' });
  });

  it('logs nothing, records nothing and leaves the streak of real notifications alone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logged = () =>
      warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('[通知] 系统通知'));
    try {
      let error: Error | null = enoent('notify-send');
      const { execFile } = fakeExecFile(() => error);
      h = await harness({
        config: 'notify:\n  system: true\n',
        master: { notice: makeSystemNotice({ platform: 'linux', execFile }) },
      });
      const store = h.master.store;
      const failures = () => store.listEventsOfType('notify.system_failed', '');
      const test = () => sendSystemNotice('标题', '正文', { platform: 'linux', execFile });
      const real = () => store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));

      // A failed test: no log, no event; the first real failure is still told.
      expect((await test())?.ok).toBe(false);
      expect(failures()).toEqual([]);
      expect(logged()).toEqual([]);
      real();
      expect(failures()).toHaveLength(1);
      // A test getting through does not end the streak: the next real failure is not told.
      error = null;
      expect((await test())?.ok).toBe(true);
      error = enoent('notify-send');
      real();
      expect(failures()).toHaveLength(1);
      expect(logged()).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('webhook notifications', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLang('zh');
  });

  it('POSTs only what needs a human, once each, as JSON with the configured headers', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url) });
    const { store, engine, webhook } = h.master;
    const coder = h.scripts.coder as Script;
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const stuck = h.run('做一件事\n细节', blockOnAgentError());
    await h.waitStatus(stuck.id, 'blocked');
    await webhook.idle();
    expect(hook.received).toHaveLength(1);
    const [first] = hook.received;
    expect(first).toMatchObject({ method: 'POST', url: `/hook?auth=${TOKEN}` });
    expect(first?.headers['content-type']).toBe('application/json');
    expect(first?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const blockedEvent = store.listEvents(stuck.id).find((e) => e.type === 'run.blocked');
    expect(JSON.parse(first?.body ?? '')).toEqual({
      kind: 'blocked',
      title: 'Run 卡住了：Agent 执行出错',
      body: '做一件事',
      text: 'Run 卡住了：Agent 执行出错\n做一件事',
      runId: stuck.id,
      about: 'run',
      eventType: 'run.blocked',
      at: blockedEvent?.ts,
    });

    // Cancelled by a human: nothing to tell.
    await engine.cancel(stuck.id);
    // Waiting for an approval is told; the Run completing after it is not.
    h.scripts.coder = coder;
    const ok = h.run('加一个功能');
    await h.waitStatus(ok.id, 'waiting_approval');
    engine.approve(ok.id);
    await h.waitStatus(ok.id, 'completed');
    // Every notice is POSTed on its own, so two sent together may arrive in either order: each
    // one is waited for before the next event, to check the order they were sent in.
    await webhook.idle();
    // A failed Run, and a scout that failed the third time in a row (not the second).
    store.event(ok.id, 'run.status', { status: 'failed' });
    await webhook.idle();
    store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER - 1));
    store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    await webhook.idle();
    const sent = hook.received.map((r) => JSON.parse(r.body));
    expect(sent.map((s) => [s.kind, s.eventType, s.runId])).toEqual([
      ['blocked', 'run.blocked', stuck.id],
      ['approval', 'approval.requested', ok.id],
      ['failed', 'run.status', ok.id],
      ['scout', 'scout.failed', null],
    ]);
    expect(sent[3]).toMatchObject({
      title: '侦察连续失败：demo',
      body: '侦察结果不符合约定',
      about: 'issues',
    });
  });

  it('puts ~ for the home directory in what it sends', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url) });
    const home = homedir();
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const run = h.run(`修好 ${join(home, 'proj', 'a.ts')} 里的问题`, blockOnAgentError());
    await h.waitStatus(run.id, 'blocked');
    // Sent on its own, so it arrives before the next one only once it is through.
    await h.master.webhook.idle();
    // The Master's own node, under the home directory with a version manager, went missing.
    const node = join(home, '.nvm', 'versions', 'node', 'v24.0.0', 'bin', 'node');
    h.master.store.event(run.id, 'run.blocked', { kind: 'environment', missing: node });
    await h.master.webhook.idle();
    expect(hook.received).toHaveLength(2);
    const [blocked, missing] = hook.received.map((r) => JSON.parse(r.body));
    expect(blocked.body).toBe(`修好 ${join('~', 'proj', 'a.ts')} 里的问题`);
    const tilde = join('~', '.nvm', 'versions', 'node', 'v24.0.0', 'bin', 'node');
    expect(missing.title).toBe(`Run 卡住了：运行环境里找不到 ${tilde}`);
    expect(missing.text).toBe(`Run 卡住了：运行环境里找不到 ${tilde}\n${blocked.body}`);
    for (const r of hook.received) expect(r.body).not.toContain(home);
  });

  it.each(['zh', 'en'] as const)(
    "masks the repos' variables in what it sends: a Run's own, every repo's without a Run (%s)",
    async (lang) => {
      const sent: string[] = [];
      const fetch: Fetch = async (_url, init) => {
        sent.push(String(init.body));
        return new Response('ok');
      };
      h = await harness({
        config: `${lang === 'en' ? 'language: en\n' : ''}${webhookYaml('https://hooks.example.com')}`,
        master: { fetch },
      });
      const { paths, store, webhook } = h.master;
      const secret = 'sk-notify-1a2b3c4d5e';
      const elsewhere = 'pw-other-9z8y7x6w';
      writeRepoEnv(paths, h.repo.id, { TOKEN: secret });
      const other = store.createRepo({
        name: 'other',
        path: initRepo(),
        targetBranch: 'main',
        verifyCommands: [],
        setupCommands: [],
        mergeMode: 'direct',
      });
      writeRepoEnv(paths, other.id, { PASSWORD: elsewhere });

      // A Run whose goal quotes the value where the notice cuts its first line (120 characters).
      h.scripts.coder = () => ({ status: 'failed', error: 'boom' });
      const lead = 'x'.repeat(115);
      const run = h.run(`${lead} ${secret} again\nsecond line`, blockOnAgentError());
      await h.waitStatus(run.id, 'blocked');
      await webhook.idle();
      // A notification about no Run: a scout of either repo may have quoted its output.
      store.event(null, 'scout.failed', {
        ...scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER),
        message: `${secret} / ${elsewhere}`,
      });
      await webhook.idle();

      expect(sent).toHaveLength(2);
      const [blocked, scout] = sent.map((body) => JSON.parse(body) as WebhookPayload);
      expect(blocked?.runId).toBe(run.id);
      expect(blocked?.body).toBe(`${lead} *** …`);
      expect(blocked?.text).toBe(`${blocked?.title}\n${lead} *** …`);
      expect(scout).toMatchObject({ runId: null, body: '*** / ***' });
      for (const body of sent) {
        expect(body).not.toContain(secret.slice(0, MIN_SECRET_LENGTH));
        expect(body).not.toContain(elsewhere);
      }
      if (lang === 'en') {
        for (const notice of [blocked, scout]) expect(notice?.title).not.toMatch(/\p{Script=Han}/u);
      }
    },
  );

  it('sends the title and body as plain text with format: text', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url, '    format: text\n') });
    h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    await h.master.webhook.idle();
    expect(hook.received).toHaveLength(1);
    expect(hook.received[0]?.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(hook.received[0]?.body).toBe('侦察连续失败：demo\n侦察结果不符合约定');
  });

  it('lets configured headers replace the default ones, whatever their case', () => {
    const event: EventRow = {
      id: 1,
      runId: null,
      ts: '2026-11-19T00:00:00.000Z',
      type: 'scout.failed',
      data: scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER),
    };
    const notice = noticeFor(event, undefined);
    if (!notice) throw new Error('no notice');
    const webhook = WebhookSchema.parse({
      url: 'https://ntfy.sh/topic',
      format: 'text',
      headers: { 'Content-Type': 'text/markdown', Title: 'Ares' },
    });
    const { headers, body } = webhookRequest(webhook, notice, event);
    expect([...headers.entries()]).toEqual([
      ['content-type', 'text/markdown'],
      ['title', 'Ares'],
    ]);
    expect(body).toBe('侦察连续失败：demo\n侦察结果不符合约定');
    // The home directory given is the one hidden.
    const json = webhookRequest(
      WebhookSchema.parse({ url: 'https://example.com/hook' }),
      { ...notice, body: '/home/someone/x 和 /home/someone2/y' },
      event,
      { home: '/home/someone' },
    );
    expect(JSON.parse(json.body).body).toBe('~/x 和 /home/someone2/y');
    // So are the values given, in the title, the body and the text alike.
    const masked = webhookRequest(
      WebhookSchema.parse({ url: 'https://example.com/hook' }),
      { ...notice, title: '用 hunter22 失败', body: '/home/someone/x：hunter22、abc' },
      event,
      { home: '/home/someone', secrets: ['hunter22', 'abc'] },
    );
    expect(JSON.parse(masked.body)).toMatchObject({
      title: '用 *** 失败',
      body: '~/x：***、abc',
      text: '用 *** 失败\n~/x：***、abc',
    });
  });

  it('logs and records a failing webhook once per address, without its token, and never throws', async () => {
    h = await harness();
    const failures = () => h?.master.store.listEventsOfType('notify.webhook_failed', '') ?? [];
    const failing = await startHook({ status: () => 500 });
    const dead = await deadUrl();
    let url: string | undefined = `${failing.url}/hook?auth=${TOKEN}`;
    const logs: string[] = [];
    const notifier = new WebhookNotifier(
      h.master.store,
      withWebhook(
        () => h?.master.config as LoadedConfig,
        () => (url ? { url, headers: { Authorization: `Bearer ${TOKEN}` } } : undefined),
      ),
      { log: (m) => logs.push(m) },
    );
    notifier.start();
    try {
      const fail = () =>
        expect(() =>
          h?.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER)),
        ).not.toThrow();
      for (let i = 0; i < 3; i++) fail();
      await notifier.idle();
      // No retries: one request per notification.
      expect(failing.received).toHaveLength(3);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^\[通知\] webhook 通知发送失败：HTTP 500/);
      expect(failures().map((e) => [e.runId, e.data])).toEqual([
        [null, { reason: 'HTTP 500 Internal Server Error', status: 500 }],
      ]);

      // Another address (the configuration was reloaded): its failure is logged again, once.
      url = `${dead}/hook?auth=${TOKEN}`;
      fail();
      fail();
      await notifier.idle();
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain('ECONNREFUSED');
      expect(failures()).toHaveLength(2);
      expect(failures()[1]?.data).toMatchObject({ status: null });
      expect(String(failures()[1]?.data.reason)).toContain('ECONNREFUSED');

      // Without a webhook, nothing is sent.
      url = undefined;
      fail();
      await notifier.idle();
      expect(failing.received).toHaveLength(3);
      for (const text of [...logs, ...failures().map((e) => JSON.stringify(e.data))]) {
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('/hook');
      }
    } finally {
      notifier.stop();
    }
  });

  it('tells each streak of failures once: again after one got through, never notifying of it', async () => {
    const notices: string[] = [];
    h = await harness({
      config: 'notify:\n  system: true\n',
      master: { notice: (title) => notices.push(title) },
    });
    const store = h.master.store;
    let url = `https://hooks.example.com/hook?auth=${TOKEN}`;
    // What the webhook answers to each request, in order.
    const answers: (() => Response)[] = [];
    const requested: string[] = [];
    const fetch: Fetch = async (to) => {
      requested.push(to);
      const answer = answers.shift();
      if (!answer) throw new Error('no answer planned');
      return answer();
    };
    const ok = () => new Response('ok');
    const status = (code: number, text: string) => () =>
      new Response('no', { status: code, statusText: text });
    const refused = (): Response => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(`connect ECONNREFUSED ${url}`), { code: 'ECONNREFUSED' }),
      });
    };
    const logs: string[] = [];
    const notifier = new WebhookNotifier(
      store,
      withWebhook(
        () => h?.master.config as LoadedConfig,
        () => ({ url, headers: { Authorization: `Bearer ${TOKEN}` } }),
      ),
      { fetch, log: (m) => logs.push(m) },
    );
    const failures = () => store.listEventsOfType('notify.webhook_failed', '');
    // One notification each, sent one after the other so that the answers come in order.
    const notify = async (...next: (() => Response)[]) => {
      for (const answer of next) {
        answers.push(answer);
        store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
        await notifier.idle();
      }
    };
    notifier.start();
    try {
      // Failures in a row: told once, whatever the reason.
      await notify(status(500, 'Internal Server Error'), status(502, 'Bad Gateway'), refused);
      expect(failures().map((e) => [e.runId, e.data])).toEqual([
        [null, { reason: 'HTTP 500 Internal Server Error', status: 500 }],
      ]);
      expect(logs).toHaveLength(1);

      // It came back, then broke again: told again, in the log and on the Events page.
      await notify(ok, ok, refused, status(500, 'Internal Server Error'));
      expect(failures()).toHaveLength(2);
      expect(failures()[1]?.data).toEqual({
        reason: 'fetch failed (connect ECONNREFUSED ***)',
        status: null,
      });
      expect(logs).toHaveLength(2);
      expect(logs[1]).toBe(
        '[通知] webhook 通知发送失败：fetch failed (connect ECONNREFUSED ***)。之后的失败不再记录，直到有通知发送成功。',
      );

      // Another address failing is told again, still within the streak.
      url = `https://other.example.com/hook?auth=${TOKEN}`;
      await notify(status(404, 'Not Found'), status(404, 'Not Found'));
      expect(failures().map((e) => e.data.status)).toEqual([500, null, 404]);
      expect(logs).toHaveLength(3);

      // The recorded failures notified nobody: no system notification, no POST to the webhook.
      expect(requested).toHaveLength(9);
      expect(notices).toEqual(Array(9).fill('侦察连续失败：demo'));
      for (const e of failures()) expect(noticeFor(e, undefined)).toBeNull();
      for (const text of [...logs, ...failures().map((e) => JSON.stringify(e.data))]) {
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('example.com');
      }
    } finally {
      notifier.stop();
    }
  });

  it('never notifies of a failed webhook, so a failure cannot set off another POST', () => {
    const event: EventRow = {
      id: 1,
      runId: null,
      ts: '2026-11-23T00:00:00.000Z',
      type: 'notify.webhook_failed',
      data: { reason: 'HTTP 500 Internal Server Error', status: 500 },
    };
    expect(noticeFor(event, undefined)).toBeNull();
  });

  it('gives up on a webhook that does not answer', async () => {
    h = await harness();
    const hanging = await startHook({ hang: true });
    const logs: string[] = [];
    const notifier = new WebhookNotifier(
      h.master.store,
      withWebhook(
        () => h?.master.config as LoadedConfig,
        () => ({ url: hanging.url }),
      ),
      { log: (m) => logs.push(m), timeoutMs: 50 },
    );
    notifier.start();
    try {
      h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
      await notifier.idle();
      expect(hanging.received).toHaveLength(1);
      expect(logs).toEqual([
        '[通知] webhook 通知发送失败：0.05 秒内没有响应。之后的失败不再记录，直到有通知发送成功。',
      ]);
    } finally {
      notifier.stop();
    }
    expect(WEBHOOK_TIMEOUT_MS).toBe(10_000);
  });

  it('keeps the Master working when the webhook cannot be reached', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h = await harness({ config: webhookYaml(await deadUrl()) });
    const coder = h.scripts.coder as Script;
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const stuck = h.run('做一件事', blockOnAgentError());
    await h.waitStatus(stuck.id, 'blocked');
    await h.master.engine.cancel(stuck.id);
    h.scripts.coder = coder;
    const ok = h.run('加一个功能');
    await h.waitStatus(ok.id, 'waiting_approval');
    h.master.engine.approve(ok.id);
    await h.waitStatus(ok.id, 'completed');
    await h.master.webhook.idle();
    const notifyLogs = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('[通知]'));
    expect(notifyLogs).toHaveLength(1);
    expect(notifyLogs[0]).toContain('webhook');
    expect(h.master.store.listEventsOfType('notify.webhook_failed', '')).toHaveLength(1);
  });

  it('sends nothing without a webhook', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    h = await harness();
    expect(h.master.config.master.notify.webhook).toBeUndefined();
    h.scripts.coder = () => ({ status: 'failed', error: '炸了' });
    const run = h.run('做一件事', blockOnAgentError());
    await h.waitStatus(run.id, 'blocked');
    h.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    await h.master.webhook.idle();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends and logs in English when config.yaml says so', async () => {
    const hook = await startHook({ status: () => 503 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h = await harness({ config: `language: en\n${webhookYaml(hook.url)}` });
    h.master.store.event(null, 'scout.failed', {
      ...scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER),
      message: 'The scout did not end normally (timeout)',
    });
    await h.master.webhook.idle();
    expect(JSON.parse(hook.received[0]?.body ?? '')).toMatchObject({
      title: 'Scout keeps failing: demo',
      text: 'Scout keeps failing: demo\nThe scout did not end normally (timeout)',
    });
    const logs = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('webhook'));
    expect(logs).toEqual([
      '[notify] Sending a webhook notification failed: HTTP 503 Service Unavailable. Later failures are not logged until a notification gets through.',
    ]);
    expect(logs[0]).not.toMatch(/[一-鿿]/);
    expect(h.master.store.listEventsOfType('notify.webhook_failed', '')[0]?.data).toEqual({
      reason: 'HTTP 503 Service Unavailable',
      status: 503,
    });
  });
});

/**
 * A fetch whose requests wait for the test to answer them; one whose signal is aborted fails as
 * fetch does, with the signal's reason.
 */
function heldFetch() {
  const requests: { url: string; signal: AbortSignal; answer: (response: Response) => void }[] = [];
  const fetch: Fetch = (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      requests.push({ url, signal, answer: resolve });
    });
  return { requests, fetch };
}

/** Whether `promise` is still pending after the tasks queued so far (and a little more) ran. */
async function stillPending(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return !settled;
}

describe('webhook notifications when the Master stops', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLang('zh');
  });

  /** A notifier on the harness's store whose requests the test answers. */
  function heldNotifier(timeoutMs = 60_000) {
    if (!h) throw new Error('no harness');
    const held = heldFetch();
    const logs: string[] = [];
    const notifier = new WebhookNotifier(
      h.master.store,
      withWebhook(
        () => h?.master.config as LoadedConfig,
        () => ({ url: `https://hooks.example.com/hook?auth=${TOKEN}` }),
      ),
      { fetch: held.fetch, log: (m) => logs.push(m), timeoutMs },
    );
    notifier.start();
    const notify = () =>
      h?.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    const failures = () => h?.master.store.listEventsOfType('notify.webhook_failed', '') ?? [];
    return { held, logs, notifier, notify, failures };
  }

  it('waits for a notification already sent, and returns as soon as it got through', async () => {
    h = await harness();
    const { held, logs, notifier, notify, failures } = heldNotifier();
    notify();
    expect(held.requests).toHaveLength(1);
    const drained = notifier.drain(20_000);
    // It sends nothing more.
    notify();
    expect(held.requests).toHaveLength(1);
    expect(await stillPending(drained)).toBe(true);
    const answered = performance.now();
    held.requests[0]?.answer(new Response('ok'));
    await drained;
    expect(performance.now() - answered).toBeLessThan(5_000);
    expect(held.requests[0]?.signal.aborted).toBe(false);
    expect(failures()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('returns at once with nothing out', async () => {
    h = await harness();
    const { held, logs, notifier } = heldNotifier();
    const started = performance.now();
    await notifier.drain(20_000);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(held.requests).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('gives up on what is still out at its deadline without recording a failure', async () => {
    h = await harness();
    const { held, logs, notifier, notify, failures } = heldNotifier();
    notify();
    // The test notification is aborted with them, though not waited for.
    const test = notifier.sendTest('测试', '正文');
    expect(held.requests).toHaveLength(2);
    const started = performance.now();
    await notifier.drain(50);
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(5_000);
    expect(held.requests.map((r) => r.signal.aborted)).toEqual([true, true]);
    expect(failures()).toEqual([]);
    expect(logs).toEqual([
      '[通知] Master 停止时还有 1 条 webhook 通知 0.05 秒内没有发完，已放弃。',
    ]);
    expect(await test).toEqual({ ok: false, status: null, reason: 'Master 正在停止' });
  });

  it('tells in English what it gave up on', async () => {
    h = await harness({ config: 'language: en\n' });
    const { held, logs, notifier, notify, failures } = heldNotifier();
    notify();
    notify();
    await notifier.drain(50);
    expect(held.requests.map((r) => r.signal.aborted)).toEqual([true, true]);
    expect(failures()).toEqual([]);
    expect(logs).toEqual([
      '[notify] The Master stopped with 2 webhook notifications still unsent after 0.05 seconds; gave up on them.',
    ]);
    expect(logs[0]).not.toMatch(/[一-鿿]/);
  });

  it('still records a failure that happens while it waits', async () => {
    h = await harness();
    const { held, logs, notifier, notify, failures } = heldNotifier();
    notify();
    const drained = notifier.drain(20_000);
    expect(await stillPending(drained)).toBe(true);
    held.requests[0]?.answer(
      new Response('no', { status: 500, statusText: 'Internal Server Error' }),
    );
    await drained;
    expect(failures().map((e) => [e.runId, e.data])).toEqual([
      [null, { reason: 'HTTP 500 Internal Server Error', status: 500 }],
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[通知\] webhook 通知发送失败：HTTP 500/);
  });

  it('records a request that timed out by itself before the deadline as a failure', async () => {
    h = await harness();
    const { held, logs, notifier, notify, failures } = heldNotifier(50);
    notify();
    await notifier.drain(20_000);
    expect(held.requests[0]?.signal.aborted).toBe(true);
    expect(failures().map((e) => e.data)).toEqual([{ reason: '0.05 秒内没有响应', status: null }]);
    expect(logs).toEqual([
      '[通知] webhook 通知发送失败：0.05 秒内没有响应。之后的失败不再记录，直到有通知发送成功。',
    ]);
  });

  it('closes the Master only after the notifications already sent, recording their failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const held = heldFetch();
    const first = await harness({
      config: webhookYaml('https://hooks.example.com'),
      master: { fetch: held.fetch },
    });
    h = first;
    first.master.store.event(null, 'scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER));
    expect(held.requests).toHaveLength(1);
    const closed = first.master.close();
    expect(await stillPending(closed)).toBe(true);
    held.requests[0]?.answer(
      new Response('no', { status: 503, statusText: 'Service Unavailable' }),
    );
    await closed;
    // Recorded before the database closed: the next Master finds it on the Events page.
    h = await harness({
      home: first.home,
      repoDir: first.repoDir,
      master: { fetch: async () => new Response('ok') },
    });
    expect(h.master.store.listEventsOfType('notify.webhook_failed', '').map((e) => e.data)).toEqual(
      [{ reason: 'HTTP 503 Service Unavailable', status: 503 }],
    );
  });
});

describe('webhook settings for the scripts (webhook.curl)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLang('zh');
  });

  /** The webhook.curl files of `home`, temporary ones included. */
  const curlFiles = (home: string) => readdirSync(home).filter((f) => f.startsWith('webhook.curl'));

  it('is written at start, readable by its owner only, follows reloads and goes with the webhook', async () => {
    const hook = await startHook();
    h = await harness({ config: webhookYaml(hook.url), master: { watchConfig: false } });
    const { configFile } = h.master.paths;
    const file = webhookCurlFile(h.home);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(
      [
        '# Written by the Master from notify.webhook in config.yaml, for keepalive.sh and',
        '# self-upgrade.sh to notify when the Master is down; rewritten when the configuration changes.',
        '# ares1-format: json',
        `url = "${hook.url}/hook?auth=${TOKEN}"`,
        'request = "POST"',
        'globoff',
        `header = "authorization: Bearer ${TOKEN}"`,
        'header = "content-type: application/json"',
        '',
      ].join('\n'),
    );

    // Another address, other headers and another format, once the configuration is reloaded.
    writeFile(
      configFile,
      'notify:\n  webhook:\n    url: https://ntfy.sh/topic\n    headers:\n      X-Title: Ares\n    format: text\n',
    );
    expect(h.master.configWatcher.reload()).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# ares1-format: text\nurl = "https://ntfy.sh/topic"\n');
    expect(text).toContain('header = "content-type: text/plain; charset=utf-8"\n');
    expect(text).toContain('header = "x-title: Ares"\n');
    expect(text).not.toContain(TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(curlFiles(h.home)).toEqual(['webhook.curl']);

    // A config.yaml that does not load keeps the configuration in use, and the file.
    writeFile(configFile, 'notify: [\n');
    expect(h.master.configWatcher.reload()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(text);

    // Without a webhook there is nothing for the scripts to send to.
    writeFile(configFile, 'language: zh\n');
    expect(h.master.configWatcher.reload()).toBe(true);
    expect(curlFiles(h.home)).toEqual([]);

    // A Master that starts with one writes it again; one that starts without deletes it.
    const { home } = h;
    await h.close();
    writeFile(configFile, webhookYaml(hook.url));
    h = await harness({ home });
    expect(curlFiles(home)).toEqual(['webhook.curl']);
    await h.close();
    // Closing leaves it: the scripts need it while no Master runs.
    expect(curlFiles(home)).toEqual(['webhook.curl']);
    writeFile(configFile, 'language: zh\n');
    h = await harness({ home });
    expect(curlFiles(home)).toEqual([]);
  });

  it('makes all of it 0600, even a temporary file left over or a umask that takes more', () => {
    const home = tmpDir('ares1-curl-');
    const webhook = WebhookSchema.parse({ url: 'https://example.com/hook' });
    writeFileSync(`${webhookCurlFile(home)}.${process.pid}.tmp`, 'left over', { mode: 0o644 });
    const umask = process.umask(0o277);
    try {
      writeWebhookCurlFile(home, webhook);
    } finally {
      process.umask(umask);
    }
    expect(statSync(webhookCurlFile(home)).mode & 0o777).toBe(0o600);
    expect(curlFiles(home)).toEqual(['webhook.curl']);
    // Deleting one that is not there is no error.
    writeWebhookCurlFile(home, undefined);
    writeWebhookCurlFile(home, undefined);
    expect(curlFiles(home)).toEqual([]);
  });

  it('escapes values as curl reads them, so that curl sends what fetch would', async () => {
    expect(escapeCurlConfigValue('a"b\\c\td\ne\rf\vg 中文')).toBe(
      'a\\"b\\\\c\\td\\ne\\rf\\vg 中文',
    );
    const hook = await startHook();
    const webhook = WebhookSchema.parse({
      url: `${hook.url}/hook/[x]?q="a b"&r=c\\d`,
      headers: {
        'X-Quoted': 'say "hi" \\n C:\\path\tend',
        'Content-Type': 'text/markdown',
        'X-Empty': '',
      },
      format: 'text',
    });
    const config = webhookCurlConfig(webhook);
    expect(config.split('\n').slice(2)).toEqual([
      '# ares1-format: text',
      `url = "${hook.url}/hook/[x]?q=%22a%20b%22&r=c\\\\d"`,
      'request = "POST"',
      'globoff',
      'header = "content-type: text/markdown"',
      'header = "x-empty;"',
      'header = "x-quoted: say \\"hi\\" \\\\n C:\\\\path\\tend"',
      '',
    ]);

    // Read back by curl as scripts/webhook.sh calls it, the request is the one the Master sends.
    const home = tmpDir('ares1-curl-');
    writeWebhookCurlFile(home, webhook);
    await new Promise<void>((resolve, reject) =>
      execFile(
        'curl',
        ['-q', '-fsS', '--max-time', '10', '-K', webhookCurlFile(home), '-o', '/dev/null'].concat([
          '--data-binary',
          'hello',
        ]),
        (err) => (err ? reject(err) : resolve()),
      ),
    );
    const { url, headers } = new Request(webhook.url, {
      method: 'POST',
      headers: webhookRequest(
        webhook,
        { kind: 'scout', title: 't', body: 'b', runId: null, about: 'issues' },
        { ts: '', type: 'scout.failed' },
      ).headers,
    });
    expect(hook.received).toHaveLength(1);
    const [received] = hook.received;
    expect(received?.method).toBe('POST');
    expect(`${hook.url}${received?.url}`).toBe(url);
    expect(received?.body).toBe('hello');
    for (const [name, value] of headers) expect(received?.headers[name]).toBe(value);
    expect(received?.headers['x-quoted']).toBe('say "hi" \\n C:\\path\tend');
    expect(received?.headers['x-empty']).toBe('');
  });

  it('logs when it cannot write the file, without its contents, and goes on', () => {
    const logs: string[] = [];
    const home = join(tmpDir('ares1-curl-'), 'missing');
    const webhook = WebhookSchema.parse({
      url: `https://example.com/hook?auth=${TOKEN}`,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const master = { notify: { system: false, webhook } };
    saveWebhookCurlFile(home, master, (m) => logs.push(m));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[通知\] 无法更新保活和升级脚本用的 webhook 设置/);
    expect(logs[0]).not.toContain(TOKEN);
    setLang('en');
    saveWebhookCurlFile(home, master, (m) => logs.push(m));
    expect(logs[1]).toMatch(/^\[notify\] Could not update the webhook settings/);
    expect(logs[1]).not.toMatch(/[一-鿿]/);
  });
});

describe('links to the dashboard (master.dashboard_url)', () => {
  afterEach(() => setLang('zh'));

  const at = '2026-12-04T08:00:00.000Z';
  const ev = (type: string, data: Record<string, unknown> = {}, runId: string | null = null) =>
    ({ id: 1, runId, ts: at, type, data }) satisfies EventRow;
  const noticeOf = (event: EventRow, goal?: string) => {
    const notice = noticeFor(event, goal);
    if (!notice) throw new Error(`no notice for ${event.type}`);
    return notice;
  };
  const pathOf = (event: EventRow) => noticePath(event, noticeOf(event));

  const approval = ev('approval.requested', { stageId: 'merge' }, 'run-1');
  const iterationBlocked = ev('iteration.blocked', {
    repo: 'demo',
    iterationId: 'iteration-7',
    position: 2,
    reason: 'failed',
    backlog: true,
  });
  const proposals = ev('scout.completed', {
    repo: 'demo',
    created: 3,
    auto: 1,
    pending: 2,
    backlog: true,
  });
  const json = WebhookSchema.parse({ url: 'https://example.com/hook' });
  const text = WebhookSchema.parse({ url: 'https://example.com/hook', format: 'text' });
  const dashboardUrl = 'https://ares.example.com';

  it('leads each notification to the page it is about', () => {
    expect(pathOf(approval)).toBe('#/runs/run-1');
    expect(pathOf(ev('run.blocked', { kind: 'agent_error' }, 'run x/1'))).toBe(
      '#/runs/run%20x%2F1',
    );
    // A divergence handed to a Run: that Run.
    const handed = { repo: 'demo', branch: 'main', runId: 'run-9' };
    expect(pathOf(ev('github.diverged', handed))).toBe('#/runs/run-9');
    // An iteration's: its page, or the Issues page when the event does not name it.
    expect(pathOf(iterationBlocked)).toBe('#/iterations/iteration-7');
    expect(pathOf(ev('iteration.blocked', { repo: 'demo', backlog: true }))).toBe('#/issues');
    // Proposals of the local backlog or of GitHub waiting for a human, a scout that keeps failing.
    expect(pathOf(proposals)).toBe('#/issues');
    expect(pathOf(ev('scout.completed', { repo: 'demo', pending: 1 }))).toBe('#/issues');
    expect(pathOf(ev('scout.failed', scoutFailed(SCOUT_FAILURE_NOTIFY_AFTER)))).toBe('#/issues');
    // About nothing in particular: Home.
    expect(pathOf(ev('upgrade.failed', { message: '构建失败' }))).toBe('#/');
    expect(noticePath({ type: 'notify.test', data: {} }, { runId: null, about: 'master' })).toBe(
      '#/',
    );
  });

  it('puts the page after the dashboard address, whatever its end', () => {
    for (const url of ['https://ares.example.com', 'https://ares.example.com/']) {
      expect(dashboardLink(url, '#/runs/run-1')).toBe('https://ares.example.com/#/runs/run-1');
    }
    expect(dashboardLink('http://127.0.0.1:4870')).toBe('http://127.0.0.1:4870/#/');
    // Served under a path by a reverse proxy: that path, with one slash at its end.
    for (const url of [
      'https://example.com/ares1',
      'https://example.com/ares1/',
      'https://example.com/ares1//',
    ]) {
      expect(dashboardLink(url, '#/issues')).toBe('https://example.com/ares1/#/issues');
    }
    // Copied from the browser's address bar: the page replaces the one it was at.
    expect(dashboardLink('http://localhost:4870/#/runs/run-1', '#/issues')).toBe(
      'http://localhost:4870/#/issues',
    );
    // A query stays before the page.
    expect(dashboardLink('https://example.com/a?k=v')).toBe('https://example.com/a/?k=v#/');
  });

  it('adds the link to the JSON and the text with dashboard_url, and nothing without it', () => {
    const notice = noticeOf(approval, '加一个功能\n细节');
    // Without it: the very body sent before there were links.
    expect(webhookRequest(json, notice, approval).body).toBe(
      `{"kind":"approval","title":"等待你审批","body":"加一个功能","text":"等待你审批\\n加一个功能","runId":"run-1","about":"run","eventType":"approval.requested","at":"${at}"}`,
    );
    expect(webhookRequest(text, notice, approval).body).toBe('等待你审批\n加一个功能');

    const link = 'https://ares.example.com/#/runs/run-1';
    const linked = webhookRequest(json, notice, approval, { dashboardUrl });
    expect(JSON.parse(linked.body)).toEqual({
      kind: 'approval',
      title: '等待你审批',
      body: '加一个功能',
      // Services that show only the text (Slack) show the link too.
      text: `等待你审批\n加一个功能\n看板：${link}`,
      runId: 'run-1',
      about: 'run',
      eventType: 'approval.requested',
      at,
      url: link,
    });
    expect(webhookRequest(text, notice, approval, { dashboardUrl }).body).toBe(
      `等待你审批\n加一个功能\n看板：${link}`,
    );

    // An iteration's page, the Issues page for proposals, Home for the test notification.
    const urlOf = (event: EventRow) =>
      (
        JSON.parse(
          webhookRequest(json, noticeOf(event), event, { dashboardUrl }).body,
        ) as WebhookPayload
      ).url;
    expect(urlOf(iterationBlocked)).toBe('https://ares.example.com/#/iterations/iteration-7');
    expect(urlOf(proposals)).toBe('https://ares.example.com/#/issues');
    const test: WebhookNotice = {
      kind: 'test',
      title: '测试',
      body: '正文',
      runId: null,
      about: 'master',
    };
    const sent = webhookRequest(json, test, { type: 'notify.test', ts: at }, { dashboardUrl });
    expect(JSON.parse(sent.body).url).toBe('https://ares.example.com/#/');
  });

  it('keeps the link whole while the texts are masked and get ~ for the home directory', () => {
    const notice: WebhookNotice = {
      kind: 'approval',
      title: '等待你审批',
      body: '用 hunter22 跑 /home/someone/x',
      runId: 'run-1',
      about: 'run',
    };
    const url = 'https://hunter22.example.com/?from=/home/someone';
    const payload = JSON.parse(
      webhookRequest(json, notice, approval, {
        home: '/home/someone',
        secrets: ['hunter22'],
        dashboardUrl: url,
      }).body,
    ) as WebhookPayload;
    const link = 'https://hunter22.example.com/?from=/home/someone#/runs/run-1';
    expect(payload.body).toBe('用 *** 跑 ~/x');
    expect(payload.url).toBe(link);
    expect(payload.text).toBe(`等待你审批\n用 *** 跑 ~/x\n看板：${link}`);
  });

  it('writes the link line in English with nothing Chinese left', () => {
    setLang('en');
    const notice = noticeOf(approval, 'Add a thing');
    const sent = webhookRequest(text, notice, approval, { dashboardUrl }).body;
    expect(sent).toBe(
      'Waiting for your approval\nAdd a thing\nDashboard: https://ares.example.com/#/runs/run-1',
    );
    expect(sent).not.toMatch(/\p{Script=Han}/u);
    expect(webhookLinkLine('https://x.example.com/#/')).toBe('Dashboard: https://x.example.com/#/');
  });

  it("gives the scripts the link to Home in webhook.curl's comment line", () => {
    const withLink = webhookCurlConfig(json, 'https://ares.example.com/ares1');
    expect(withLink.split('\n').slice(2, 5)).toEqual([
      '# ares1-format: json',
      '# ares1-dashboard-link: https://ares.example.com/ares1/#/',
      'url = "https://example.com/hook"',
    ]);
    // Without it, the file is as before.
    expect(webhookCurlConfig(json)).not.toContain('ares1-dashboard-link');
    expect(
      withLink.replace('# ares1-dashboard-link: https://ares.example.com/ares1/#/\n', ''),
    ).toBe(webhookCurlConfig(json));
  });

  it('links what the Master POSTs, and leaves the link for the scripts, when it is set', async () => {
    const hook = await startHook();
    h = await harness({ config: `dashboard_url: ${dashboardUrl}/\n${webhookYaml(hook.url)}` });
    const run = h.run('加一个功能');
    await h.waitStatus(run.id, 'waiting_approval');
    await h.master.webhook.idle();
    expect(hook.received).toHaveLength(1);
    const link = `https://ares.example.com/#/runs/${run.id}`;
    expect(JSON.parse(hook.received[0]?.body ?? '')).toMatchObject({
      kind: 'approval',
      runId: run.id,
      text: `等待你审批\n加一个功能\n看板：${link}`,
      url: link,
    });
    expect(await h.master.webhook.sendTest('测试', '正文')).toMatchObject({ ok: true });
    expect(JSON.parse(hook.received[1]?.body ?? '')).toMatchObject({
      kind: 'test',
      url: 'https://ares.example.com/#/',
    });
    expect(readFileSync(webhookCurlFile(h.home), 'utf8')).toContain(
      '\n# ares1-dashboard-link: https://ares.example.com/#/\n',
    );
  });
});
