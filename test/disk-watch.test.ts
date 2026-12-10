import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lowDiskScoutText } from '../src/backlog/scouting.js';
import {
  DISK_CHECK_MS,
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  DISK_WAIT_EVENT,
  diskEventData,
  diskHealth,
  diskHealthChange,
  diskKeys,
  diskWaitData,
  diskWaitOf,
  ENOSPC_REQUEUE_EVENT,
  ENOSPC_STEPS,
  enospcRequeueData,
  enospcRequeuesInARow,
  fullDiskNeedsLowDisk,
  lowDisks,
  MAX_ENOSPC_REQUEUES,
  outOfDiskSpace,
  retiredLowDisks,
  waitsForDisk,
} from '../src/config/flow.js';
import { homePaths } from '../src/config/load.js';
import { TemplateSchema } from '../src/config/schema.js';
import { attemptEventsPath } from '../src/engine/engine.js';
import { diskWaitSpans } from '../src/engine/times.js';
import {
  type DiskFoundLow,
  DiskWatch,
  type DiskWatchOptions,
  diskPaths,
  realDiskProbe,
} from '../src/host/disk-watch.js';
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
  writeFile,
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
function setup(store: Store = newStore(), onLow?: DiskWatchOptions['onLow']) {
  const disks = fakeDiskProbe();
  const timer = fakeSleepTimer();
  const warnings: string[] = [];
  const watch = new DiskWatch({
    store,
    paths: PATHS,
    probe: disks.probe,
    timer: timer.timer,
    warn: (message) => warnings.push(message),
    onLow,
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
    // The optional fields when they have their type; else left out, not failing the rest.
    const optional = { lowSince: '2026-12-02T21:25:00.000Z', waitingRuns: 2, freedBytes: GiB };
    expect(diskEventData({ ...data('/a'), ...optional })).toEqual({ ...data('/a'), ...optional });
    expect(diskEventData({ ...data('/a'), waitingRuns: 0, freedBytes: 0 })).toEqual({
      ...data('/a'),
      waitingRuns: 0,
      freedBytes: 0,
    });
    for (const bad of [
      { lowSince: 'yesterday', waitingRuns: 1.5, freedBytes: -1, retired: 'yes' },
      { lowSince: 7, waitingRuns: '2', freedBytes: Number.NaN, retired: 1 },
    ]) {
      expect(diskEventData({ ...data('/a'), ...bad })).toEqual(data('/a'));
    }
    expect(diskEventData({ ...data('/a'), retired: true })).toEqual({
      ...data('/a'),
      retired: true,
    });
    expect(diskEventData({ ...data('/a'), retired: false })).toEqual(data('/a'));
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

  it('reads the reason and the step of a wait a full disk sent the Run back for', () => {
    const wait = diskWaitOf(lowDisks([ev(1, DISK_LOW_EVENT, data('/a'))]));
    if (!wait) throw new Error('no wait');
    for (const step of ENOSPC_STEPS) {
      expect(diskWaitData({ ...wait, reason: 'enospc', step })).toEqual({
        ...wait,
        reason: 'enospc',
        step,
      });
    }
    // Missing: the wait of a queued Run, read as before.
    expect(diskWaitData({ ...wait })).toEqual(wait);
    expect(diskWaitData({ ...wait })).not.toHaveProperty('reason');
    // Of another value: left out, the rest still read.
    for (const bad of [
      { reason: 'ENOSPC', step: 'verify' },
      { reason: 1, step: null },
      { reason: 'quota', step: ['setup'] },
    ]) {
      expect(diskWaitData({ ...wait, ...bad })).toEqual(wait);
    }
    expect(diskWaitData({ ...wait, reason: 'enospc', step: 'build' })).toEqual({
      ...wait,
      reason: 'enospc',
    });
    expect(diskWaitData({ ...wait, reason: 'other', step: 'merge' })).toEqual({
      ...wait,
      step: 'merge',
    });
    // The fields it must have still decide.
    expect(diskWaitData({ ...wait, key: '', reason: 'enospc', step: 'setup' })).toBeNull();
  });

  it('keeps the key a disk was recorded low by, whatever its first path is now', () => {
    // Recorded low as /repos/b, with /repos/c on it too.
    const b = { ...data('/repos/b'), paths: ['/repos/b', '/repos/c'] };
    const low = lowDisks([ev(1, DISK_LOW_EVENT, b)]);
    const home = ['/h', '/h/worktrees', '/h/tmp'];
    // None low: each disk by its first path.
    expect(diskKeys([home, ['/repos/a', '/repos/b']], [])).toEqual(['/h', '/repos/a']);
    // A repo whose name comes first registered on it: still /repos/b.
    expect(diskKeys([home, ['/repos/a', '/repos/b', '/repos/c']], low)).toEqual(['/h', '/repos/b']);
    // /repos/b not looked at this time: by the other path it was recorded with.
    expect(diskKeys([home, ['/repos/c']], low)).toEqual(['/h', '/repos/b']);
    // None of its paths on any disk: every disk by its first path.
    expect(diskKeys([home, ['/repos/d']], low)).toEqual(['/h', '/repos/d']);
    expect(diskKeys([], low)).toEqual([]);
  });

  it('gives no two disks one key, a disk holding two keys the one found low first', () => {
    // Recorded twice for one disk: /x/b, then /x/a once a repo named a came first.
    const low = lowDisks([
      ev(1, DISK_LOW_EVENT, { ...data('/x/b'), paths: ['/x/b'] }),
      ev(2, DISK_LOW_EVENT, { ...data('/x/a'), paths: ['/x/a', '/x/b'] }),
    ]);
    expect(diskKeys([['/x/a', '/x/b']], low)).toEqual(['/x/b']);
    // /x/b not looked at: the disk goes by /x/a, which it holds.
    expect(diskKeys([['/x/a']], low)).toEqual(['/x/a']);
    // Two disks, each holding a path /y/a was recorded with: only the first gets its key.
    const spread = lowDisks([
      ev(1, DISK_LOW_EVENT, { ...data('/y/a'), paths: ['/y/a', '/y/b', '/y/c'] }),
    ]);
    expect(diskKeys([['/y/b'], ['/y/c']], spread)).toEqual(['/y/a', '/y/c']);
  });

  it('ends a disk low that no disk goes by any more, unless a path of it could not be looked at', () => {
    const low = lowDisks([
      ev(1, DISK_LOW_EVENT, { ...data('/x/b'), paths: ['/x/b'] }),
      ev(2, DISK_LOW_EVENT, { ...data('/x/a'), paths: ['/x/a', '/x/b'] }),
      ev(3, DISK_LOW_EVENT, { ...data('/gone'), paths: ['/gone'] }),
      ev(4, DISK_LOW_EVENT, { ...data('/h'), paths: ['/h', '/h/tmp'] }),
    ]);
    const none = new Set<string>();
    const disks = [
      ['/h', '/h/tmp'],
      ['/x/a', '/x/b'],
    ];
    const keys = diskKeys(disks, low);
    expect(keys).toEqual(['/h', '/x/b']);
    // /x/a is the same disk as /x/b; /gone is checked no more.
    expect(retiredLowDisks(low, keys, none).map((d) => d.key)).toEqual(['/x/a', '/gone']);
    // A path it was recorded with could not be looked at: its room is not known.
    expect(retiredLowDisks(low, keys, new Set(['/gone'])).map((d) => d.key)).toEqual(['/x/a']);
    // The data directory not looked at this time: its disk still goes by /h, by /h/tmp.
    const tmpOnly = diskKeys([['/h/tmp'], ['/x/a', '/x/b']], low);
    expect(tmpOnly).toEqual(['/h', '/x/b']);
    expect(retiredLowDisks(low, tmpOnly, new Set(['/h'])).map((d) => d.key)).toEqual([
      '/x/a',
      '/gone',
    ]);
    expect(retiredLowDisks([], keys, none)).toEqual([]);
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

describe('outOfDiskSpace', () => {
  it('knows the wordings of a full disk, whatever the case, within longer errors', () => {
    for (const text of [
      'ENOSPC',
      "Error: ENOSPC: no space left on device, write '/tmp/x'",
      'npm ERR! code ENOSPC\nnpm ERR! syscall write\nnpm ERR! errno -28',
      'errno=enospc',
      '(ENOSPC)',
      'fatal: write error: No space left on device',
      "error: unable to write file src/a.ts: No space left on device\nfatal: cannot create '.git/index.lock'",
      'cp: error writing /out/big.bin: NO SPACE LEFT ON DEVICE',
      'no space\tleft  on\ndevice',
      'Disk full',
      'write failed: the disk is full',
      'DISK IS FULL',
      'There is not enough space on the disk.',
      'error MSB3021: Not Enough Space On The Disk',
    ]) {
      expect(outOfDiskSpace(text), text).toBe(true);
    }
  });

  it('takes no quota, no other mention of space, no number and no identifier for one', () => {
    for (const text of [
      '',
      'Disk quota exceeded',
      "error: unable to create '/home/x/.git/index': Disk quota exceeded",
      'EDQUOT',
      'Error: EDQUOT: disk quota exceeded, write',
      'quota',
      'You have exceeded your quota of 100 requests',
      'space',
      'expected 2 spaces, got 4',
      'no space between tokens',
      'Not enough memory',
      'src/engine/engine.ts:28:5 - error TS2322: Type number is not assignable',
      'Tests: 1 failed, 28 passed, 29 total\nexit code 28',
      'errno -28',
      'MY_ENOSPC_X is not defined',
      'ENOSPC_RETRY = 3',
      'ENOSPCS',
      'diskfull',
      'the disk fullness check ran',
      'hard disk fully encrypted',
      'left on device',
    ]) {
      expect(outOfDiskSpace(text), text).toBe(false);
    }
  });
});

describe('the requeues of a Run for a full disk', () => {
  const ev = (id: number, type: string, d: Record<string, unknown> = {}) =>
    ({ id, type, data: d }) satisfies Pick<EventRow, 'id' | 'type' | 'data'>;
  const wait = {
    key: '/a',
    path: '/a',
    freeBytes: GiB,
    totalBytes: 100 * GiB,
    lowBytes: DISK_LOW_FREE_BYTES,
    okBytes: DISK_OK_FREE_BYTES,
    since: 'T1',
    disks: 1,
  };

  it('reads the data of run.requeued_enospc only when both fields have their values', () => {
    for (const step of ENOSPC_STEPS) {
      expect(enospcRequeueData({ reason: 'enospc', step })).toEqual({ reason: 'enospc', step });
    }
    expect(enospcRequeueData({ reason: 'enospc', step: 'check', extra: 1 })).toEqual({
      reason: 'enospc',
      step: 'check',
    });
    expect(enospcRequeueData({ reason: 'enospc' })).toBeNull();
    expect(enospcRequeueData({ step: 'setup' })).toBeNull();
    expect(enospcRequeueData({ reason: 'ENOSPC', step: 'setup' })).toBeNull();
    expect(enospcRequeueData({ reason: 'enospc', step: 'verify' })).toBeNull();
    expect(enospcRequeueData({})).toBeNull();
  });

  it('counts both events since the Run last got on, by id whatever the order', () => {
    expect(enospcRequeuesInARow([])).toBe(0);
    const events = [
      ev(1, ENOSPC_REQUEUE_EVENT, { reason: 'enospc', step: 'setup' }),
      ev(2, DISK_WAIT_EVENT, { ...wait, reason: 'enospc', step: 'setup' }),
      ev(3, 'task.passed'),
      ev(4, ENOSPC_REQUEUE_EVENT, { reason: 'enospc', step: 'check' }),
      ev(5, DISK_WAIT_EVENT, { ...wait, reason: 'enospc', step: 'check' }),
      // A queued Run's wait, other events and data that cannot be read are not counted.
      ev(6, DISK_WAIT_EVENT, { ...wait }),
      ev(7, 'run.status', { status: 'queued' }),
      ev(8, ENOSPC_REQUEUE_EVENT, { reason: 'enospc', step: 'nowhere' }),
      ev(9, DISK_WAIT_EVENT, { reason: 'enospc', step: 'merge' }),
      ev(10, 'task.failed'),
      ev(11, 'run.blocked', { reason: 'enospc' }),
      ev(12, ENOSPC_REQUEUE_EVENT, { reason: 'enospc', step: 'internal' }),
    ];
    expect(enospcRequeuesInARow(events)).toBe(3);
    expect(enospcRequeuesInARow([...events].reverse())).toBe(3);
    expect(enospcRequeuesInARow(events.slice(0, 2))).toBe(2);
    expect(enospcRequeuesInARow(events.slice(0, 3))).toBe(0);
    // A stage passed counts from zero too, wherever it comes in the list.
    const staged = [ev(13, 'stage.passed'), ...events];
    expect(enospcRequeuesInARow(staged)).toBe(0);
    expect(enospcRequeuesInARow([...events, ev(14, 'stage.passed')])).toBe(0);
    expect(
      enospcRequeuesInARow([
        ...staged,
        ev(15, DISK_WAIT_EVENT, { ...wait, reason: 'enospc', step: 'merge' }),
      ]),
    ).toBe(1);
  });

  it('allows a few in a row', () => {
    expect(Number.isInteger(MAX_ENOSPC_REQUEUES)).toBe(true);
    expect(MAX_ENOSPC_REQUEUES).toBeGreaterThanOrEqual(1);
  });

  it("takes a verify command's word for a full disk only with a disk low", () => {
    expect(ENOSPC_STEPS.filter(fullDiskNeedsLowDisk)).toEqual(['check']);
  });
});

describe('times of a Run that went back to the queue for a full disk', () => {
  it('counts its run.waiting_disk with the reason and the step as any other', () => {
    const wait = {
      key: '/a',
      path: '/a',
      freeBytes: GiB,
      totalBytes: 100 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
      since: '2026-12-02T10:00:00.000Z',
      disks: 1,
    };
    const spans = diskWaitSpans([
      {
        id: 1,
        type: DISK_WAIT_EVENT,
        ts: '2026-12-02T10:00:00.000Z',
        data: { ...wait, reason: 'enospc', step: 'setup' },
      },
      { id: 2, type: 'run.status', ts: '2026-12-02T10:05:00.000Z', data: { status: 'running' } },
    ]);
    expect(spans).toEqual([
      {
        ...wait,
        reason: 'enospc',
        step: 'setup',
        fromId: 1,
        from: '2026-12-02T10:00:00.000Z',
        toId: 2,
        to: '2026-12-02T10:05:00.000Z',
      },
    ]);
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
    // Fine again, with since when it was low, which its notification counts from.
    expect(store.listGlobalEventsOfType(DISK_OK_EVENT)[0]?.data).toEqual({
      key: HOME,
      path: HOME,
      paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`],
      freeBytes: DISK_OK_FREE_BYTES,
      totalBytes: 500 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
      lowSince: lowEvent?.ts,
    });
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
    // Gone again: written down again, and still low, the room on it not known.
    disks.remove('/mnt/gone');
    await watch.check();
    expect(warnings).toHaveLength(2);
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: 0 }]);

    setLang('en');
    disks.remove(HOME);
    await watch.check();
    expect(warnings[2]).toContain(HOME);
    expect(warnings[2]).not.toMatch(/[一-鿿]/);
    // The data directory gone: the disk is known by the next path on it.
    expect(watch.disks().map((d) => d.key)).toEqual([`${HOME}/worktrees`]);
  });

  it('keeps the key a disk was recorded low by while it is low, whatever path comes first', async () => {
    const { store, disks, watch, warnings } = setup();
    addRepo(store, 'b', '/mnt/data/b');
    disks.mount('/mnt/data', 2);
    disks.room(GiB, 2, 50 * GiB);
    await watch.check();
    const [lowEvent] = store.listGlobalEventsOfType(DISK_LOW_EVENT);
    expect(lowEvent?.data).toMatchObject({ key: '/mnt/data/b', paths: ['/mnt/data/b'] });

    // A repo whose name comes first registered on it, then the first path not looked at once:
    // the same disk, low since then, recorded low no second time.
    addRepo(store, 'a', '/mnt/data/a');
    await watch.check();
    expect(watch.disks()[1]).toMatchObject({
      key: '/mnt/data/b',
      paths: ['/mnt/data/a', '/mnt/data/b'],
      low: true,
      lowSince: lowEvent?.ts,
    });
    disks.remove('/mnt/data/b');
    await watch.check();
    expect(watch.disks()[1]).toMatchObject({
      key: '/mnt/data/b',
      paths: ['/mnt/data/a'],
      low: true,
      lowSince: lowEvent?.ts,
    });
    disks.restore('/mnt/data/b');
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: GiB }]);

    // Room again: fine again under that key, measured on the first path; then known by it again.
    disks.room(10 * GiB, 2);
    await watch.check();
    const [okEvent] = store.listGlobalEventsOfType(DISK_OK_EVENT);
    expect(okEvent?.data).toEqual({
      key: '/mnt/data/b',
      path: '/mnt/data/a',
      paths: ['/mnt/data/a', '/mnt/data/b'],
      freeBytes: 10 * GiB,
      totalBytes: 50 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
      lowSince: lowEvent?.ts,
    });
    expect(lowDisks(store.listGlobalEvents())).toEqual([]);
    await watch.check();
    expect(watch.disks()[1]).toMatchObject({ key: '/mnt/data/a', low: false });
    expect(warnings).toHaveLength(1);
  });

  it('ends a disk low that it no longer looks at, the repos on it removed, telling nobody', async () => {
    const told: string[] = [];
    const { store, disks, watch } = setup(newStore(), (disk) => told.push(disk.key));
    const repo = addRepo(store, 'other', '/mnt/data/other');
    disks.mount('/mnt/data', 2);
    disks.room(GiB, 2, 50 * GiB);
    await watch.check();
    const [lowEvent] = store.listGlobalEventsOfType(DISK_LOW_EVENT);
    expect(told).toEqual(['/mnt/data/other']);
    expect(lowDisks(store.listGlobalEvents()).map((d) => d.key)).toEqual(['/mnt/data/other']);

    store.deleteRepo(repo.id);
    await watch.check();
    expect(diskEvents(store)).toEqual([
      { type: DISK_LOW_EVENT, free: GiB },
      { type: DISK_OK_EVENT, free: GiB },
    ]);
    // Its sizes the last known, since when it was low, and that it was not found with room.
    expect(store.listGlobalEventsOfType(DISK_OK_EVENT)[0]?.data).toEqual({
      ...lowEvent?.data,
      lowSince: lowEvent?.ts,
      retired: true,
    });
    expect(lowDisks(store.listGlobalEvents())).toEqual([]);
    expect(watch.disks().map((d) => d.key)).toEqual([HOME]);
    // Recorded once; registered there again, it is looked at afresh.
    await watch.check();
    expect(diskEvents(store)).toHaveLength(2);
    addRepo(store, 'again', '/mnt/data/other');
    await watch.check();
    expect(diskEvents(store).map((e) => e.type)).toEqual([
      DISK_LOW_EVENT,
      DISK_OK_EVENT,
      DISK_LOW_EVENT,
    ]);
    const lowAgain = store
      .listGlobalEventsOfType(DISK_LOW_EVENT)
      .find((e) => e.id !== lowEvent?.id);
    expect(watch.disks()[1]).toMatchObject({
      key: '/mnt/data/other',
      low: true,
      lowSince: lowAgain?.ts,
    });
    expect(told).toEqual(['/mnt/data/other', '/mnt/data/other']);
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

  it('tells of a disk right after recording it low, not of one low already', async () => {
    const file = join(tmpDir('ares1-disk-'), 'ares1.db');
    const told: DiskFoundLow[] = [];
    const first = setup(newStore(file), (disk) => told.push(disk));
    await first.watch.check();
    expect(told).toEqual([]);

    first.disks.room(GiB);
    await first.watch.check();
    expect(told).toEqual([
      {
        key: HOME,
        paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`],
        freeBytes: GiB,
        totalBytes: 500 * GiB,
        look: expect.any(Function),
      },
    ]);
    // It looks at the disk again, now.
    first.disks.room(3 * GiB);
    expect(await told[0]?.look()).toMatchObject({ dev: 1, freeBytes: 3 * GiB });
    // Still low, or lower: not again.
    first.disks.room(GiB / 2);
    await first.watch.check();
    expect(told).toHaveLength(1);
    first.watch.stop();
    first.store.close();
    stores.splice(stores.indexOf(first.store), 1);

    // Restarted with the disk still low: recorded before, so not told again.
    const toldAfter: string[] = [];
    const second = setup(newStore(file), (disk) => toldAfter.push(disk.key));
    second.disks.room(GiB);
    await second.watch.check();
    expect(toldAfter).toEqual([]);
    // Fine again, then low again: told again.
    second.disks.room(10 * GiB);
    await second.watch.check();
    second.disks.room(GiB);
    await second.watch.check();
    expect(toldAfter).toEqual([HOME]);
  });

  it('tells of each disk recorded low, and only writes down what the one told throws', async () => {
    const told: string[] = [];
    const { store, disks, watch, warnings } = setup(newStore(), (disk) => {
      told.push(disk.key);
      throw new Error('no cleaner');
    });
    addRepo(store, 'other', '/mnt/data/other');
    disks.mount('/mnt/data', 2);
    disks.room(GiB, 2);
    await watch.check();
    expect(told).toEqual(['/mnt/data/other']);
    expect(watch.disks().map((d) => d.low)).toEqual([false, true]);
    expect(store.listGlobalEventsOfType(DISK_LOW_EVENT)).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('no cleaner');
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
    const told: string[] = [];
    const watch = new DiskWatch({
      store: failing,
      paths: PATHS,
      probe: disks.probe,
      timer: fakeSleepTimer().timer,
      warn: (message) => warnings.push(message),
      onLow: (disk) => told.push(disk.key),
    });
    disks.room(GiB);
    await watch.check();
    expect(warnings).toEqual([expect.stringContaining('database is locked')]);
    expect(watch.disks()[0]?.low).toBe(false);
    // Not recorded: not told either, until it is.
    expect(told).toEqual([]);
    fail = false;
    await watch.check();
    expect(diskEvents(store)).toEqual([{ type: DISK_LOW_EVENT, free: GiB }]);
    expect(watch.disks()[0]?.low).toBe(true);
    expect(told).toEqual([HOME]);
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

  it('cleans up at once when it records a disk low, deleting raw logs early only for its own', async () => {
    const disks = fakeDiskProbe();
    const timer = fakeSleepTimer();
    h = await harness({ master: { diskProbe: disks.probe, diskTimer: timer.timer } });
    const t = h;
    const store = t.master.store;
    await t.master.diskWatch.check();
    // A Run that ended two days ago, its raw log well within retention, and one executing.
    const ended = runWithRawLog(t, 'completed');
    const executing = runWithRawLog(t, 'running');
    const prunedEvents = () => store.listGlobalEventsOfType('logs.pruned');

    // The repo's disk alone is low: the usual round at once, but deleting raw logs frees nothing
    // there.
    disks.mount(t.repoDir, 2);
    disks.room(GiB, 2);
    await t.master.diskWatch.check();
    expect(store.listGlobalEventsOfType(DISK_LOW_EVENT).map((e) => e.data.key)).toEqual([
      t.repoDir,
    ]);

    // Then the data directory's disk, with room that never comes back: its round comes after the
    // repo's, and deletes the raw logs of every Run that is over.
    disks.room(GiB, 1);
    await t.master.diskWatch.check();
    await waitFor(() => prunedEvents().length === 1, 'the raw logs deleted for the low disk');
    expect(prunedEvents()[0]?.data).toEqual({
      reason: 'disk_low',
      runs: 1,
      scouts: 0,
      files: 1,
      bytes: 4,
      key: t.home,
      freeBytes: GiB,
    });
    expect(existsSync(ended.logPath)).toBe(false);
    expect(existsSync(attemptEventsPath(ended.logPath))).toBe(true);
    expect(existsSync(executing.logPath)).toBe(true);
  });

  it('lets the queue go on once the repo on a low disk is removed', async () => {
    const disks = fakeDiskProbe();
    h = await harness({ master: { diskProbe: disks.probe } });
    const t = h;
    const { store, engine, diskWatch } = t.master;
    const other = addRepo(store, 'other', '/mnt/other');
    disks.mount('/mnt/other', 2);
    disks.room(GiB, 2);
    await diskWatch.check();
    const run = t.run('添加 feature.txt', { stages: { merge: { gate: false } } });
    expect(engine.waitingForDisk(store.getRun(run.id))).toMatchObject({ key: '/mnt/other' });
    expect(store.getRun(run.id).status).toBe('queued');

    // Nothing of the Master's is on that disk any more: no look would find room on it.
    store.deleteRepo(other.id);
    await diskWatch.check();
    expect(store.listGlobalEventsOfType(DISK_OK_EVENT)[0]?.data).toMatchObject({
      key: '/mnt/other',
      retired: true,
    });
    await t.waitStatus(run.id, 'completed');
  });
});

const template = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });

/** A Run of the harness's repo with one execution, its raw log and events written. */
function runWithRawLog(t: Harness, status: 'completed' | 'running') {
  const store = t.master.store;
  const run = store.createRun({
    repoId: t.repo.id,
    templateId: 't',
    template,
    goal: 'g',
    overrides: {},
  });
  const sr = store.createStageRun(run.id, 'a', null);
  const task = store.createTask({
    runId: run.id,
    stageRunId: sr.id,
    title: 'x',
    instructions: 'x',
    agentId: 'x',
  });
  const logPath = join(t.master.paths.logsDir, run.id, `att_${run.id}.jsonl`);
  store.createAttempt({
    id: `att_${run.id}`,
    taskId: task.id,
    runId: run.id,
    agentId: 'x',
    prompt: 'p',
    logPath,
    sessionId: null,
  });
  writeFile(logPath, 'raw\n');
  writeFile(attemptEventsPath(logPath), 'events\n');
  store.updateRun(run.id, {
    status,
    queuePos: null,
    finishedAt: status === 'completed' ? new Date(Date.now() - 2 * 86_400_000).toISOString() : null,
  });
  return { id: run.id, logPath };
}
