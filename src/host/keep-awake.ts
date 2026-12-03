// Keeps the machine the Master runs on from sleeping while it has work to do. While config.yaml's
// keep_awake is on and the work switch too, a child process holds the system's lock against
// sleep: `caffeinate -i -s -w <pid>` on macOS, `systemd-inhibit --what=idle:sleep` on Linux. It
// is ended when either is turned off or the Master closes, and follows the Master's pid by
// itself, so that a Master that crashes or is killed leaves no lock behind. One that ends by
// itself is started again after a wait that grows with each end in a row. A new Master (after an
// upgrade, a restart) takes the lock anew. Elsewhere, or without the program on the PATH, nothing
// fails: the state says it cannot, and one global event a start tells a human.

import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import type {
  KeepAwakeOffReason,
  KeepAwakeUnavailableReason,
  KeepAwakeView,
} from '../api/types.js';
import { brandName } from '../brand.js';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';
import { findInPath } from '../verify/commands.js';

/** The data of the global event `master.keep_awake_unavailable`. */
export type KeepAwakeUnavailable = {
  platform: string;
  reason: KeepAwakeUnavailableReason;
  /** The program not found on the PATH; only with `program_missing`. */
  program?: string;
};

/** What KeepAwake needs of the process holding the lock; a ChildProcess has it. */
export interface KeepAwakeChild {
  kill(signal?: NodeJS.Signals): boolean;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  /** Lets the Master's process end without waiting for it. */
  unref?(): void;
}

export type KeepAwakeSpawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => KeepAwakeChild;

/** How long to wait before starting the program again after it ended by itself. */
export interface KeepAwakeBackoff {
  /** The first wait. */
  firstMs: number;
  /** Each end in a row doubles the wait, up to this. */
  maxMs: number;
  /** A program that ran this long before it ended starts the waits over from `firstMs`. */
  resetAfterMs: number;
}

export const KEEP_AWAKE_BACKOFF: KeepAwakeBackoff = {
  firstMs: 5_000,
  maxMs: 5 * 60_000,
  resetAfterMs: 5 * 60_000,
};

/** The parts of the system KeepAwake uses; tests replace them. */
export interface KeepAwakeSystem {
  platform: NodeJS.Platform;
  /** The Master's pid: the lock goes with it, should the Master end without closing. */
  pid: number;
  /** The environment the program is looked up (PATH) and started in. */
  env: NodeJS.ProcessEnv;
  /** Starts the program (child_process.spawn). */
  spawn: KeepAwakeSpawn;
  /** The program's path on the PATH of `env`; null when it is not there. */
  findProgram: (name: string, env: NodeJS.ProcessEnv) => string | null;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** The clock, in epoch milliseconds. */
  now: () => number;
  backoff: KeepAwakeBackoff;
  /** Where what went wrong is written (console.warn; the Master's output). */
  warn: (message: string) => void;
}

export interface KeepAwakeOptions {
  /** config.yaml's keep_awake, as it is now. */
  enabled: () => boolean;
  /** The work switch, as it is now. */
  working: () => boolean;
  /**
   * The lock cannot be had on this machine: record `master.keep_awake_unavailable`. Called at
   * most once in the life of a KeepAwake, that is, once a start of the Master.
   */
  unavailable: (data: KeepAwakeUnavailable) => void;
  /** Replaces parts of the system (tests); the rest is the real one. */
  system?: Partial<KeepAwakeSystem>;
}

function defaultSystem(): KeepAwakeSystem {
  return {
    platform: process.platform,
    pid: process.pid,
    env: process.env,
    spawn: (command, args, options) => nodeSpawn(command, args, options),
    findProgram: findInPath,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      // A wait to start the lock again never holds a closing Master up.
      timer.unref();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    now: Date.now,
    backoff: KEEP_AWAKE_BACKOFF,
    warn: (message) => console.warn(message),
  };
}

/** The program holding the lock on `platform`; null where the Master cannot hold one. */
export function keepAwakeProgram(platform: NodeJS.Platform): string | null {
  if (platform === 'darwin') return 'caffeinate';
  if (platform === 'linux') return 'systemd-inhibit';
  return null;
}

/**
 * How often the command systemd-inhibit holds the lock for looks whether the Master and
 * systemd-inhibit are still there, in seconds.
 */
const LINUX_WATCH_SECONDS = 10;

/**
 * The arguments of `keepAwakeProgram(platform)` holding the lock for as long as the process
 * `pid` lives, or until it is ended.
 * - macOS: `-i` keeps the system from idle sleep, `-s` from sleep altogether while on AC power,
 *   `-w` ends caffeinate with the process.
 * - Linux: systemd-inhibit holds the lock while its command runs. The command looks every few
 *   seconds whether the Master is still there, so that a Master killed with SIGKILL leaves no
 *   lock; and whether systemd-inhibit is ($PPID, fixed when the shell starts): ending
 *   systemd-inhibit releases the lock at once, but leaves its command running otherwise.
 */
export function keepAwakeArgs(platform: NodeJS.Platform, pid: number): string[] {
  if (platform === 'darwin') return ['-i', '-s', '-w', String(pid)];
  return [
    '--what=idle:sleep',
    '--who=ares1',
    `--why=${t({
      zh: `${brandName()}的工作开关开着，有活要做`,
      en: `${brandName()} is switched on to work`,
    })}`,
    '--mode=block',
    '/bin/sh',
    '-c',
    `while kill -0 ${pid} 2>/dev/null && kill -0 $PPID 2>/dev/null; do sleep ${LINUX_WATCH_SECONDS}; done`,
  ];
}

/** "exit code 1" / "signal SIGKILL" / the spawn error, for the warning. */
function endOf(err: Error | null, code: number | null, signal: NodeJS.Signals | null): string {
  if (err) return errorMessage(err);
  if (signal) return t({ zh: `信号 ${signal}`, en: `signal ${signal}` });
  return t({ zh: `退出码 ${code ?? '?'}`, en: `exit code ${code ?? '?'}` });
}

function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return t({ zh: `${s} 秒`, en: s === 1 ? '1 second' : `${s} seconds` });
}

/**
 * Holds the lock against sleep only while keep_awake is on, the work switch is on and the Master
 * runs (`refresh` after each of them changes, `stop` when it closes).
 */
export class KeepAwake {
  private readonly sys: KeepAwakeSystem;
  private child: KeepAwakeChild | undefined;
  /** When `child` started (`sys.now`). */
  private childStartedAt = 0;
  /** The wait before starting the program again after it ended by itself. */
  private retryTimer: unknown;
  private retrying = false;
  /** The next of those waits. */
  private delayMs: number;
  /** Why the lock is not held though it could be, when no child runs nor waits to start. */
  private offReason: KeepAwakeOffReason = 'not_working';
  private unavailable: KeepAwakeUnavailableReason | null = null;
  /** `master.keep_awake_unavailable` was recorded. */
  private told = false;
  private stopped = false;

  constructor(private readonly opts: KeepAwakeOptions) {
    this.sys = { ...defaultSystem(), ...opts.system };
    this.delayMs = this.sys.backoff.firstMs;
  }

  /** Whether the lock is held now, and why not. */
  state(): KeepAwakeView {
    const program = keepAwakeProgram(this.sys.platform);
    if (this.stopped) return { state: 'off', reason: 'stopped', program };
    if (this.unavailable) return { state: 'unavailable', reason: this.unavailable, program };
    if (this.child && program) return { state: 'active', reason: null, program };
    if (this.retrying) return { state: 'off', reason: 'restarting', program };
    return { state: 'off', reason: this.offReason, program };
  }

  /**
   * Takes the lock or lets it go, as keep_awake and the work switch are now. A program ended by
   * itself still waits its turn. Never throws: the Master calls it while the store tells of an
   * event, inside the transaction recording it.
   */
  refresh(): void {
    if (this.stopped) return;
    this.guarded(() => this.apply());
  }

  /** Runs `fn`, writing down what it throws: nothing of the lock may fail the Master. */
  private guarded(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.sys.warn(
        t({
          zh: `[防睡眠] 申请或放开「不要睡眠」失败：${errorMessage(err)}`,
          en: `[keep awake] Could not take or release the lock against sleep: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /** Lets the lock go for good: ends the program, and starts it no more. */
  stop(): void {
    this.release('stopped');
    this.stopped = true;
  }

  private apply(): void {
    if (!this.opts.enabled()) {
      this.unavailable = null;
      this.release('disabled');
      return;
    }
    const program = keepAwakeProgram(this.sys.platform);
    if (!program) {
      this.release('disabled');
      this.markUnavailable('unsupported_platform');
      return;
    }
    let path: string | null = null;
    // Holding the lock, it is there; looked up again only before starting it.
    if (!this.child) {
      path = this.sys.findProgram(program, this.sys.env);
      if (!path) {
        this.release('disabled');
        this.markUnavailable('program_missing', program);
        return;
      }
    }
    this.unavailable = null;
    if (!this.opts.working()) {
      this.release('not_working');
      return;
    }
    if (this.child || this.retrying || !path) return;
    this.start(program, path);
  }

  private start(program: string, path: string): void {
    let child: KeepAwakeChild;
    try {
      child = this.sys.spawn(path, keepAwakeArgs(this.sys.platform, this.sys.pid), {
        // Its own process group: a Ctrl-C in the Master's terminal is the Master's to handle.
        detached: true,
        stdio: 'ignore',
        env: this.sys.env,
      });
    } catch (err) {
      this.ended(program, err instanceof Error ? err : new Error(String(err)), null, null);
      return;
    }
    this.child = child;
    this.childStartedAt = this.sys.now();
    child.unref?.();
    // Not when it was ended here (`release` forgets it first), nor at its second event.
    child.once('error', (err) => {
      if (this.child === child) this.guarded(() => this.ended(program, err, null, null));
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) this.guarded(() => this.ended(program, null, code, signal));
    });
  }

  /** The program ended, not ended by this KeepAwake: start it again after a wait. */
  private ended(
    program: string,
    err: Error | null,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const ranMs = this.child ? this.sys.now() - this.childStartedAt : 0;
    this.child = undefined;
    if (this.stopped) return;
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      // Gone since it was looked up.
      this.markUnavailable('program_missing', program);
      return;
    }
    if (ranMs >= this.sys.backoff.resetAfterMs) this.delayMs = this.sys.backoff.firstMs;
    const wait = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.sys.backoff.maxMs);
    this.sys.warn(
      t({
        zh: `[防睡眠] ${program} 自己结束了（${endOf(err, code, signal)}），${seconds(wait)}后重新起`,
        en: `[keep awake] ${program} ended by itself (${endOf(err, code, signal)}); starting it again in ${seconds(wait)}`,
      }),
    );
    this.retrying = true;
    this.retryTimer = this.sys.setTimer(() => {
      this.retryTimer = undefined;
      this.retrying = false;
      this.refresh();
    }, wait);
  }

  /** Ends the program and the wait to start it again; `reason` says why it is not held. */
  private release(reason: KeepAwakeOffReason): void {
    this.offReason = reason;
    if (this.retrying) {
      this.sys.clearTimer(this.retryTimer);
      this.retryTimer = undefined;
      this.retrying = false;
    }
    const child = this.child;
    if (!child) return;
    // Before the kill, so that its exit is not taken for one by itself.
    this.child = undefined;
    try {
      child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
  }

  private markUnavailable(reason: KeepAwakeUnavailableReason, program?: string): void {
    this.unavailable = reason;
    if (this.told) return;
    this.told = true;
    this.opts.unavailable({
      platform: this.sys.platform,
      reason,
      ...(program ? { program } : {}),
    });
  }
}
