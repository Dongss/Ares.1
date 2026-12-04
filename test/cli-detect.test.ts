import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLI_VERSION_MAX,
  CliChecks,
  detectCli,
  runVersion,
  type VersionRunner,
  versionLine,
} from '../src/adapters/detect.js';
import { FakeAdapter } from '../src/adapters/fake.js';
import type { AgentAdapter } from '../src/adapters/types.js';
import { CLI_VERSION_TIMEOUT_MS } from '../src/config/flow.js';
import { done, tmpDir, waitFor, writeFile } from './helpers.js';

// These tests start real scripts through /bin/sh and rely on POSIX process groups (macOS and
// Linux), as the Master's check of the CLIs does.

/** An executable script at `path` running `body` with sh. */
function script(path: string, body: string, mode = 0o755): string {
  writeFile(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, mode);
  return path;
}

/** Whether a process is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A home directory no temporary directory is in, so that their paths show as they are. */
const NO_HOME = '/no/such/home';

/** Processes a test left behind, killed after it. */
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone already
    }
  }
});

describe('detectCli', () => {
  it('finds the executable in PATH and reads the first line of its version', async () => {
    const home = tmpDir('ares1-cli-home-');
    const empty = join(home, 'empty');
    mkdirSync(empty);
    script(join(home, 'bin', 'fakecli'), 'echo "  fakecli 1.2.3 (Fake)  "\necho second line');
    const found = await detectCli('fake-cli', 'fakecli', {
      pathEnv: ['', empty, join(home, 'bin')].join(delimiter),
      home,
    });
    expect(found).toEqual({
      cli: 'fake-cli',
      bin: 'fakecli',
      path: '~/bin/fakecli',
      found: true,
      version: 'fakecli 1.2.3 (Fake)',
    });
  });

  it('looks at an absolute bin as it is, never in PATH', async () => {
    const dir = tmpDir('ares1-cli-');
    const file = script(join(dir, 'tool'), 'echo tool 9');
    expect(await detectCli('tool', file, { pathEnv: '', home: NO_HOME })).toEqual({
      cli: 'tool',
      bin: file,
      path: file,
      found: true,
      version: 'tool 9',
    });
    expect(await detectCli('tool', join(dir, 'missing'), { pathEnv: dir })).toEqual({
      cli: 'tool',
      bin: join(dir, 'missing'),
      found: false,
      problem: 'not_found',
    });
  });

  it('tells a CLI that is not there', async () => {
    const dir = tmpDir('ares1-cli-');
    // A directory of the name is no executable: it is passed over.
    mkdirSync(join(dir, 'nothere'));
    expect(await detectCli('x', 'nothere', { pathEnv: dir })).toEqual({
      cli: 'x',
      bin: 'nothere',
      found: false,
      problem: 'not_found',
    });
    expect(await detectCli('x', 'nothere', { pathEnv: '' })).toMatchObject({
      found: false,
      problem: 'not_found',
    });
  });

  it('tells a file that cannot be executed, unless one later in PATH can', async () => {
    const home = tmpDir('ares1-cli-home-');
    script(join(home, 'a', 'tool'), 'echo a', 0o644);
    expect(await detectCli('tool', 'tool', { pathEnv: join(home, 'a'), home })).toEqual({
      cli: 'tool',
      bin: 'tool',
      path: '~/a/tool',
      found: false,
      problem: 'not_executable',
    });
    script(join(home, 'b', 'tool'), 'echo tool from b');
    const pathEnv = [join(home, 'a'), join(home, 'b')].join(delimiter);
    expect(await detectCli('tool', 'tool', { pathEnv, home })).toMatchObject({
      path: '~/b/tool',
      found: true,
      version: 'tool from b',
    });
    // An absolute path to a file without the right is not executable either.
    expect(await detectCli('tool', join(home, 'a', 'tool'), { home })).toMatchObject({
      path: '~/a/tool',
      found: false,
      problem: 'not_executable',
    });
  });

  it('counts a --version that fails as found, its version unknown', async () => {
    const dir = tmpDir('ares1-cli-');
    script(join(dir, 'broken'), 'echo "error: something" >&2\nexit 3');
    expect(await detectCli('broken', 'broken', { pathEnv: dir, home: NO_HOME })).toEqual({
      cli: 'broken',
      bin: 'broken',
      path: join(dir, 'broken'),
      found: true,
      problem: 'version_failed',
    });
  });

  it('kills a --version that takes too long, and whatever it started', async () => {
    const dir = tmpDir('ares1-cli-');
    const pidFile = join(dir, 'child.pid');
    // The child holds the output open: the answer must not wait for it.
    script(join(dir, 'slow'), `sleep 30 &\necho $! > "${pidFile}"\nwait`);
    const started = Date.now();
    // Long enough for the script to start its child even while the whole suite loads the machine.
    const found = await detectCli('slow', 'slow', { pathEnv: dir, timeoutMs: 1_500 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(found).toMatchObject({ found: true, problem: 'version_failed' });
    expect(found.version).toBeUndefined();
    const child = Number(readFileSync(pidFile, 'utf8').trim());
    pids.push(child);
    await waitFor(() => !alive(child), 'the child of --version to be killed', 5_000);
  });

  it('waits 10 seconds for --version by default, in the environment it is given', async () => {
    const dir = tmpDir('ares1-cli-');
    script(join(dir, 'tool'), 'echo never run');
    const calls: Parameters<VersionRunner>[] = [];
    const run: VersionRunner = async (...args) => {
      calls.push(args);
      return { ok: true, stdout: 'tool 1.0\n', stderr: '' };
    };
    const env = { PATH: dir, ONLY: 'this' };
    expect(await detectCli('tool', 'tool', { env, runVersion: run })).toMatchObject({
      found: true,
      version: 'tool 1.0',
    });
    expect(calls).toEqual([[join(dir, 'tool'), { env, timeoutMs: 10_000, signal: undefined }]]);
    expect(CLI_VERSION_TIMEOUT_MS).toBe(10_000);
  });

  it('kills --version when the check is stopped', async () => {
    const dir = tmpDir('ares1-cli-');
    const file = script(join(dir, 'slow'), 'exec sleep 30');
    const controller = new AbortController();
    const started = Date.now();
    const outcome = runVersion(file, {
      env: process.env,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    expect(await outcome).toEqual({ ok: false, stdout: '', stderr: '' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('versionLine', () => {
  it('takes the first line that is not blank, of stderr when stdout has none', () => {
    expect(versionLine('\n\n  v1.0.0  \nmore', 'ignored', '/home/me')).toBe('v1.0.0');
    expect(versionLine('  \n', 'codex-cli 0.172.0\n', '/home/me')).toBe('codex-cli 0.172.0');
    expect(versionLine('', '', '/home/me')).toBeNull();
  });

  it('drops colors and control characters, hides the home directory and cuts it short', () => {
    expect(versionLine('\u001b[1;32mtool\u001b[0m 2.0\u0007\r\n', '', '/home/me')).toBe('tool 2.0');
    expect(versionLine('tool 1.0 (/home/me/.local/bin/tool)', '', '/home/me')).toBe(
      'tool 1.0 (~/.local/bin/tool)',
    );
    const long = versionLine('x'.repeat(500), '', '/home/me') ?? '';
    expect(long).toHaveLength(CLI_VERSION_MAX);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('CliChecks', () => {
  /** An adapter of `cli` starting `bin`. */
  const adapter = (cli: string, bin?: string, readOnly = false): AgentAdapter => ({
    cli,
    ...(bin === undefined ? {} : { bin }),
    supportsReadOnly: readOnly,
    start: () => {
      throw new Error('never started');
    },
  });

  it('checks every CLI in the background, keeping what it found', async () => {
    const dir = tmpDir('ares1-cli-');
    script(join(dir, 'tool'), 'echo tool 1.0');
    const checks = new CliChecks(
      [adapter('tool', 'tool', true), adapter('gone', 'gone'), new FakeAdapter(() => done())],
      { pathEnv: dir, home: NO_HOME, now: () => Date.parse('2026-12-04T08:00:00.000Z') },
    );
    const unchecked = {
      found: null,
      path: null,
      version: null,
      problem: null,
      checkedAt: null,
    };
    expect(checks.list()).toEqual([
      { cli: 'tool', readOnly: true, bin: 'tool', ...unchecked, checking: false },
      { cli: 'gone', readOnly: false, bin: 'gone', ...unchecked, checking: false },
      { cli: 'fake', readOnly: true, bin: null, ...unchecked, checking: false },
    ]);

    const first = checks.refresh();
    // A second ask while it goes on joins it.
    expect(checks.refresh()).toBe(first);
    expect(checks.checking).toBe(true);
    expect(checks.list().map((c) => c.checking)).toEqual([true, true, false]);
    await first;

    const checkedAt = '2026-12-04T08:00:00.000Z';
    expect(checks.checking).toBe(false);
    expect(checks.list()).toEqual([
      {
        cli: 'tool',
        readOnly: true,
        bin: 'tool',
        found: true,
        path: join(dir, 'tool'),
        version: 'tool 1.0',
        problem: null,
        checkedAt,
        checking: false,
      },
      {
        cli: 'gone',
        readOnly: false,
        bin: 'gone',
        found: false,
        path: null,
        version: null,
        problem: 'not_found',
        checkedAt,
        checking: false,
      },
      // An adapter that starts no executable is never checked.
      { cli: 'fake', readOnly: true, bin: null, ...unchecked, checking: false },
    ]);

    // Installed since: the next check finds it.
    script(join(dir, 'gone'), 'echo gone 2.0');
    await checks.refresh();
    expect(checks.list()[1]).toMatchObject({ found: true, version: 'gone 2.0', problem: null });
  });

  it('stops a check going on, keeping nothing of it', async () => {
    const dir = tmpDir('ares1-cli-');
    script(join(dir, 'slow'), 'exec sleep 30');
    const checks = new CliChecks([adapter('slow', 'slow')], { pathEnv: dir });
    const check = checks.refresh();
    expect(checks.checking).toBe(true);
    const started = Date.now();
    await checks.stop();
    await check;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(checks.list()[0]).toMatchObject({ found: null, checking: false });
    // Stopped for good.
    await checks.refresh();
    expect(checks.checking).toBe(false);
  });
});
