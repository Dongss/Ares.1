// Looks how much room is left on the disks the Master writes to, and records a disk found low and
// one fine again. Every DISK_CHECK_MS, and once at start, it looks at its data directory, its
// worktrees/ and tmp/ and each registered repo's path (read from the store each time, so a repo
// registered or deleted meanwhile counts from the next look), one disk however many of them are
// on it (the same device by stat's dev). A disk with less than DISK_LOW_FREE_BYTES left is recorded
// low once (the global event `master.disk_low`); it is recorded fine again (`master.disk_ok`) only
// once it has DISK_OK_FREE_BYTES again, so a disk hovering around the low mark is not recorded at
// every look; `master.disk_ok` carries since when it was low (`lowSince`). Each of the two notifies
// a human once (src/notify/notice.ts). Whether a disk is low is read from those events
// (`diskHealth`), so a restarted Master neither records it again nor forgets it. A disk is known
// by its first path, but a disk low keeps the key it was recorded low by while it is low, whatever
// path comes first since (`diskKeys`); a disk low that no disk of a look goes by any more (the
// repos on it removed) is ended with a `master.disk_ok` that says so (`retiredLowDisks`), so that
// it does not hold the queue for good. Right after recording a disk low it tells `onLow`, with
// which the Master cleans up at once. A path that is missing or cannot be looked at is left out of
// that look, written down once until it can be again: it fails nothing. The latest look is kept in
// memory for GET /api/health (`disks`).

import { stat, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DiskView } from '../api/types.js';
import {
  DISK_CHECK_MS,
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  type DiskEventData,
  type DiskHealth,
  diskHealth,
  diskHealthChange,
  diskKeys,
  type LowDisk,
  lowDisks,
  retiredLowDisks,
} from '../config/flow.js';
import type { HomePaths } from '../config/load.js';
import { t } from '../i18n.js';
import type { Store } from '../store/store.js';
import { errorMessage } from '../util.js';

/** What a look at one path finds: which disk it is on, and the room there. */
export interface DiskSpace {
  /** The device the path is on (stat's dev): paths with the same one are on the same disk. */
  dev: number;
  /** Room left for an ordinary user (statfs's bavail × bsize), in bytes. */
  freeBytes: number;
  /** Size of the disk (statfs's blocks × bsize), in bytes. */
  totalBytes: number;
}

/** Looks at one path; rejects when it cannot, e.g. when the path does not exist. */
export type DiskProbe = (path: string) => Promise<DiskSpace>;

/** The real look, with node:fs's stat and statfs. */
export const realDiskProbe: DiskProbe = async (path) => {
  const [{ dev }, fs] = await Promise.all([stat(path), statfs(path)]);
  return { dev, freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
};

/** The timer of the looks; tests fire it themselves. */
export interface DiskWatchTimer {
  /** Calls `fn` every `ms` until cleared. */
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
}

export interface DiskWatchOptions {
  store: Pick<Store, 'event' | 'listRepos' | 'listGlobalEventsOfType'>;
  paths: Pick<HomePaths, 'home' | 'worktreesDir' | 'tmpDir'>;
  /** Default `realDiskProbe`. */
  probe?: DiskProbe;
  /** Default setInterval, which never holds a closing Master up. */
  timer?: DiskWatchTimer;
  /** Where a path that cannot be looked at, or an event not recorded, is written (console.warn). */
  warn?: (message: string) => void;
  /**
   * Told of each disk right after its `master.disk_low` is recorded, so that the Master can clean
   * up at once; not of a disk that was low already (recorded before a restart, say). Not waited
   * for; what it throws is written down.
   */
  onLow?: (disk: DiskFoundLow) => void;
}

/** A disk just recorded low, as `DiskWatchOptions.onLow` is told of it. */
export interface DiskFoundLow {
  /** Which disk (`DiskEventData.key`). */
  key: string;
  /** Every path the Master checks that is on it, in the order it checks them. */
  paths: string[];
  freeBytes: number;
  totalBytes: number;
  /** Looks again how much room is left on it, now; rejects when it cannot. */
  look: () => Promise<DiskSpace>;
}

const realTimer: DiskWatchTimer = {
  set: (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return timer;
  },
  clear: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

/**
 * The paths a look goes through, in order, each once: the data directory, its worktrees/ and
 * tmp/, then the repos' paths (`repoPaths`, in the order of the repos' names). A disk is known by
 * the first of them on it (or by the key it was recorded low by, while it is: `diskKeys`), so the
 * data directory's is always known by the data directory.
 */
export function diskPaths(
  paths: Pick<HomePaths, 'home' | 'worktreesDir' | 'tmpDir'>,
  repoPaths: readonly string[],
): string[] {
  return [
    ...new Set([paths.home, paths.worktreesDir, paths.tmpDir, ...repoPaths].map((p) => resolve(p))),
  ];
}

/** A disk a look found: the paths on it and the room there. */
interface Disk {
  key: string;
  paths: string[];
  space: DiskSpace;
}

/** Looks at the disks from `start` until `stop`, recording each one found low or fine again. */
export class DiskWatch {
  private readonly probe: DiskProbe;
  private readonly timer: DiskWatchTimer;
  private readonly warn: (message: string) => void;
  private handle: unknown;
  private running = false;
  private stopped = false;
  /** The look in progress or the last one: the next waits for it. */
  private last: Promise<void> = Promise.resolve();
  /** Looks asked for and not over yet. */
  private pending = 0;
  /** What the latest look found. */
  private latest: DiskView[] = [];
  /** The paths that could not be looked at and were written down, until they can be again. */
  private readonly failing = new Set<string>();

  constructor(private readonly opts: DiskWatchOptions) {
    this.probe = opts.probe ?? realDiskProbe;
    this.timer = opts.timer ?? realTimer;
    this.warn = opts.warn ?? ((message) => console.warn(message));
  }

  /** The first look, now, and the timer for the next ones. */
  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.check();
    this.handle = this.timer.set(() => {
      // A look still in progress (a slow disk): the timer's next one comes after it.
      if (this.pending === 0) void this.check();
    }, DISK_CHECK_MS);
  }

  /** One look at every disk, after the one in progress if any. Never rejects. */
  check(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pending++;
    const look = this.last
      .then(() => this.look())
      .catch((err) => {
        this.warn(
          t({
            zh: `[磁盘] 查看各磁盘的剩余空间失败：${errorMessage(err)}`,
            en: `[disks] Could not look how much room is left on the disks: ${errorMessage(err)}`,
          }),
        );
      })
      .finally(() => {
        this.pending--;
      });
    this.last = look;
    return look;
  }

  /** Stops looking for good; a look in progress records nothing more. */
  stop(): void {
    this.stopped = true;
    if (!this.running) return;
    this.running = false;
    this.timer.clear(this.handle);
    this.handle = undefined;
  }

  /** The disks as the latest look found them; empty before the first one ends. */
  disks(): DiskView[] {
    return this.latest.map((disk) => ({ ...disk, paths: [...disk.paths] }));
  }

  private async look(): Promise<void> {
    if (this.stopped) return;
    const repoPaths = this.opts.store.listRepos().map((repo) => repo.path);
    const failed = new Set<string>();
    const looked = await Promise.all(
      diskPaths(this.opts.paths, repoPaths).map(async (path) => {
        try {
          const space = await this.probe(path);
          this.failing.delete(path);
          return { path, space };
        } catch (err) {
          failed.add(path);
          this.cannotLook(path, err);
          return null;
        }
      }),
    );
    if (this.stopped) return;
    const found: Omit<Disk, 'key'>[] = [];
    for (const one of looked) {
      if (!one) continue;
      const disk = found.find((d) => d.space.dev === one.space.dev);
      if (disk) disk.paths.push(one.path);
      else found.push({ paths: [one.path], space: one.space });
    }
    const events = [
      ...this.opts.store.listGlobalEventsOfType(DISK_LOW_EVENT),
      ...this.opts.store.listGlobalEventsOfType(DISK_OK_EVENT),
    ];
    // A disk low keeps the key it was recorded low by; one no disk goes by any more is ended. It
    // is also known by the paths the latest look found on it, registered since it was recorded.
    const seen = new Map(this.latest.map((disk) => [disk.key, disk.paths]));
    const low = lowDisks(events).map((disk) => ({
      ...disk,
      paths: [...new Set([...disk.paths, ...(seen.get(disk.key) ?? [])])],
    }));
    const keys = diskKeys(
      found.map((disk) => disk.paths),
      low,
    );
    // One key for each disk found, each of which has a path.
    const disks: Disk[] = found.map((disk, i) => ({ ...disk, key: keys[i] ?? '' }));
    for (const disk of retiredLowDisks(low, keys, failed)) this.retire(disk);
    this.latest = disks.map((disk) => {
      const health = this.record(disk, diskHealth(events, disk.key));
      return {
        key: disk.key,
        paths: disk.paths,
        freeBytes: disk.space.freeBytes,
        totalBytes: disk.space.totalBytes,
        low: health.low,
        lowSince: health.since,
      };
    });
  }

  /**
   * Records the disk found low or fine again when it is, and returns how it stands after. Never
   * throws: an event not recorded is only written down, and the next look tries again.
   */
  private record(disk: Disk, health: DiskHealth): DiskHealth {
    const type = diskHealthChange(health, disk.space);
    if (type === null) return health;
    const data: DiskEventData = {
      key: disk.key,
      path: disk.paths[0] ?? disk.key,
      paths: disk.paths,
      freeBytes: disk.space.freeBytes,
      totalBytes: disk.space.totalBytes,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
    };
    // Fine again: since when it was low, so that its notification says how long.
    if (health.low) data.lowSince = health.since;
    let event: { ts: string };
    try {
      event = this.opts.store.event(null, type, { ...data });
    } catch (err) {
      this.warn(
        t({
          zh: `[磁盘] 记录 ${disk.key} 所在磁盘${type === DISK_LOW_EVENT ? '空间偏低' : '空间恢复'}失败：${errorMessage(err)}`,
          en: `[disks] Could not record that the disk of ${disk.key} ${type === DISK_LOW_EVENT ? 'is low on room' : 'has room enough again'}: ${errorMessage(err)}`,
        }),
      );
      return health;
    }
    if (type !== DISK_LOW_EVENT) return { low: false, since: null };
    this.tellLow(disk);
    return { low: true, since: event.ts };
  }

  /**
   * Ends a disk low that no disk of this look goes by any more (`retiredLowDisks`) with a
   * `master.disk_ok` that says so (`retired`), its sizes as its `master.disk_low` recorded them.
   * Never throws: an event not recorded is only written down, and the next look tries again.
   */
  private retire(disk: LowDisk): void {
    const data: DiskEventData = {
      key: disk.key,
      path: disk.path,
      paths: disk.paths,
      freeBytes: disk.freeBytes,
      totalBytes: disk.totalBytes,
      lowBytes: disk.lowBytes,
      okBytes: disk.okBytes,
      lowSince: disk.since,
      retired: true,
    };
    try {
      this.opts.store.event(null, DISK_OK_EVENT, { ...data });
    } catch (err) {
      this.warn(
        t({
          zh: `[磁盘] 记录不再查看 ${disk.key} 所在磁盘失败：${errorMessage(err)}`,
          en: `[disks] Could not record that the disk of ${disk.key} is no longer looked at: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /** Tells `onLow` of a disk just recorded low; what it throws is only written down. */
  private tellLow(disk: Disk): void {
    if (!this.opts.onLow) return;
    try {
      this.opts.onLow({
        key: disk.key,
        paths: [...disk.paths],
        freeBytes: disk.space.freeBytes,
        totalBytes: disk.space.totalBytes,
        look: () => this.probe(disk.paths[0] ?? disk.key),
      });
    } catch (err) {
      this.warn(
        t({
          zh: `[磁盘] ${disk.key} 所在磁盘空间偏低，立即清理没能开始：${errorMessage(err)}`,
          en: `[disks] The disk of ${disk.key} is low on room, and cleaning up at once could not start: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /** Writes down a path that could not be looked at, once until it can be again. */
  private cannotLook(path: string, err: unknown): void {
    if (this.failing.has(path)) return;
    this.failing.add(path);
    this.warn(
      t({
        zh: `[磁盘] 查看 ${path} 所在磁盘的剩余空间失败，先跳过它：${errorMessage(err)}`,
        en: `[disks] Could not look how much room is left on the disk of ${path}, leaving it out: ${errorMessage(err)}`,
      }),
    );
  }
}
