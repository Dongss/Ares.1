import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SLEEP_CHECK_MS, SLEEP_GAP_MS, SLEEP_MERGE_MS } from '../src/config/flow.js';
import { SleepWatch } from '../src/host/sleep-watch.js';
import { setLang } from '../src/i18n.js';
import { Store } from '../src/store/store.js';
import { fakeSleepTimer, type Harness, harness, tmpDir } from './helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** When the tests' watches start. */
const T0 = Date.parse('2026-11-25T10:50:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

const stores: Store[] = [];
let h: Harness | undefined;

afterEach(async () => {
  setLang('zh');
  for (const store of stores.splice(0)) store.close();
  await h?.close();
  h = undefined;
});

function newStore(): Store {
  const store = new Store(join(tmpDir('ares1-sleep-'), 'ares1.db'));
  stores.push(store);
  return store;
}

/**
 * A watch on `store` with a clock the test moves (milliseconds after T0) and a timer it fires: `at`
 * looks at the clock at a time, as the timer would once the machine is awake; `awakeUntil` looks
 * every SLEEP_CHECK_MS from the last look on, as an awake machine's timer does.
 */
function setup(store: Pick<Store, 'event'> = newStore()) {
  let clock = T0;
  const timer = fakeSleepTimer();
  const warnings: string[] = [];
  const watch = new SleepWatch({
    store,
    now: () => clock,
    timer: timer.timer,
    warn: (message) => warnings.push(message),
  });
  const at = (ms: number) => {
    clock = T0 + ms;
    timer.tick();
  };
  return {
    watch,
    timer,
    warnings,
    at,
    awakeUntil: (ms: number) => {
      while (clock + SLEEP_CHECK_MS <= T0 + ms) at(clock - T0 + SLEEP_CHECK_MS);
    },
    /** Starts the watch at `ms` after T0. */
    startAt: (ms = 0) => {
      clock = T0 + ms;
      watch.start();
    },
    now: () => clock - T0,
  };
}

const sleptIn = (store: Store) => store.listGlobalEventsOfType('master.slept').map((e) => e.data);

describe('SleepWatch', () => {
  it('records nothing while the looks at the clock come in time, or a little late', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    expect(w.timer.timers.map((t) => t.ms)).toEqual([SLEEP_CHECK_MS]);
    w.awakeUntil(2 * HOUR);
    // A busy Master's look comes late, but not a sleep's late.
    w.at(w.now() + SLEEP_GAP_MS);
    w.awakeUntil(3 * HOUR);
    w.watch.stop();
    expect(sleptIn(store)).toEqual([]);
    expect(w.warnings).toEqual([]);
  });

  it('records a gap of over SLEEP_GAP_MS as a sleep from the look before to the look after, once the machine has stayed awake', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    w.at(30_000);
    w.at(30_000 + 8 * HOUR);
    // The next sleep could still be part of it.
    expect(sleptIn(store)).toEqual([]);
    w.awakeUntil(30_000 + 8 * HOUR + SLEEP_MERGE_MS);
    expect(sleptIn(store)).toEqual([]);
    w.at(w.now() + SLEEP_CHECK_MS);
    expect(sleptIn(store)).toEqual([{ from: iso(30_000), to: iso(30_000 + 8 * HOUR) }]);
    // Recorded once.
    w.awakeUntil(10 * HOUR);
    w.watch.stop();
    expect(sleptIn(store)).toHaveLength(1);

    // Just over the gap is a sleep.
    const short = newStore();
    const s = setup(short);
    s.startAt(0);
    s.at(SLEEP_GAP_MS + 1);
    s.watch.stop();
    expect(sleptIn(short)).toEqual([{ from: iso(0), to: iso(SLEEP_GAP_MS + 1) }]);
  });

  it('joins the sleeps a night of DarkWakes cuts into one', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    w.at(30_000);
    // Asleep from 30 s on, the machine wakes every quarter of an hour: at some wakes its timer
    // fires once, at others twice (a wake of more than SLEEP_CHECK_MS).
    let t = 30_000;
    for (let i = 0; i < 40; i++) {
      t += 15 * MIN;
      w.at(t);
      if (i % 2 === 1) {
        t += SLEEP_CHECK_MS;
        w.at(t);
      }
    }
    const woke = t + 15 * MIN;
    w.at(woke);
    w.awakeUntil(woke + SLEEP_MERGE_MS + SLEEP_CHECK_MS);
    expect(sleptIn(store)).toEqual([{ from: iso(30_000), to: iso(woke) }]);
  });

  it('joins a sleep that begins at most SLEEP_MERGE_MS after the last ended, and keeps apart one that begins later', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    w.at(HOUR);
    // Awake for SLEEP_MERGE_MS, then asleep again: the same sleep.
    w.awakeUntil(HOUR + SLEEP_MERGE_MS);
    w.at(3 * HOUR);
    w.awakeUntil(3 * HOUR + SLEEP_MERGE_MS + SLEEP_CHECK_MS);
    expect(sleptIn(store)).toEqual([{ from: iso(0), to: iso(3 * HOUR) }]);
    // Awake longer: another.
    const fell = w.now();
    w.at(fell + 2 * HOUR);
    w.watch.stop();
    expect(sleptIn(store)).toEqual([
      { from: iso(0), to: iso(3 * HOUR) },
      { from: iso(fell), to: iso(fell + 2 * HOUR) },
    ]);
  });

  it('records the sleep not recorded yet when it stops, and looks no more', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    w.at(30_000);
    w.at(30_000 + 3 * HOUR);
    expect(w.timer.active()).toBe(true);
    w.watch.stop();
    expect(w.timer.active()).toBe(false);
    const recorded = [{ from: iso(30_000), to: iso(30_000 + 3 * HOUR) }];
    expect(sleptIn(store)).toEqual(recorded);
    // Stopped for good: a look, a second stop or a start again records nothing.
    w.at(10 * HOUR);
    w.watch.check();
    w.watch.stop();
    w.watch.start();
    expect(w.timer.timers).toHaveLength(1);
    expect(sleptIn(store)).toEqual(recorded);
  });

  it('only takes the time at its first look: the time the Master did not run is no sleep', () => {
    const store = newStore();
    const first = setup(store);
    first.startAt(0);
    first.awakeUntil(10 * MIN);
    first.watch.stop();
    // Not started yet: nothing to compare with.
    const next = setup(store);
    next.watch.check();
    // The next Master starts ten hours later.
    next.startAt(10 * HOUR + 10 * MIN);
    next.awakeUntil(11 * HOUR);
    next.watch.stop();
    expect(sleptIn(store)).toEqual([]);
  });

  it('records the sleep before the clock was set back, and none for the jump', () => {
    const store = newStore();
    const w = setup(store);
    w.startAt(0);
    w.at(HOUR);
    w.at(20 * MIN);
    expect(sleptIn(store)).toEqual([{ from: iso(0), to: iso(HOUR) }]);
    w.awakeUntil(2 * HOUR);
    w.watch.stop();
    expect(sleptIn(store)).toHaveLength(1);
  });

  it('writes down a sleep it could not record, and never throws', () => {
    setLang('en');
    const w = setup({
      event: () => {
        throw new Error('database is locked');
      },
    });
    w.startAt(0);
    w.at(HOUR);
    expect(() => w.watch.stop()).not.toThrow();
    expect(w.warnings).toEqual([
      `[sleep] Could not record that the machine slept from ${iso(0)} to ${iso(HOUR)}: database is locked`,
    ]);
    expect(w.warnings[0]).not.toMatch(/[一-鿿]/);
  });
});

describe('the Master', () => {
  it('records the sleeps of the machine it runs on, the one not recorded yet when it closes', async () => {
    let clock = T0;
    const timer = fakeSleepTimer();
    h = await harness({ master: { now: () => clock, sleepTimer: timer.timer } });
    const t = h;
    expect(timer.timers.map((x) => x.ms)).toEqual([SLEEP_CHECK_MS]);
    const look = (ms: number) => {
      clock += ms;
      timer.tick();
    };
    look(SLEEP_CHECK_MS);
    look(9 * HOUR);
    const woke = clock;
    for (let awake = 0; awake <= SLEEP_MERGE_MS; awake += SLEEP_CHECK_MS) look(SLEEP_CHECK_MS);
    const night = {
      from: new Date(woke - 9 * HOUR).toISOString(),
      to: new Date(woke).toISOString(),
    };
    expect(t.master.store.listGlobalEventsOfType('master.slept').map((e) => e.data)).toEqual([
      night,
    ]);

    const fell = clock;
    look(2 * HOUR);
    await t.close();
    h = undefined;
    expect(timer.active()).toBe(false);
    const store = new Store(t.master.paths.dbFile);
    stores.push(store);
    expect(sleptIn(store)).toEqual([
      night,
      { from: new Date(fell).toISOString(), to: new Date(fell + 2 * HOUR).toISOString() },
    ]);
  });
});
