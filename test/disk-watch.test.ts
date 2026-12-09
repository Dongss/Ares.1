import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lowDiskScoutText } from '../src/backlog/scouting.js';
import {
  DISK_CHECK_MS,
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  diskEventData,
  diskHealth,
  diskHealthChange,
  diskWaitData,
  diskWaitOf,
  lowDisks,
  waitsForDisk,
} from '../src/config/flow.js';
import { homePaths } from '../src/config/load.js';
import { DiskWatch, diskPaths, realDiskProbe } from '../src/host/disk-watch.js';
import { setLang } from '../src/i18n.js';
import { Store } from '../src/store/store.js';
import type { EventRow } from '../src/store/types.js';
import {
  fakeDiskProbe,
  fakeSleepTimer,
  GiB,
  type Harness,
  harness,
  tmpDir,
  waitFor,
} from './helpers.js';

const stores: Store[] = [];
let h: Harness | undefined;

afterEach(async () => {
  setLang('zh');
  for (const store of stores.splice(0)) store.close();
  await h?.close();
  h = undefined;
});

function newStore(file = join(tmpDir('ares1-disk-'), 'ares1.db')): Store {
  const store = new Store(file);
  stores.push(store);
  return store;
}

const HOME = '/h/.ares1';
const PATHS = homePaths(HOME);

/** A watch on `store` with a fake probe and a timer the test fires; nothing looked at yet. */
function setup(store: Store = newStore()) {
  const disks = fakeDiskProbe();
  const timer = fakeSleepTimer();
  const warnings: string[] = [];
  const watch = new DiskWatch({
    store,
    paths: PATHS,
    probe: disks.probe,
    timer: timer.timer,
    warn: (message) => warnings.push(message),
  });
  return { store, disks, timer, warnings, watch };
}

/** The disks' events, oldest first. */
const diskEvents = (store: Store) =>
  store
    .listGlobalEvents()
    .filter((e) => e.type === DISK_LOW_EVENT || e.type === DISK_OK_EVENT)
    .reverse()
    .map((e) => ({ type: e.type, free: e.data.freeBytes }));

const addRepo = (store: Store, name: string, path: string) =>
  store.createRepo({
    name,
    path,
    targetBranch: 'main',
    verifyCommands: [],
    setupCommands: [],
    mergeMode: 'direct',
  });

describe('diskHealth and diskHealthChange', () => {
  const data = (key: string, freeBytes = GiB) => ({
    key,
    path: key,
    paths: [key],
    freeBytes,
    totalBytes: 100 * GiB,
    lowBytes: DISK_LOW_FREE_BYTES,
    okBytes: DISK_OK_FREE_BYTES,
  });
  const ev = (id: number, type: string, d: Record<string, unknown>, ts = `T${id}`) =>
    ({ id, type, data: d, ts }) satisfies Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>;

  it('reads whether a disk is low, and since when, from its latest event', () => {
    expect(diskHealth([], '/a')).toEqual({ low: false, since: null });
    const events = [
      ev(1, DISK_LOW_EVENT, data('/a')),
      ev(2, DISK_LOW_EVENT, data('/b')),
      ev(3, DISK_OK_EVENT, data('/a', 6 * GiB)),
      ev(5, DISK_LOW_EVENT, data('/a')),
      ev(4, 'master.slept', { key: '/a' }),
    ];
    expect(diskHealth(events, '/a')).toEqual({ low: true, since: 'T5' });
    expect(diskHealth(events, '/b')).toEqual({ low: true, since: 'T2' });
    expect(diskHealth(events, '/c')).toEqual({ low: false, since: null });
    // By id, whatever order they come in.
    expect(diskHealth([...events].reverse(), '/a')).toEqual({ low: true, since: 'T5' });
    expect(diskHealth(events.slice(0, 3), '/a')).toEqual({ low: false, since: null });
    // An event whose data lacks a field is as if it were not there.
    const broken = [...events, ev(6, DISK_OK_EVENT, { key: '/a' })];
    expect(diskHealth(broken, '/a')).toEqual({ low: true, since: 'T5' });
  });

  it('reads the data of the events only when every field has its type', () => {
    expect(diskEventData(data('/a'))).toEqual(data('/a'));
    expect(diskEventData({ ...data('/a'), freeBytes: 'lots' })).toBeNull();
    expect(diskEventData({ ...data('/a'), paths: [1] })).toBeNull();
    expect(diskEventData({ ...data('/a'), key: '' })).toBeNull();
    expect(diskEventData({})).toBeNull();
  });

  it('records low once below the low mark, and fine again only at the ok mark', () => {
    const ok = { low: false, since: null } as const;
    const low = { low: true, since: 'T1' } as const;
    expect(diskHealthChange(ok, { freeBytes: DISK_LOW_FREE_BYTES - 1 })).toBe(DISK_LOW_EVENT);
    expect(diskHealthChange(ok, { freeBytes: DISK_LOW_FREE_BYTES })).toBeNull();
    expect(diskHealthChange(ok, { freeBytes: 0 })).toBe(DISK_LOW_EVENT);
    expect(diskHealthChange(low, { freeBytes: 0 })).toBeNull();
    expect(diskHealthChange(low, { freeBytes: DISK_LOW_FREE_BYTES })).toBeNull();
    expect(diskHealthChange(low, { freeBytes: DISK_OK_FREE_BYTES - 1 })).toBeNull();
    expect(diskHealthChange(low, { freeBytes: DISK_OK_FREE_BYTES })).toBe(DISK_OK_EVENT);
    expect(DISK_OK_FREE_BYTES).toBeGreaterThan(DISK_LOW_FREE_BYTES);
  });
});

describe('lowDisks, waitsForDisk and the wait a queued Run records', () => {
  const data = (key: string, freeBytes = GiB) => ({
    key,
    path: key,
    paths: [key, `${key}/worktrees`],
    freeBytes,
    totalBytes: 100 * GiB,
    lowBytes: DISK_LOW_FREE_BYTES,
    okBytes: DISK_OK_FREE_BYTES,
  });
  const ev = (id: number, type: string, d: Record<string, unknown>, ts = `T${id}`) =>
    ({ id, type, data: d, ts }) satisfies Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>;

  it('lists the disks low now, the one found low first first, as diskHealth reads each', () => {
    expect(lowDisks([])).toEqual([]);
    const events = [
      ev(1, DISK_LOW_EVENT, data('/a')),
      ev(2, DISK_LOW_EVENT, data('/b', 2)),
      ev(3, DISK_OK_EVENT, data('/a', 6 * GiB)),
      ev(4, 'master.slept', { key: '/c' }),
      ev(5, DISK_LOW_EVENT, data('/a', 3)),
      // Its data lacks a field: as if it were not there.
      ev(6, DISK_OK_EVENT, { key: '/b' }),
    ];
    expect(lowDisks(events)).toEqual([
      { ...data('/b', 2), since: 'T2' },
      { ...data('/a', 3), since: 'T5' },
    ]);
    // By id, whatever order they come in.
    expect(lowDisks([...events].reverse())).toEqual(lowDisks(events));
    for (const key of ['/a', '/b', '/c']) {
      expect(lowDisks(events).some((d) => d.key === key)).toBe(diskHealth(events, key).low);
    }
    expect(lowDisks([...events, ev(7, DISK_OK_EVENT, data('/b', 9 * GiB))])).toEqual([
      { ...data('/a', 3), since: 'T5' },
    ]);
  });

  it('holds every queued Run while a disk is low, and none that is not queued', () => {
    const low = lowDisks([ev(1, DISK_LOW_EVENT, data('/a'))]);
    expect(waitsForDisk({ status: 'queued' }, low)).toBe(true);
    expect(waitsForDisk({ status: 'queued' }, [])).toBe(false);
    for (const status of ['running', 'paused', 'blocked', 'waiting_approval'] as const) {
      expect(waitsForDisk({ status }, low)).toBe(false);
    }
  });

  it('waits on the disk found low first, counting the disks low', () => {
    expect(diskWaitOf([])).toBeNull();
    const low = lowDisks([
      ev(1, DISK_LOW_EVENT, data('/b', 2)),
      ev(2, DISK_LOW_EVENT, data('/a', 3)),
    ]);
    const wait = diskWaitOf(low);
    expect(wait).toEqual({
      key: '/b',
      path: '/b',
      freeBytes: 2,
      totalBytes: 100 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
      since: 'T1',
      disks: 2,
    });
    // What run.waiting_disk records reads back the same; a field missing, not at all.
    expect(diskWaitData({ ...wait })).toEqual(wait);
    expect(diskWaitData({ ...wait, since: undefined })).toBeNull();
    expect(diskWaitData({ ...wait, key: '' })).toBeNull();
    expect(diskWaitData({ ...wait, okBytes: -1 })).toBeNull();
    expect(diskWaitData({ ...wait, disks: 1.5 })).toBeNull();
    expect(diskWaitData({})).toBeNull();
  });

  it("words the automatic scout's wait, in either language", () => {
    const low = lowDisks([
      ev(1, DISK_LOW_EVENT, data('/data', 1.5 * GiB)),
      ev(2, DISK_LOW_EVENT, data('/repos')),
    ]);
    expect(lowDiskScoutText(low.slice(0, 1))).toBe(
      '磁盘空间偏低（/data 所在的磁盘只剩 1.50 GB），等空间恢复',
    );
    expect(lowDiskScoutText(low)).toBe(
      '磁盘空间偏低（/data 所在的磁盘只剩 1.50 GB，还有 1 个磁盘也偏低），等空间恢复',
    );
    setLang('en');
    const texts = [lowDiskScoutText(low.slice(0, 1)), lowDiskScoutText(low)];
    expect(texts).toEqual([
      'Low on disk space (only 1.50 GB left on the disk of /data); waiting for room',
      'Low on disk space (only 1.50 GB left on the disk of /data, and 1 more disk is low); waiting for room',
    ]);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });
});

describe('diskPaths', () => {
  it('goes through the data directory, its worktrees/ and tmp/, then the repos, each once', () => {
    expect(diskPaths(PATHS, ['/r/b', '/r/a/', '/r/b', `${HOME}/`])).toEqual([
      HOME,
      `${HOME}/worktrees`,
      `${HOME}/tmp`,
      '/r/b',
      '/r/a',
    ]);
  });
});

describe('DiskWatch', () => {
  it('records a disk low once, nothing between the marks, and fine again above the ok mark', async () => {
    const { store, disks, watch, warnings } = setup();
    await watch.check();
    expect(diskEvents(store)).toEqual([]);
    expect(watch.disks()).toEqual([
      {
        key: HOME,
        paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`],
        freeBytes: 100 * GiB,
        totalBytes: 500 * GiB,
        low: false,
        lowSince: null,
      },
    ]);

    disks.room(GiB);
    await watch.check();
    const [lowEvent] = store.listGlobalEventsOfType(DISK_LOW_EVENT);
    expect(lowEvent?.data).toEqual({
      key: HOME,
      path: HOME,
      paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`],
      freeBytes: GiB,
      totalBytes: 500 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
    });
    expect(watch.disks()[0]).toMatchObject({ low: true, lowSince: lowEvent?.ts, freeBytes: GiB });

    // Still low, lower still, or between the two marks: nothing more.
    await watch.check();
    disks.room(GiB / 2);
    await watch.check();
    disks.room(3 * GiB);
    await watch.check();
    disks.room(DISK_OK_FREE_BYTES - 1);
    await watch.check();
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: GiB }]);
    expect(watch.disks()[0]).toMatchObject({ low: true, lowSince: lowEvent?.ts });

    disks.room(DISK_OK_FREE_BYTES);
    await watch.check();
    expect(diskEvents(store)).toEqual([
      { type: DISK_LOW_EVENT, free: GiB },
      { type: DISK_OK_EVENT, free: DISK_OK_FREE_BYTES },
    ]);
    expect(watch.disks()[0]).toMatchObject({ low: false, lowSince: null });

    // Back between the marks from above: not low.
    disks.room(3 * GiB);
    await watch.check();
    expect(diskEvents(store)).toHaveLength(2);
    disks.room(GiB);
    await watch.check();
    expect(diskEvents(store).map((e) => e.type)).toEqual([
      DISK_LOW_EVENT,
      DISK_OK_EVENT,
      DISK_LOW_EVENT,
    ]);
    expect(warnings).toEqual([]);
  });

  it('counts the paths on one file system as one disk, and each other one apart', async () => {
    const { store, disks, watch } = setup();
    addRepo(store, 'b-same', '/work/same');
    addRepo(store, 'a-other', '/mnt/data/other');
    addRepo(store, 'c-other', '/mnt/data/third');
    await watch.check();
    // Every path on disk 1: one disk, known by the data directory.
    expect(watch.disks().map((d) => [d.key, d.paths])).toEqual([
      [
        HOME,
        [
          HOME,
          `${HOME}/worktrees`,
          `${HOME}/tmp`,
          '/mnt/data/other',
          '/work/same',
          '/mnt/data/third',
        ],
      ],
    ]);

    disks.mount('/mnt/data', 2);
    disks.room(GiB, 2, 50 * GiB);
    await watch.check();
    expect(watch.disks()).toEqual([
      {
        key: HOME,
        paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`, '/work/same'],
        freeBytes: 100 * GiB,
        totalBytes: 500 * GiB,
        low: false,
        lowSince: null,
      },
      {
        key: '/mnt/data/other',
        paths: ['/mnt/data/other', '/mnt/data/third'],
        freeBytes: GiB,
        totalBytes: 50 * GiB,
        low: true,
        lowSince: expect.any(String),
      },
    ]);
    // Only the low disk is recorded, once, with both its paths.
    expect(store.listGlobalEventsOfType(DISK_LOW_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({
        key: '/mnt/data/other',
        path: '/mnt/data/other',
        paths: ['/mnt/data/other', '/mnt/data/third'],
      }),
    ]);

    // The worktrees on a disk of their own.
    disks.mount(`${HOME}/worktrees`, 3);
    await watch.check();
    expect(watch.disks().map((d) => d.key)).toEqual([HOME, `${HOME}/worktrees`, '/mnt/data/other']);
  });

  it('leaves out a path it cannot look at, written down once, and records nothing of it', async () => {
    const { store, disks, watch, warnings } = setup();
    addRepo(store, 'gone', '/mnt/gone');
    disks.mount('/mnt/gone', 2);
    disks.room(0, 2);
    disks.remove('/mnt/gone');
    await watch.check();
    await watch.check();
    expect(watch.disks().map((d) => d.key)).toEqual([HOME]);
    expect(diskEvents(store)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/mnt/gone');
    expect(warnings[0]).toContain('ENOENT');

    // Back: looked at, and recorded low.
    disks.restore('/mnt/gone');
    await watch.check();
    expect(watch.disks().map((d) => [d.key, d.low])).toEqual([
      [HOME, false],
      ['/mnt/gone', true],
    ]);
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: 0 }]);
    // Gone again: written down again.
    disks.remove('/mnt/gone');
    await watch.check();
    expect(warnings).toHaveLength(2);

    setLang('en');
    disks.remove(HOME);
    await watch.check();
    expect(warnings[2]).toContain(HOME);
    expect(warnings[2]).not.toMatch(/[一-鿿]/);
    // The data directory gone: the disk is known by the next path on it.
    expect(watch.disks().map((d) => d.key)).toEqual([`${HOME}/worktrees`]);
  });

  it('neither records a low disk again nor forgets it after a restart', async () => {
    const file = join(tmpDir('ares1-disk-'), 'ares1.db');
    const first = setup(newStore(file));
    first.disks.room(GiB);
    await first.watch.check();
    first.watch.stop();
    const [lowEvent] = first.store.listGlobalEventsOfType(DISK_LOW_EVENT);
    first.store.close();
    stores.splice(stores.indexOf(first.store), 1);

    const second = setup(newStore(file));
    second.disks.room(3 * GiB);
    await second.watch.check();
    expect(diskEvents(second.store)).toEqual([{ type: DISK_LOW_EVENT, free: GiB }]);
    expect(second.watch.disks()[0]).toMatchObject({ low: true, lowSince: lowEvent?.ts });
    second.disks.room(10 * GiB);
    await second.watch.check();
    expect(diskEvents(second.store).map((e) => e.type)).toEqual([DISK_LOW_EVENT, DISK_OK_EVENT]);
  });

  it('writes down an event it could not record, and records it at the next look', async () => {
    const store = newStore();
    let fail = true;
    const failing = {
      listRepos: () => store.listRepos(),
      listGlobalEventsOfType: (type: string) => store.listGlobalEventsOfType(type),
      event: (runId: string | null, type: string, data?: Record<string, unknown>) => {
        if (fail) throw new Error('database is locked');
        return store.event(runId, type, data);
      },
    };
    const disks = fakeDiskProbe();
    const warnings: string[] = [];
    const watch = new DiskWatch({
      store: failing,
      paths: PATHS,
      probe: disks.probe,
      timer: fakeSleepTimer().timer,
      warn: (message) => warnings.push(message),
    });
    disks.room(GiB);
    await watch.check();
    expect(warnings).toEqual([expect.stringContaining('database is locked')]);
    expect(watch.disks()[0]?.low).toBe(false);
    fail = false;
    await watch.check();
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: GiB }]);
    expect(watch.disks()[0]?.low).toBe(true);
  });

  it('looks at start and at each tick of its timer, and stops for good', async () => {
    const { store, disks, timer, watch } = setup();
    watch.start();
    expect(timer.timers.map((x) => x.ms)).toEqual([DISK_CHECK_MS]);
    await waitFor(() => watch.disks().length === 1, 'the first look');
    disks.room(GiB);
    timer.tick();
    await waitFor(() => diskEvents(store).length === 1, 'the low disk recorded');

    // A look waiting on a slow disk when the watch stops records nothing.
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const looks = disks.calls.length;
    const slowTimer = fakeSleepTimer();
    let waiting = 0;
    const watching = new DiskWatch({
      store,
      paths: PATHS,
      probe: async (path) => {
        waiting++;
        await slow;
        return disks.probe(path);
      },
      timer: slowTimer.timer,
    });
    disks.room(10 * GiB);
    const pending = watching.check();
    await waitFor(() => waiting === 3, 'the look to wait on the slow disk');
    // Its look at start waits for the one in progress; a tick meanwhile starts none.
    watching.start();
    slowTimer.tick();
    watching.stop();
    release();
    await pending;
    // The one look in progress, of the three paths, and nothing recorded after the stop.
    expect(disks.calls.length - looks).toBe(3);
    expect(diskEvents(store)).toHaveLength(1);
    expect(watching.disks()).toEqual([]);
    await watching.check();
    expect(disks.calls.length - looks).toBe(3);

    watch.stop();
    expect(timer.active()).toBe(false);
    timer.tick();
    await watch.check();
    expect(diskEvents(store)).toHaveLength(1);
  });

  it('measures a real disk with stat and statfs', async () => {
    const home = tmpDir('ares1-disk-home-');
    mkdirSync(join(home, 'worktrees'));
    mkdirSync(join(home, 'tmp'));
    const space = await realDiskProbe(home);
    expect(space.totalBytes).toBeGreaterThan(0);
    expect(space.freeBytes).toBeGreaterThanOrEqual(0);
    expect(space.freeBytes).toBeLessThanOrEqual(space.totalBytes);
    await expect(realDiskProbe(join(home, 'missing'))).rejects.toThrow(/ENOENT/);

    const store = newStore();
    const watch = new DiskWatch({
      store,
      paths: homePaths(home),
      timer: fakeSleepTimer().timer,
      warn: () => {},
    });
    await watch.check();
    expect(watch.disks().map((d) => d.paths)).toEqual([
      [home, join(home, 'worktrees'), join(home, 'tmp')],
    ]);
  });
});

describe('the Master', () => {
  it('looks at its disks at start, and records one low', async () => {
    const disks = fakeDiskProbe();
    disks.room(GiB);
    const timer = fakeSleepTimer();
    h = await harness({ master: { diskProbe: disks.probe, diskTimer: timer.timer } });
    const t = h;
    expect(timer.timers.map((x) => x.ms)).toEqual([DISK_CHECK_MS]);
    await waitFor(
      () => t.master.store.listGlobalEventsOfType(DISK_LOW_EVENT).length === 1,
      'the low disk recorded at start',
    );
    // The repo registered after the start counts from the next look.
    await t.master.diskWatch.check();
    expect(t.master.diskWatch.disks()).toEqual([
      expect.objectContaining({
        key: t.home,
        paths: [t.home, join(t.home, 'worktrees'), join(t.home, 'tmp'), t.repoDir],
        low: true,
      }),
    ]);
    expect(t.master.store.listGlobalEventsOfType(DISK_LOW_EVENT)).toHaveLength(1);
    await t.close();
    h = undefined;
    expect(timer.active()).toBe(false);
  });
});
