// Tells when the machine the Master runs on slept, and records it. The Master looks at the clock
// every SLEEP_CHECK_MS. Its timers run on a clock that stops while the machine sleeps, so a look
// due during a sleep comes only once the machine is awake again: two looks more than SLEEP_GAP_MS
// apart on the wall clock mean the machine slept from the earlier look to the later one. A
// sleeping Mac wakes for a few seconds every quarter of an hour (DarkWake), cutting a night into
// many such gaps: a sleep that begins at most SLEEP_MERGE_MS after the last one ended is the same
// sleep, so a sleep is recorded (the global event `master.slept`) only once the machine has stayed
// awake longer than that after it, or when the Master closes. The time the Master did not run is no
// sleep, for nothing can tell: the first look after a start only takes the time.

import { SLEEP_CHECK_MS, SLEEP_GAP_MS, SLEEP_MERGE_MS } from '../config/flow.js';
import { t } from '../i18n.js';
import type { Store } from '../store/store.js';
import { errorMessage } from '../util.js';

/** The data of the global event `master.slept`: when the machine went to sleep and woke (ISO). */
export interface MasterSlept {
  /** The last look at the clock before the sleep. */
  from: string;
  /** The first look after it: the machine was awake again. */
  to: string;
}

/** The timer that looks at the clock; tests fire it themselves. */
export interface SleepWatchTimer {
  /** Calls `fn` every `ms` until cleared. */
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
}

export interface SleepWatchOptions {
  store: Pick<Store, 'event'>;
  /** The wall clock, in epoch milliseconds (default Date.now). */
  now?: () => number;
  /** Default setInterval, which never holds a closing Master up. */
  timer?: SleepWatchTimer;
  /** Where a sleep that could not be recorded is written (default console.warn). */
  warn?: (message: string) => void;
}

const realTimer: SleepWatchTimer = {
  set: (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return timer;
  },
  clear: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

/** A sleep seen but not recorded yet, in epoch milliseconds. */
interface Sleep {
  from: number;
  to: number;
}

/** Looks at the clock from `start` until `stop`, recording each sleep of the machine once. */
export class SleepWatch {
  private readonly now: () => number;
  private readonly timer: SleepWatchTimer;
  private readonly warn: (message: string) => void;
  private handle: unknown;
  private running = false;
  private stopped = false;
  /** The last look at the clock. */
  private last = 0;
  /** The latest sleep, until the machine has stayed awake long enough after it. */
  private pending: Sleep | null = null;

  constructor(private readonly opts: SleepWatchOptions) {
    this.now = opts.now ?? Date.now;
    this.timer = opts.timer ?? realTimer;
    this.warn = opts.warn ?? ((message) => console.warn(message));
  }

  /** The first look, which only takes the time, and the timer for the next ones. */
  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.last = this.now();
    this.handle = this.timer.set(() => this.check(), SLEEP_CHECK_MS);
  }

  /** One look at the clock (the timer's). */
  check(): void {
    if (!this.running) return;
    const now = this.now();
    const last = this.last;
    this.last = now;
    if (now < last) {
      // The clock was set back: whatever sleep came before is over, and no gap can be measured.
      this.flush();
      return;
    }
    if (now - last > SLEEP_GAP_MS) {
      const pending = this.pending;
      if (pending && last - pending.to <= SLEEP_MERGE_MS) {
        pending.to = now;
        return;
      }
      this.flush();
      this.pending = { from: last, to: now };
      return;
    }
    if (this.pending && now - this.pending.to > SLEEP_MERGE_MS) this.flush();
  }

  /** Stops looking for good, recording the sleep not recorded yet. */
  stop(): void {
    this.stopped = true;
    if (!this.running) return;
    this.running = false;
    this.timer.clear(this.handle);
    this.handle = undefined;
    this.flush();
  }

  /** Records the pending sleep, if any. Never throws: a failure is only written down. */
  private flush(): void {
    const sleep = this.pending;
    this.pending = null;
    if (!sleep) return;
    const data: MasterSlept = {
      from: new Date(sleep.from).toISOString(),
      to: new Date(sleep.to).toISOString(),
    };
    try {
      this.opts.store.event(null, 'master.slept', { ...data });
    } catch (err) {
      this.warn(
        t({
          zh: `[睡眠] 记录机器从 ${data.from} 到 ${data.to} 的睡眠失败：${errorMessage(err)}`,
          en: `[sleep] Could not record that the machine slept from ${data.from} to ${data.to}: ${errorMessage(err)}`,
        }),
      );
    }
  }
}
