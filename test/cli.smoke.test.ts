import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { HealthView } from '../src/api/types.js';
import { tmpDir } from './helpers.js';

// Starts the Master the way the upgrade script does: a separate process through the CLI. The other
// tests open it in-process, so without this one a Master that cannot start, or that exits with a
// non-zero code on SIGTERM (which the upgrade script takes for a crash and rolls back), would only
// show up after it was merged and upgraded to.

const root = fileURLToPath(new URL('..', import.meta.url));
const builtCli = join(root, 'dist', 'cli.js');
const builtWebIndex = join(root, 'dist', 'web', 'index.html');

/** Startup up to the first 200 from /api/health. */
const STARTUP_MS = 20_000;
const STOP_MS = 10_000;

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface MasterProcess {
  proc: ChildProcess;
  exited: Promise<Exit>;
  /** Everything it printed so far, stdout and stderr. */
  output: () => string;
}

/**
 * The build when there is one, since that is what the upgrade script starts. The registered check
 * commands build before they test, so a stale dist/ only happens locally. Without a build the
 * source runs through tsx's loader, in the same process so that signals reach the Master itself.
 */
function cliArgs(): { label: string; args: string[] } {
  if (existsSync(builtCli)) return { label: 'dist/cli.js', args: [builtCli] };
  return { label: 'src/cli.ts (tsx)', args: ['--import', 'tsx', join(root, 'src', 'cli.ts')] };
}

/**
 * Stand-ins for caffeinate and systemd-inhibit, first on the Master's PATH so that the real ones
 * never start: each writes its pid and arguments to `calls.log`, then lives as long as the
 * process that started it.
 */
function fakeKeepAwakeBin(): { dir: string; log: string } {
  const dir = tmpDir('ares1-smoke-bin-');
  const log = join(dir, 'calls.log');
  for (const name of ['caffeinate', 'systemd-inhibit']) {
    const file = join(dir, name);
    writeFileSync(
      file,
      `#!/bin/sh\necho "$$ $*" >> '${log}'\nwhile kill -0 $PPID 2>/dev/null; do sleep 0.2; done\n`,
    );
    chmodSync(file, 0o755);
  }
  return { dir, log };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts the CLI on `home` and a free port; `extra` are more of its arguments. */
function startMaster(
  args: string[],
  home: string,
  binDir: string,
  extra: string[] = [],
): MasterProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' };
  delete env.ARES1_HOME;
  delete env.LC_MESSAGES;
  env.PATH = `${binDir}${delimiter}${env.PATH ?? ''}`;
  // An empty home has no `github` section and automatic upgrades off: nothing reaches the network.
  const proc = spawn(process.execPath, [...args, '--home', home, '--port', '0', ...extra], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  const exited = new Promise<Exit>((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { proc, exited, output: () => output };
}

function isRunning(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The dashboard URL from the startup line, e.g. `http://127.0.0.1:53817`. */
async function waitForUrl(m: MasterProcess, deadline: number): Promise<string> {
  while (Date.now() < deadline) {
    // A digit must follow the port, or a chunk ending inside the port would cut it short.
    const match = /http:\/\/127\.0\.0\.1:\d+(?=\D)/.exec(m.output());
    if (match) return match[0];
    if (!isRunning(m.proc)) {
      const { code, signal } = await m.exited;
      throw new Error(`exited before listening (code ${code}, signal ${signal}):\n${m.output()}`);
    }
    await sleep(50);
  }
  throw new Error(`no dashboard URL printed within ${STARTUP_MS} ms:\n${m.output()}`);
}

async function waitForHealth(m: MasterProcess, url: string, deadline: number): Promise<unknown> {
  let last = '';
  while (Date.now() < deadline) {
    if (!isRunning(m.proc)) throw new Error(`exited while starting:\n${m.output()}`);
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.status === 200) return await res.json();
      last = `status ${res.status}`;
    } catch (err) {
      last = String(err);
    }
    await sleep(200);
  }
  throw new Error(`/api/health gave no 200 within ${STARTUP_MS} ms (${last}):\n${m.output()}`);
}

async function waitForExit(m: MasterProcess): Promise<Exit> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still running ${STOP_MS} ms after SIGTERM:\n${m.output()}`)),
      STOP_MS,
    );
  });
  try {
    return await Promise.race([m.exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let started: MasterProcess | undefined;
let home: string | undefined;
let bin: string | undefined;

afterEach(async () => {
  // Also after a failed assertion: no Master is left running.
  if (started && isRunning(started.proc)) {
    started.proc.kill('SIGKILL');
    await started.exited;
  }
  started = undefined;
  for (const dir of [home, bin]) if (dir) rmSync(dir, { recursive: true, force: true });
  home = undefined;
  bin = undefined;
});

/** The pid and arguments of each start of the fake caffeinate or systemd-inhibit. */
function keepAwakeCalls(log: string): { pid: number; args: string }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const at = line.indexOf(' ');
      return { pid: Number(line.slice(0, at)), args: line.slice(at + 1) };
    });
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

describe('CLI smoke test', () => {
  const { label, args } = cliArgs();
  /** Where the Master can keep the machine from sleeping (keep_awake, on by default). */
  const keepsAwake = process.platform === 'darwin' || process.platform === 'linux';

  it(`${label} starts on an empty home, serves the API and the dashboard, exits 0 on SIGTERM`, async () => {
    home = tmpDir('ares1-smoke-');
    const fakes = fakeKeepAwakeBin();
    bin = fakes.dir;
    const m = startMaster(args, home, fakes.dir);
    started = m;

    const deadline = Date.now() + STARTUP_MS;
    const url = await waitForUrl(m, deadline);
    const health = (await waitForHealth(m, url, deadline)) as HealthView;
    expect(health, m.output()).toMatchObject({
      ok: true,
      activeRun: null,
      activeRuns: [],
      working: expect.any(Boolean),
      systemNotify: false,
      webhookNotify: false,
    });
    expect(health.version === null || typeof health.version === 'string', m.output()).toBe(true);

    // Work is on in a new home: the lock against sleep is taken through the fake program, with
    // the Master's pid.
    if (keepsAwake) {
      expect(health.keepAwake, m.output()).toMatchObject({ state: 'active', reason: null });
      await until(() => keepAwakeCalls(fakes.log).length > 0, 5_000);
      const calls = keepAwakeCalls(fakes.log);
      expect(calls, m.output()).toHaveLength(1);
      const pid = String(m.proc.pid);
      if (process.platform === 'darwin') expect(calls[0]?.args).toBe(`-i -s -w ${pid}`);
      else expect(calls[0]?.args).toContain(`kill -0 ${pid} `);
    }

    // First start writes the default configuration.
    for (const file of ['config.yaml', 'agents.yaml', join('workflows', 'self-dev.yaml')]) {
      expect(existsSync(join(home, file)), `${file} missing:\n${m.output()}`).toBe(true);
    }

    const page = await fetch(`${url}/`);
    expect(page.headers.get('content-type'), m.output()).toMatch(/^text\/html/);
    const html = await page.text();
    if (existsSync(builtWebIndex)) {
      expect(page.status, m.output()).toBe(200);
      expect(html).toBe(readFileSync(builtWebIndex, 'utf8'));
    }

    m.proc.kill('SIGTERM');
    const exit = await waitForExit(m);
    expect(exit, m.output()).toEqual({ code: 0, signal: null });

    // Let go on closing: the program holding the lock is gone.
    for (const { pid } of keepAwakeCalls(fakes.log)) {
      expect(await until(() => !alive(pid), 5_000), `pid ${pid} still there`).toBe(true);
    }
  }, 60_000);

  it(`${label} --listen 0.0.0.0 makes the access token, still answers at 127.0.0.1, exits 0 on SIGTERM`, async () => {
    home = tmpDir('ares1-smoke-');
    const fakes = fakeKeepAwakeBin();
    bin = fakes.dir;
    const m = startMaster(args, home, fakes.dir, ['--listen', '0.0.0.0']);
    started = m;

    // The scripts (keepalive.sh, self-upgrade.sh) find the Master at 127.0.0.1, from this machine:
    // the whole health, no login.
    const deadline = Date.now() + STARTUP_MS;
    const url = await waitForUrl(m, deadline);
    const health = (await waitForHealth(m, url, deadline)) as HealthView;
    expect(health, m.output()).toMatchObject({ ok: true, activeRuns: [] });
    expect(health, m.output()).toHaveProperty('version');

    // Made on start, readable by the owner only; the output names the file, never the token.
    const file = join(home, 'secrets', 'api-token');
    expect(existsSync(file), m.output()).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = readFileSync(file, 'utf8').trim();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(await until(() => m.output().includes(file), 5_000), m.output()).toBe(true);
    expect(m.output()).toContain('0.0.0.0:');
    expect(m.output()).not.toContain(token);

    m.proc.kill('SIGTERM');
    const exit = await waitForExit(m);
    expect(exit, m.output()).toEqual({ code: 0, signal: null });
    expect(m.output()).not.toContain(token);
  }, 60_000);

  it(`${label} refuses a --listen that is no address, exit code 1`, async () => {
    home = tmpDir('ares1-smoke-');
    const fakes = fakeKeepAwakeBin();
    bin = fakes.dir;
    const m = startMaster(args, home, fakes.dir, ['--listen', 'http://0.0.0.0:4870']);
    started = m;
    const exit = await waitForExit(m);
    expect(exit, m.output()).toEqual({ code: 1, signal: null });
    expect(m.output()).toContain('--listen：');
    expect(m.output()).toContain('不是有效的监听地址');
  }, 60_000);
});
