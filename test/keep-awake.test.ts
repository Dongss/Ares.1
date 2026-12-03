import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KeepAwake,
  type KeepAwakeSystem,
  type KeepAwakeUnavailable,
  keepAwakeArgs,
} from '../src/host/keep-awake.js';
import { setLang } from '../src/i18n.js';
import {
  FakeKeepAwakeChild,
  fakeKeepAwake,
  type Harness,
  harness,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

const dirs: string[] = [];
const made: KeepAwake[] = [];
let h: Harness | undefined;

afterEach(async () => {
  setLang('zh');
  for (const k of made.splice(0)) k.stop();
  if (h) await h.close();
  h = undefined;
  // The fakes of a failed test: none is left running.
  for (const dir of dirs.splice(0)) {
    for (const { pid } of calls(dir)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An empty directory, removed after the test. */
function emptyDir(): string {
  const dir = tmpDir('ares1-keep-awake-');
  dirs.push(dir);
  return dir;
}

/**
 * Fake caffeinate and systemd-inhibit in `dir`, to be the only directory on the PATH they are
 * looked up in, so that the real ones never start. Each writes its pid and arguments to
 * `calls.log` and lives as long as the process that started it; with a file `exit-now` in the
 * directory, it ends at once with code 3 instead.
 */
function writeFakes(dir: string): void {
  for (const name of ['caffeinate', 'systemd-inhibit']) {
    const file = join(dir, name);
    writeFileSync(
      file,
      [
        '#!/bin/sh',
        'PATH=/usr/bin:/bin',
        `echo "$$ $*" >> '${join(dir, 'calls.log')}'`,
        `[ -f '${join(dir, 'exit-now')}' ] && exit 3`,
        'while kill -0 $PPID 2>/dev/null; do sleep 0.1; done',
        '',
      ].join('\n'),
    );
    chmodSync(file, 0o755);
  }
}

function fakeBin(): string {
  const dir = emptyDir();
  writeFakes(dir);
  return dir;
}

/** Each start of a fake in `dir`: its pid and its arguments. */
function calls(dir: string): { pid: number; args: string }[] {
  const log = join(dir, 'calls.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const at = line.indexOf(' ');
      return { pid: Number(line.slice(0, at)), args: line.slice(at + 1) };
    });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A KeepAwake on `system`, with the timers of a stand-in system (`timers`, fired by the test
 * only) unless `system` brings its own. keep_awake and the work switch are as `on` says; the
 * events it records and the warnings it writes are kept.
 */
function keepAwake(system: Partial<KeepAwakeSystem>) {
  const timers = fakeKeepAwake();
  const on = { enabled: true, working: true };
  const events: KeepAwakeUnavailable[] = [];
  const warnings: string[] = [];
  let now = 1_000_000;
  const k = new KeepAwake({
    enabled: () => on.enabled,
    working: () => on.working,
    unavailable: (data) => events.push(data),
    system: {
      setTimer: timers.system.setTimer,
      clearTimer: timers.system.clearTimer,
      now: () => now,
      ...system,
      warn: (message) => warnings.push(message),
    },
  });
  made.push(k);
  const advance = (ms: number) => {
    now += ms;
  };
  return { k, on, events, warnings, timers, advance };
}

/** The real spawn, the fakes in `dir` the only programs on the PATH. */
function onFakes(dir: string, platform: NodeJS.Platform = 'darwin'): Partial<KeepAwakeSystem> {
  return { platform, pid: process.pid, env: { PATH: dir } };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('KeepAwake with fake programs', () => {
  it('starts caffeinate -i -s -w <pid> while work is on, and ends it when work is off', async () => {
    const dir = fakeBin();
    const { k, on, events, timers } = keepAwake(onFakes(dir));
    k.refresh();
    await waitFor(() => calls(dir).length === 1, 'caffeinate to start');
    const first = calls(dir)[0]?.pid ?? 0;
    expect(calls(dir)[0]?.args).toBe(`-i -s -w ${process.pid}`);
    expect(k.state()).toEqual({ state: 'active', reason: null, program: 'caffeinate' });
    // Taken already: no second one.
    k.refresh();
    await tick();
    expect(calls(dir)).toHaveLength(1);

    on.working = false;
    k.refresh();
    expect(k.state()).toEqual({ state: 'off', reason: 'not_working', program: 'caffeinate' });
    await waitFor(() => !alive(first), 'caffeinate to end');
    // Ended by the KeepAwake: not started again.
    expect(timers.pending()).toEqual([]);

    on.working = true;
    k.refresh();
    await waitFor(() => calls(dir).length === 2, 'caffeinate to start again');
    expect(k.state().state).toBe('active');
    k.stop();
    await waitFor(() => !alive(calls(dir)[1]?.pid ?? 0), 'caffeinate to end on stop');
    expect(k.state()).toEqual({ state: 'off', reason: 'stopped', program: 'caffeinate' });
    expect(timers.pending()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('starts systemd-inhibit on Linux, blocking idle and sleep while the Master lives', async () => {
    const dir = fakeBin();
    const { k } = keepAwake(onFakes(dir, 'linux'));
    k.refresh();
    await waitFor(() => calls(dir).length === 1, 'systemd-inhibit to start');
    const args = calls(dir)[0]?.args ?? '';
    expect(args).toMatch(
      /^--what=idle:sleep --who=ares1 --why=\S+ --mode=block \/bin\/sh -c while kill -0 /,
    );
    expect(args).toContain(`kill -0 ${process.pid} `);
    expect(k.state()).toEqual({ state: 'active', reason: null, program: 'systemd-inhibit' });
    k.stop();
    await waitFor(() => !alive(calls(dir)[0]?.pid ?? 0), 'systemd-inhibit to end');
  });

  it("holds systemd-inhibit's lock with a command that ends once the Master is gone", async () => {
    const gone = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' });
    const linux = keepAwakeArgs('linux', Number(gone.stdout.trim()));
    expect(linux.slice(-3, -1)).toEqual(['/bin/sh', '-c']);
    const script = linux.at(-1) as string;
    // Never `sleep infinity`, which would hold the lock on after a kill -9.
    expect(script).not.toContain('infinity');
    expect(spawnSync('/bin/sh', ['-c', script], { timeout: 5_000 }).status).toBe(0);

    // While the Master (here the test) and its parent live, it goes on.
    const live = spawn('/bin/sh', ['-c', keepAwakeArgs('linux', process.pid).at(-1) as string]);
    const exited = new Promise((resolve) => live.once('exit', resolve));
    await new Promise((r) => setTimeout(r, 300));
    expect(live.exitCode).toBeNull();
    live.kill('SIGKILL');
    await exited;
  });

  it('starts the program again after it ended by itself, waiting longer each time', async () => {
    const dir = fakeBin();
    const { k, timers, warnings } = keepAwake(onFakes(dir));
    k.refresh();
    await waitFor(() => calls(dir).length === 1, 'caffeinate to start');
    process.kill(calls(dir)[0]?.pid ?? 0, 'SIGKILL');
    await waitFor(() => timers.pending().length === 1, 'a wait to start it again');
    expect(timers.pending()[0]?.ms).toBe(5_000);
    expect(k.state()).toEqual({ state: 'off', reason: 'restarting', program: 'caffeinate' });
    expect(warnings).toEqual(['[防睡眠] caffeinate 自己结束了（信号 SIGKILL），5 秒后重新起']);
    // A reload meanwhile does not cut the wait short.
    k.refresh();
    await tick();
    expect(calls(dir)).toHaveLength(1);

    timers.fire();
    await waitFor(() => calls(dir).length === 2, 'caffeinate to start again');
    expect(k.state().state).toBe('active');

    // From now on it ends at once: each wait is twice as long as the last.
    writeFileSync(join(dir, 'exit-now'), '');
    process.kill(calls(dir)[1]?.pid ?? 0, 'SIGKILL');
    await waitFor(() => timers.pending().length === 1, 'the second wait');
    expect(timers.pending()[0]?.ms).toBe(10_000);
    timers.fire();
    await waitFor(
      () => timers.pending().length === 1 && calls(dir).length === 3,
      'the third start and wait',
    );
    expect(timers.pending()[0]?.ms).toBe(20_000);
    expect(warnings.at(-1)).toBe('[防睡眠] caffeinate 自己结束了（退出码 3），20 秒后重新起');
  });

  it('starts nothing with keep_awake off, and takes the lock once it is turned on', async () => {
    const dir = fakeBin();
    const { k, on, events } = keepAwake(onFakes(dir));
    on.enabled = false;
    k.refresh();
    await new Promise((r) => setTimeout(r, 100));
    expect(calls(dir)).toEqual([]);
    expect(k.state()).toEqual({ state: 'off', reason: 'disabled', program: 'caffeinate' });

    on.enabled = true;
    k.refresh();
    await waitFor(() => calls(dir).length === 1, 'caffeinate to start');
    on.enabled = false;
    k.refresh();
    await waitFor(() => !alive(calls(dir)[0]?.pid ?? 0), 'caffeinate to end');
    expect(k.state().reason).toBe('disabled');
    expect(events).toEqual([]);
  });

  it('records once that the program is missing, without failing, and uses it once there', async () => {
    const dir = emptyDir();
    const { k, events } = keepAwake(onFakes(dir));
    k.refresh();
    k.refresh();
    expect(k.state()).toEqual({
      state: 'unavailable',
      reason: 'program_missing',
      program: 'caffeinate',
    });
    expect(events).toEqual([
      { platform: 'darwin', reason: 'program_missing', program: 'caffeinate' },
    ]);

    // Installed since: the next look finds it, with no second event.
    writeFakes(dir);
    k.refresh();
    await waitFor(() => calls(dir).length === 1, 'caffeinate to start');
    expect(k.state().state).toBe('active');
    expect(events).toHaveLength(1);
  });
});

describe('KeepAwake on a stand-in system', () => {
  it('records once that the platform is not supported, starts nothing and never throws', () => {
    const fake = fakeKeepAwake({ platform: 'win32' });
    const { k, events } = keepAwake(fake.system);
    k.refresh();
    k.refresh();
    expect(fake.children).toEqual([]);
    expect(k.state()).toEqual({
      state: 'unavailable',
      reason: 'unsupported_platform',
      program: null,
    });
    expect(events).toEqual([{ platform: 'win32', reason: 'unsupported_platform' }]);
    // keep_awake off says so rather than that it cannot.
    const off = keepAwake(fake.system);
    off.on.enabled = false;
    off.k.refresh();
    expect(off.k.state()).toEqual({ state: 'off', reason: 'disabled', program: null });
    expect(off.events).toEqual([]);
  });

  it('doubles the wait up to five minutes, and starts over once the program ran a while', () => {
    const fake = fakeKeepAwake();
    const { k, advance } = keepAwake(fake.system);
    k.refresh();
    expect(fake.running()).toHaveLength(1);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      fake.running()[0]?.exit(1);
      expect(fake.pending()).toHaveLength(1);
      waits.push(fake.pending()[0]?.ms ?? 0);
      fake.fire();
      expect(fake.running()).toHaveLength(1);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    // Ran five minutes before it ended: back to the first wait.
    advance(5 * 60_000);
    fake.running()[0]?.exit(0);
    expect(fake.pending()[0]?.ms).toBe(5_000);
  });

  it('takes a program gone since it was looked up for a missing one', async () => {
    const fake = fakeKeepAwake({
      spawn: (command, args) => {
        const child = new FakeKeepAwakeChild(command, args);
        queueMicrotask(() =>
          child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })),
        );
        return child;
      },
    });
    const { k, events } = keepAwake(fake.system);
    k.refresh();
    await tick();
    expect(k.state()).toMatchObject({ state: 'unavailable', reason: 'program_missing' });
    expect(events).toEqual([
      { platform: 'darwin', reason: 'program_missing', program: 'caffeinate' },
    ]);
    expect(fake.pending()).toEqual([]);
  });

  it('waits and tries again when starting the program throws', () => {
    const fake = fakeKeepAwake({
      spawn: () => {
        throw new Error('spawn EAGAIN');
      },
    });
    const { k, warnings } = keepAwake(fake.system);
    expect(() => k.refresh()).not.toThrow();
    expect(fake.pending().map((t) => t.ms)).toEqual([5_000]);
    expect(k.state().reason).toBe('restarting');
    expect(warnings[0]).toContain('spawn EAGAIN');
  });

  it('starts nothing again once stopped, not even when a wait fires late', () => {
    const fake = fakeKeepAwake();
    const { k } = keepAwake(fake.system);
    k.refresh();
    fake.running()[0]?.exit(1);
    const [wait] = fake.pending();
    k.stop();
    expect(fake.pending()).toEqual([]);
    wait?.fn();
    k.refresh();
    expect(fake.children).toHaveLength(1);
    expect(k.state()).toEqual({ state: 'off', reason: 'stopped', program: 'caffeinate' });
  });

  it('writes its warnings and the reason it gives systemd-inhibit in English too', () => {
    setLang('en');
    const fake = fakeKeepAwake();
    const { k, warnings } = keepAwake(fake.system);
    k.refresh();
    fake.running()[0]?.exit(2);
    expect(warnings).toEqual([
      '[keep awake] caffeinate ended by itself (exit code 2); starting it again in 5 seconds',
    ]);
    const linux = keepAwakeArgs('linux', 1).join(' ');
    expect(linux).toContain('--why=Ares.1 is switched on to work');
    expect(linux).not.toMatch(/[一-鿿]/);
  });
});

describe('the Master and the lock against sleep', () => {
  it('takes the lock at start, and follows the work switch, keep_awake and closing', async () => {
    const fake = fakeKeepAwake();
    h = await harness({ master: { keepAwake: fake.system, watchConfig: false } });
    const t = h;
    expect(fake.children.map((c) => [c.command, c.args])).toEqual([
      ['/fake/bin/caffeinate', ['-i', '-s', '-w', '4242']],
    ]);
    expect(t.master.keepAwake.state().state).toBe('active');

    t.master.engine.setWorking(false);
    expect(fake.running()).toEqual([]);
    expect(fake.children[0]?.killedWith).toBe('SIGTERM');
    t.master.engine.setWorking(true);
    expect(fake.running()).toHaveLength(1);

    // A reload of config.yaml takes the lock or lets it go at once.
    writeFile(join(t.home, 'config.yaml'), 'keep_awake: false\n');
    expect(t.master.configWatcher.reload()).toBe(true);
    expect(fake.running()).toEqual([]);
    expect(t.master.keepAwake.state().reason).toBe('disabled');
    writeFile(join(t.home, 'config.yaml'), 'keep_awake: true\n');
    expect(t.master.configWatcher.reload()).toBe(true);
    expect(fake.running()).toHaveLength(1);

    await t.close();
    h = undefined;
    expect(fake.running()).toEqual([]);
    expect(fake.children).toHaveLength(3);
    expect(fake.children.every((c) => c.killedWith === 'SIGTERM')).toBe(true);
    // Ended by the Master, never started again.
    expect(fake.pending()).toEqual([]);
    expect(t.master.keepAwake.state().reason).toBe('stopped');
  });

  it('takes no lock at start with work switched off, nor with keep_awake off', async () => {
    const home = tmpDir('ares1-home-');
    h = await harness({ home, master: { keepAwake: fakeKeepAwake().system } });
    h.master.engine.setWorking(false);
    await h.close();
    h = undefined;
    const off = fakeKeepAwake();
    h = await harness({ home, master: { keepAwake: off.system } });
    expect(off.children).toEqual([]);
    expect(h.master.keepAwake.state().reason).toBe('not_working');
    await h.close();
    h = undefined;

    const disabled = fakeKeepAwake();
    h = await harness({ config: 'keep_awake: false\n', master: { keepAwake: disabled.system } });
    expect(disabled.children).toEqual([]);
    expect(h.master.keepAwake.state().reason).toBe('disabled');
  });

  it('records master.keep_awake_unavailable once a start when it cannot keep the machine awake', async () => {
    const fake = fakeKeepAwake({ platform: 'win32' });
    h = await harness({ master: { keepAwake: fake.system, watchConfig: false } });
    const t = h;
    t.master.engine.setWorking(false);
    t.master.engine.setWorking(true);
    expect(t.master.configWatcher.reload()).toBe(true);
    const unavailable = () =>
      (h?.master.store.listGlobalEventsOfType('master.keep_awake_unavailable') ?? []).map(
        (e) => e.data,
      );
    expect(unavailable()).toEqual([{ platform: 'win32', reason: 'unsupported_platform' }]);
    expect(fake.children).toEqual([]);
    await t.close();
    h = undefined;

    // The next start tells again.
    const missing = fakeKeepAwake({ findProgram: () => null });
    h = await harness({ home: t.home, master: { keepAwake: missing.system } });
    expect(unavailable()).toEqual([
      { platform: 'win32', reason: 'unsupported_platform' },
      { platform: 'darwin', reason: 'program_missing', program: 'caffeinate' },
    ]);
  });
});
