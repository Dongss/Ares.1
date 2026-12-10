// Deletes the raw output of agents once it is past retention (`runRawLogsExpired`,
// `scoutRawLogExpired` in src/config/flow.ts), so that a Master that never stops does not fill
// the disk. Only the raw stream and its stderr go: the normalized events the dashboard shows,
// verify, setup, command and merge logs and artifacts stay. Each round can do more housekeeping
// of the kind (the Master removes leftover worktrees with it), given as `onRound`.
//
// A round runs at start and then daily, and right away when a disk is recorded low (`roundNow`):
// that round waits for the housekeeping to end and looks at the disk again. When it is the disk
// of the data directory and it is still below DISK_OK_FREE_BYTES, it goes on deleting the raw logs
// of Runs and scouts that are over before retention, the one that ended longest ago first
// (`rawLogsToFreeSpace`), looking at the disk again after each, until it has room enough or there
// is none left.

import { rmSync, statSync } from 'node:fs';
import {
  DISK_OK_FREE_BYTES,
  type LogsPrunedReason,
  type RawLogOwner,
  rawLogsToFreeSpace,
  runRawLogsExpired,
  runRawLogsOver,
  scoutRawLogExpired,
  scoutRawLogOver,
} from '../config/flow.js';
import { t } from '../i18n.js';
import { NotFoundError, type Store } from '../store/store.js';
import { errorMessage } from '../util.js';

/** How often the Master looks for raw logs past retention, after once at start. */
export const PRUNE_RAW_LOGS_EVERY_MS = 24 * 3_600_000;

/** What one round deleted. */
export interface PrunedRawLogs {
  /** Runs with at least one raw log deleted. */
  runs: number;
  /** Scouts whose raw log was deleted. */
  scouts: number;
  files: number;
  /** Their sizes before they were deleted. */
  bytes: number;
}

/** The data of a `logs.pruned` event: what a round deleted, and why. */
export interface LogsPrunedData extends PrunedRawLogs {
  reason: LogsPrunedReason;
  /** `disk_low`: which disk was recorded low (`DiskEventData.key`). */
  key?: string;
  /** `disk_low`: the room left on that disk once the round was over, when it could be looked at. */
  freeBytes?: number;
}

/** A disk recorded low, which `roundNow` cleans up for. */
export interface LowDisk {
  /** Which disk (`DiskEventData.key`). */
  key: string;
  /**
   * Whether the data directory, and so the raw logs, are on it: only then does deleting raw logs
   * before retention make room there.
   */
  holdsLogs: boolean;
  /** Looks how much room is left on it now, in bytes; rejects when it cannot. */
  freeBytes: () => Promise<number>;
}

/** The raw log files of an execution or a scout: the CLI's stdout and its stderr beside it. */
export function rawLogFiles(logPath: string): string[] {
  // An empty path would name the Master's working directory.
  return logPath ? [logPath, `${logPath}.stderr`] : [];
}

const nothingPruned = (): PrunedRawLogs => ({ runs: 0, scouts: 0, files: 0, bytes: 0 });

/** What a round for a low disk deleted so far, and the room left at its latest look. */
interface LowRoundProgress {
  pruned: PrunedRawLogs;
  /** null before the first look, or when the latest could not be made. */
  freeBytes: number | null;
}

/** Removes the raw logs past retention, at start and then about daily, until stopped. */
export class RawLogPruner {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  /** Files that could not be deleted, reported once each. */
  private readonly warned = new Set<string>();
  /** The rounds for low disks queued or in progress, by disk: one at a time, each disk once. */
  private readonly lowRounds = new Map<string, Promise<LogsPrunedData | null>>();
  /**
   * The round for a low disk in progress or the last one: the next waits for it. The first waits
   * for `start` (or `stop`): the Master starts the pruner once the engine has recovered its Runs,
   * and the housekeeping must not take their worktrees and temporary directories for leftovers.
   */
  private lastLowRound: Promise<unknown>;
  private open: () => void = () => {};

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
    /**
     * Started after the raw logs in each round, at start and then about daily, and not waited
     * for then; a round for a low disk waits for it to settle. It reports its own failures.
     */
    private readonly onRound?: () => unknown,
  ) {
    this.lastLowRound = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }

  start(opts: { timer?: boolean } = {}): void {
    this.round();
    this.open();
    if (opts.timer === false) return;
    this.timer = setInterval(() => this.round(), PRUNE_RAW_LOGS_EVERY_MS);
    this.timer.unref();
  }

  /**
   * No more rounds; one for a low disk in progress deletes nothing more, and records what it
   * deleted until then.
   */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    // Rounds still waiting for the start end with nothing done.
    this.open();
  }

  /**
   * One round: deletes the raw logs of the Runs and scouts past retention, and records
   * `logs.pruned` (reason `retention`) when it deleted any file. Files already gone are skipped,
   * so a later round over the same Runs deletes nothing and records nothing.
   */
  prune(): PrunedRawLogs {
    const pruned = nothingPruned();
    this.pruneExpired(pruned);
    if (pruned.files > 0) this.record({ reason: 'retention', ...pruned });
    return pruned;
  }

  /**
   * A round right away, for `disk` recorded low: the raw logs past retention, then the rest of
   * the housekeeping (`onRound`), waited for. Then, when the raw logs are on that disk and it is
   * still below DISK_OK_FREE_BYTES, the raw logs of the Runs and scouts that are over, the one
   * that ended longest ago first (`rawLogsToFreeSpace`), one Run or scout at a time, looking at
   * the disk again after each, until it has DISK_OK_FREE_BYTES or there is none left. Records one
   * `logs.pruned` (reason `disk_low`) for all it deleted, when it deleted any file.
   *
   * Rounds for low disks run one at a time, the first once the pruner has started; one asked for a
   * disk while its round is queued or in progress joins that round. Resolves with what the round
   * deleted, null when the pruner was stopped meanwhile or the round failed (written down); what it
   * deleted until then is recorded all the same. A Run or scout gone from the store meanwhile is
   * skipped. Never rejects.
   */
  roundNow(disk: LowDisk): Promise<LogsPrunedData | null> {
    const queued = this.lowRounds.get(disk.key);
    if (queued) return queued;
    const round = this.lastLowRound
      .then(() => this.lowRound(disk))
      .catch((err) => {
        console.warn(
          t({
            zh: `[日志] 磁盘空间偏低时立即清理失败：${errorMessage(err)}`,
            en: `[logs] Could not clean up right away for a disk low on room: ${errorMessage(err)}`,
          }),
        );
        return null;
      })
      .finally(() => {
        this.lowRounds.delete(disk.key);
      });
    this.lowRounds.set(disk.key, round);
    this.lastLowRound = round;
    return round;
  }

  private round(): void {
    this.safePrune();
    void this.housekeeping();
  }

  /**
   * The round of `roundNow`. What it deleted is recorded however it ends, so that the events tell
   * of every file deleted: done, stopped partway (it deletes nothing more then) or failed partway
   * (rethrown once recorded). Resolves null when stopped.
   */
  private async lowRound(disk: LowDisk): Promise<LogsPrunedData | null> {
    if (this.stopped) return null;
    const done: LowRoundProgress = { pruned: nothingPruned(), freeBytes: null };
    let failure: { err: unknown } | null = null;
    try {
      await this.freeRoom(disk, done);
    } catch (err) {
      failure = { err };
    }
    const data: LogsPrunedData = {
      reason: 'disk_low',
      ...done.pruned,
      key: disk.key,
      ...(done.freeBytes === null ? {} : { freeBytes: done.freeBytes }),
    };
    if (data.files > 0) {
      try {
        this.record(data);
      } catch (err) {
        // Once stopped, the store may be closed already: what was deleted goes unrecorded then.
        if (!this.stopped) failure ??= { err };
      }
    }
    if (failure) throw failure.err;
    return this.stopped ? null : data;
  }

  /**
   * What `lowRound` deletes, counted in `done` as it goes, with the room left at its latest look:
   * the raw logs past retention, the housekeeping, then, with the raw logs on the disk and room
   * still short, those of the Runs and scouts that are over, oldest first, until room enough.
   * Stops at once, deleting nothing more, when the pruner is stopped.
   */
  private async freeRoom(disk: LowDisk, done: LowRoundProgress): Promise<void> {
    this.pruneExpired(done.pruned);
    await this.housekeeping();
    if (this.stopped) return;
    done.freeBytes = await this.look(disk);
    if (this.stopped) return;
    if (!disk.holdsLogs || done.freeBytes === null || done.freeBytes >= DISK_OK_FREE_BYTES) return;
    const owners = rawLogsToFreeSpace(
      this.store.listRuns(),
      this.store.listScouts({ limit: null }),
    );
    for (const owner of owners) {
      if (!this.removeOwner(owner, done.pruned)) continue;
      done.freeBytes = await this.look(disk);
      if (this.stopped) return;
      if (done.freeBytes === null || done.freeBytes >= DISK_OK_FREE_BYTES) return;
    }
  }

  /** The rest of the housekeeping (`onRound`), settled; it reports its own failures. */
  private async housekeeping(): Promise<void> {
    try {
      await this.onRound?.();
    } catch {
      // `onRound` writes down its own failures.
    }
  }

  /** Room left on `disk` now; null, written down, when it cannot be looked at. */
  private async look(disk: LowDisk): Promise<number | null> {
    try {
      return await disk.freeBytes();
    } catch (err) {
      console.warn(
        t({
          zh: `[日志] 清理后查看 ${disk.key} 所在磁盘的剩余空间失败，不再提前删除原始日志：${errorMessage(err)}`,
          en: `[logs] Could not look how much room is left on the disk of ${disk.key} after cleaning up, deleting no more raw logs before retention: ${errorMessage(err)}`,
        }),
      );
      return null;
    }
  }

  /** Deletes the raw logs of the Runs and scouts past retention, counting them in `pruned`. */
  private pruneExpired(pruned: PrunedRawLogs): void {
    const now = this.now();
    for (const run of this.store.listRuns()) {
      if (runRawLogsExpired(run, now)) this.removeRun(run.id, pruned);
    }
    for (const scout of this.store.listScouts({ limit: null })) {
      if (scoutRawLogExpired(scout, now)) this.removeScout(scout.logPath, pruned);
    }
  }

  /**
   * Deletes the raw logs of a Run or scout that is over before retention, read again from the
   * store so that one started again meanwhile is left alone, and one gone meanwhile skipped: the
   * round waits for the disk after each, and removing a repo deletes its scouts. True when it
   * deleted any file.
   */
  private removeOwner(owner: RawLogOwner, pruned: PrunedRawLogs): boolean {
    try {
      if (owner.kind === 'run') {
        const run = this.store.getRun(owner.id);
        return runRawLogsOver(run) && this.removeRun(run.id, pruned);
      }
      const scout = this.store.getScout(owner.id);
      return scoutRawLogOver(scout) && this.removeScout(scout.logPath, pruned);
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  }

  /** Deletes the raw logs of a Run's executions; true when it deleted any file. */
  private removeRun(runId: string, pruned: PrunedRawLogs): boolean {
    let deleted = false;
    for (const attempt of this.store.listRunAttempts(runId)) {
      for (const file of rawLogFiles(attempt.logPath)) {
        deleted = this.remove(file, pruned) || deleted;
      }
    }
    if (deleted) pruned.runs++;
    return deleted;
  }

  /** Deletes the raw log of a scout; true when it deleted any file. */
  private removeScout(logPath: string, pruned: PrunedRawLogs): boolean {
    let deleted = false;
    for (const file of rawLogFiles(logPath)) {
      deleted = this.remove(file, pruned) || deleted;
    }
    if (deleted) pruned.scouts++;
    return deleted;
  }

  private record(data: LogsPrunedData): void {
    this.store.event(null, 'logs.pruned', { ...data });
  }

  /** A round that cannot fail the Master: a broken one is reported and tried again next time. */
  private safePrune(): void {
    try {
      this.prune();
    } catch (err) {
      console.warn(
        t({
          zh: `[日志] 清理超过保留期的 Agent 原始日志失败：${errorMessage(err)}`,
          en: `[logs] Could not delete the raw agent logs past retention: ${errorMessage(err)}`,
        }),
      );
    }
  }

  /** Deletes one file and counts it; false when it was not there or could not be deleted. */
  private remove(file: string, pruned: PrunedRawLogs): boolean {
    let size: number;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) return false;
      size = stat.size;
      rmSync(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      if (!this.warned.has(file)) {
        this.warned.add(file);
        console.warn(
          t({
            zh: `[日志] 删除 Agent 原始日志 ${file} 失败：${errorMessage(err)}`,
            en: `[logs] Could not delete ${file}, a raw agent log: ${errorMessage(err)}`,
          }),
        );
      }
      return false;
    }
    this.warned.delete(file);
    pruned.files++;
    pruned.bytes += size;
    return true;
  }
}
