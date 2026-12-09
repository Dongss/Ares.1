import type { DiskView } from '../../../src/api/types.js';
import {
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import { formatBytes, formatTime } from './format.js';

// The Home page's disks low on room: which, how much is left of how much, since when, and what to
// do about it.

/** The disks low on room now, in the order the Master looks at them; none before it looked. */
export function lowDisks(disks: readonly DiskView[] | undefined): DiskView[] {
  return (disks ?? []).filter((disk) => disk.low);
}

/** The panel's title. */
export function lowDisksTitle(count: number): string {
  return t({
    zh: count === 1 ? '磁盘空间不足' : `${count} 个磁盘空间不足`,
    en: count === 1 ? 'A disk is running out of room' : `${count} disks are running out of room`,
  });
}

/** A low disk's line: 「~/.ares1 所在的磁盘只剩 1.20 GB（共 500.00 GB），从 13:25 起偏低」. */
export function lowDiskTitle(
  disk: Pick<DiskView, 'key' | 'freeBytes' | 'totalBytes' | 'lowSince'>,
  now = new Date(),
): string {
  const free = formatBytes(disk.freeBytes);
  const total = formatBytes(disk.totalBytes);
  const since = disk.lowSince ? formatTime(disk.lowSince, now) : null;
  return t({
    zh: `${disk.key} 所在的磁盘只剩 ${free}（共 ${total}）${since ? `，从 ${since} 起偏低` : ''}`,
    en: `The disk of ${disk.key} has only ${free} left of ${total}${since ? `, low since ${since}` : ''}`,
  });
}

/**
 * The other paths the Master checks that are on the same disk (its worktrees/ and tmp/, repos),
 * which fill up with it; null when there are none.
 */
export function lowDiskAlso(disk: Pick<DiskView, 'paths'>): string | null {
  const others = disk.paths.slice(1);
  if (others.length === 0) return null;
  return t({
    zh: `这个磁盘上还有：${join(others)}`,
    en: `Also on this disk: ${join(others)}`,
  });
}

/** What the panel says of every low disk: what a full one does, and what to do. */
export function lowDisksNote(): string {
  const low = formatBytes(DISK_LOW_FREE_BYTES);
  const ok = formatBytes(DISK_OK_FREE_BYTES);
  return t({
    zh: `剩余空间低于 ${low} 记为偏低。磁盘写满后，Run 建工作目录、安装依赖、构建和写日志都会失败。记下偏低时 Master 已经立即清掉了它自己留下的东西（遗留的工作目录和临时目录、原始日志，数据目录所在的磁盘还会从最早结束的 Run 和侦察删起原始日志）；仍然不够时请清理这个磁盘（不用的文件、包管理器和构建的缓存等）。剩余空间回到 ${ok} 以上时，这条提示会自动消失。`,
    en: `A disk counts as low below ${low} left. Once it is full, Runs fail to make their working directories, install, build and write logs. When it recorded the disk low, the Master cleaned up what it leaves behind at once (leftover working and temporary directories, raw logs; on the disk of its data directory, the raw logs of the Runs and scouts that ended longest ago too). If that is not enough, free up room on it (unused files, the caches of package managers and builds); this note goes away by itself once it has ${ok} or more left.`,
  });
}

/** Whether an event may change which disks are low: one found low, or fine again. */
export function disksOutdatedBy(type: string): boolean {
  return type === DISK_LOW_EVENT || type === DISK_OK_EVENT;
}
