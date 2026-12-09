import { afterEach, describe, expect, it } from 'vitest';
import type { DiskView } from '../../../src/api/types.js';
import { setLang } from '../../../src/i18n.js';
import {
  disksOutdatedBy,
  lowDiskAlso,
  lowDisks,
  lowDisksNote,
  lowDisksTitle,
  lowDiskTitle,
} from './disks.js';

afterEach(() => setLang('zh'));

const GiB = 1024 ** 3;
/** Local times, as the dashboard shows them. */
const at = (h: number, m: number) => new Date(2026, 11, 9, h, m).toISOString();
const NOW = new Date(2026, 11, 9, 15, 40);
const HAN = /[一-鿿]/;

const disk = (over: Partial<DiskView> = {}): DiskView => ({
  key: '/h/.ares1',
  paths: ['/h/.ares1', '/h/.ares1/worktrees', '/h/.ares1/tmp', '/work/demo'],
  freeBytes: 1.2 * GiB,
  totalBytes: 500 * GiB,
  low: true,
  lowSince: at(13, 25),
  ...over,
});

describe('lowDisks', () => {
  it('keeps the low disks only, in order', () => {
    const fine = disk({ key: '/mnt/a', low: false, lowSince: null });
    const other = disk({ key: '/mnt/b' });
    expect(lowDisks([fine, disk(), other])).toEqual([disk(), other]);
    expect(lowDisks([fine])).toEqual([]);
    expect(lowDisks(undefined)).toEqual([]);
  });
});

describe('the low disks panel', () => {
  it('says which disk, how much is left of how much, and since when', () => {
    expect(lowDisksTitle(1)).toBe('磁盘空间不足');
    expect(lowDisksTitle(2)).toBe('2 个磁盘空间不足');
    expect(lowDiskTitle(disk(), NOW)).toBe(
      '/h/.ares1 所在的磁盘只剩 1.20 GB（共 500.00 GB），从 13:25:00 起偏低',
    );
    expect(lowDiskTitle(disk({ lowSince: null }), NOW)).toBe(
      '/h/.ares1 所在的磁盘只剩 1.20 GB（共 500.00 GB）',
    );
    expect(lowDiskAlso(disk())).toBe(
      '这个磁盘上还有：/h/.ares1/worktrees、/h/.ares1/tmp、/work/demo',
    );
    expect(lowDiskAlso(disk({ paths: ['/mnt/a'] }))).toBeNull();
    expect(lowDisksNote()).toContain('低于 2.00 GB');
    expect(lowDisksNote()).toContain('回到 5.00 GB 以上');
  });

  it('reads in English with no Chinese left', () => {
    setLang('en');
    expect(lowDisksTitle(1)).toBe('A disk is running out of room');
    expect(lowDisksTitle(3)).toBe('3 disks are running out of room');
    expect(lowDiskTitle(disk(), NOW)).toBe(
      'The disk of /h/.ares1 has only 1.20 GB left of 500.00 GB, low since 13:25:00',
    );
    expect(lowDiskAlso(disk())).toBe(
      'Also on this disk: /h/.ares1/worktrees, /h/.ares1/tmp, /work/demo',
    );
    for (const text of [
      lowDisksTitle(1),
      lowDisksTitle(2),
      lowDiskTitle(disk(), NOW),
      lowDiskTitle(disk({ lowSince: null }), NOW),
      lowDiskAlso(disk()),
      lowDisksNote(),
    ]) {
      expect(text).not.toMatch(HAN);
    }
    expect(lowDisksNote()).toContain('below 2.00 GB');
  });

  it('reloads on the events of a disk found low or fine again', () => {
    expect(disksOutdatedBy('master.disk_low')).toBe(true);
    expect(disksOutdatedBy('master.disk_ok')).toBe(true);
    expect(disksOutdatedBy('master.slept')).toBe(false);
  });
});
