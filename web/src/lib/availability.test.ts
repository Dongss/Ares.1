import { afterEach, describe, expect, it } from 'vitest';
import type { KeepAwakeView } from '../../../src/api/types.js';
import type { Availability } from '../../../src/engine/times.js';
import { setLang } from '../../../src/i18n.js';
import {
  availabilityOutdatedBy,
  availabilityRows,
  availabilityText,
  keepAwakeText,
  percentShares,
  SLEEP_TIP_SHARE,
  sleepAdvice,
  sleepTip,
  sleepTipNotes,
  sleepTipTitle,
  sleptMuch,
} from './availability.js';

const HAN = /[一-鿿]/;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A stretch of `totalMs` ending at 9:00 on Dec 3, split as given; the rest is working time. */
function stretch(totalMs: number, switchedOffMs: number, sleptMs: number): Availability {
  const to = '2026-12-03T09:00:00.000Z';
  return {
    from: new Date(Date.parse(to) - totalMs).toISOString(),
    to,
    totalMs,
    workingMs: totalMs - switchedOffMs - sleptMs,
    switchedOffMs,
    sleptMs,
  };
}

const KEEP_AWAKE: KeepAwakeView[] = [
  { state: 'active', reason: null, program: 'caffeinate' },
  { state: 'off', reason: 'disabled', program: 'caffeinate' },
  { state: 'off', reason: 'not_working', program: 'systemd-inhibit' },
  { state: 'off', reason: 'restarting', program: 'caffeinate' },
  { state: 'off', reason: 'restarting', program: null },
  { state: 'off', reason: 'stopped', program: null },
  { state: 'unavailable', reason: 'unsupported_platform', program: null },
  { state: 'unavailable', reason: 'program_missing', program: 'caffeinate' },
  { state: 'unavailable', reason: 'program_missing', program: null },
];

afterEach(() => setLang('zh'));

describe('percentShares', () => {
  const total = (shares: string[]) => shares.reduce((sum, s) => sum + Number.parseInt(s, 10), 0);

  it('rounds so that the shares add up to 100%', () => {
    expect(percentShares([1, 1, 1], 3)).toEqual(['34%', '33%', '33%']);
    expect(percentShares([2, 2, 1], 3 + 2)).toEqual(['40%', '40%', '20%']);
    // 66.67 / 16.67 / 16.67: plain rounding would say 67 + 17 + 17 = 101.
    const sixths = percentShares([4, 1, 1], 6);
    expect(sixths).toEqual(['67%', '17%', '16%']);
    expect(total(sixths)).toBe(100);
    for (const parts of [
      [29, 29, 42],
      [0.1, 0.2, 0.7],
      [1, 2, 3, 4, 5, 6, 7],
      [DAY - 7 * HOUR, 3 * HOUR, 4 * HOUR],
    ]) {
      const whole = parts.reduce((a, b) => a + b, 0);
      expect(total(percentShares(parts, whole))).toBe(100);
    }
  });

  it('gives the point rounding lost to the largest remainder, the earlier on a tie', () => {
    expect(percentShares([10.4, 10.6, 79], 100)).toEqual(['10%', '11%', '79%']);
    expect(percentShares([0.5, 0.5, 99], 100)).toEqual(['1%', '<1%', '99%']);
  });

  it('reads "<1%" for a part above zero that gets no point, and "0%" for none', () => {
    expect(percentShares([0.2, 99.8, 0], 100)).toEqual(['<1%', '100%', '0%']);
  });

  it('says nothing of an empty whole', () => {
    expect(percentShares([0, 0, 0], 0)).toEqual(['', '', '']);
    expect(percentShares([1], Number.NaN)).toEqual(['']);
  });
});

describe('availabilityRows', () => {
  it('lists able to work, switched off and asleep, with their lengths and shares', () => {
    const rows = availabilityRows(stretch(7 * DAY, 2 * DAY, 3.5 * DAY));
    expect(rows.map((r) => [r.id, r.label, r.ms, r.share])).toEqual([
      ['working', '能干活', 1.5 * DAY, '21%'],
      ['switchedOff', '开关关着', 2 * DAY, '29%'],
      ['slept', '机器睡眠', 3.5 * DAY, '50%'],
    ]);
    expect(rows.map((r) => r.fraction)).toEqual([1.5 / 7, 2 / 7, 3.5 / 7]);
    expect(rows.every((r) => r.note.length > 0)).toBe(true);
  });

  it('makes the shares add up although each rounds up alone', () => {
    // 1/3 each: 33% three times would leave 1% out.
    const rows = availabilityRows(stretch(3 * HOUR, HOUR, HOUR));
    expect(rows.map((r) => r.share)).toEqual(['34%', '33%', '33%']);
  });

  it('reads an empty stretch as no shares and no widths', () => {
    const rows = availabilityRows(stretch(0, 0, 0));
    expect(rows.map((r) => [r.ms, r.share, r.fraction])).toEqual([
      [0, '', 0],
      [0, '', 0],
      [0, '', 0],
    ]);
  });

  it('words the bar as a whole', () => {
    const rows = availabilityRows(stretch(DAY, 6 * HOUR, 12 * HOUR));
    expect(availabilityText(rows)).toBe(
      '能干活 6 小时 0 分（25%）、开关关着 6 小时 0 分（25%）、机器睡眠 12 小时 0 分（50%）',
    );
    expect(availabilityText(availabilityRows(stretch(0, 0, 0)))).toBe(
      '能干活 0 秒、开关关着 0 秒、机器睡眠 0 秒',
    );
  });
});

describe('sleepTip', () => {
  it('says nothing until the machine slept more than 30% of the day with work switched on', () => {
    expect(SLEEP_TIP_SHARE).toBe(0.3);
    const atThreshold = stretch(DAY, 0, 0.3 * DAY);
    expect(atThreshold.sleptMs).toBe(25_920_000);
    expect(sleptMuch(atThreshold)).toBe(false);
    expect(sleepTip(atThreshold)).toBeNull();
    const justOver = stretch(DAY, 0, 0.3 * DAY + 1000);
    expect(sleptMuch(justOver)).toBe(true);
    expect(sleepTip(justOver)).not.toBeNull();
    expect(sleepTip(stretch(DAY, 0, 0))).toBeNull();
    expect(sleepTip(stretch(0, 0, 0))).toBeNull();
  });

  it('counts only the sleep with work switched on', () => {
    // Asleep all night, but the switch was off then: nothing was lost to the sleep.
    expect(sleepTip(stretch(DAY, 14 * HOUR, 0))).toBeNull();
    expect(sleptMuch(stretch(DAY, 14 * HOUR, 7 * HOUR))).toBe(false);
    expect(sleptMuch(stretch(DAY, 10 * HOUR, 8 * HOUR))).toBe(true);
  });

  it('tells how long the machine slept, its share and what the Master could still do', () => {
    const day = stretch(DAY, 2 * HOUR, 14 * HOUR + 20 * 60_000);
    expect(sleepTip(day)).toBe(
      '最近 24 小时，工作开关开着时机器睡了 14 小时 20 分，占 60%：这些时间 Master 本可以干活，却什么也做不了。能干活的只有 7 小时 40 分（32%）。',
    );
    setLang('en');
    expect(sleepTip(day)).toBe(
      'In the last 24 hours the machine slept for 14h 20m (60%) with work switched on: time the Master could have worked, and did nothing. It could work for only 7h 40m (32%).',
    );
  });
});

describe('keepAwakeText', () => {
  it('says whether the Master keeps the machine awake, and why not', () => {
    expect(KEEP_AWAKE.map(keepAwakeText)).toEqual([
      'Master 正在阻止这台机器睡眠（caffeinate）',
      '没有阻止这台机器睡眠：config.yaml 的 keep_awake 关着',
      '没有阻止这台机器睡眠：工作开关关着，打开后会阻止',
      '阻止睡眠的 caffeinate 意外退出了，过一会儿重新起',
      '阻止睡眠的 caffeinate 或 systemd-inhibit 意外退出了，过一会儿重新起',
      'Master 正在退出，不再阻止这台机器睡眠',
      '这台机器上没法阻止睡眠：只支持 macOS 和 Linux',
      '这台机器上没法阻止睡眠：PATH 里找不到 caffeinate',
      '这台机器上没法阻止睡眠：PATH 里找不到 caffeinate 或 systemd-inhibit',
    ]);
  });

  it('is in English with no Chinese left', () => {
    setLang('en');
    const texts = KEEP_AWAKE.map(keepAwakeText);
    expect(texts[0]).toBe('The Master is keeping this machine from sleeping (caffeinate)');
    expect(texts[6]).toBe(
      'Cannot keep this machine from sleeping: only macOS and Linux are supported',
    );
    expect(texts[7]).toBe('Cannot keep this machine from sleeping: caffeinate is not on the PATH');
    for (const text of texts) expect(text).not.toMatch(HAN);
  });
});

describe('sleepTipNotes', () => {
  it('tells why the machine was not kept awake only when that is why, then what to do', () => {
    const [active, disabled, notWorking, , , , unsupported] = KEEP_AWAKE;
    expect(sleepTipNotes(active)).toEqual([sleepAdvice()]);
    expect(sleepTipNotes(notWorking)).toEqual([sleepAdvice()]);
    expect(sleepTipNotes(undefined)).toEqual([sleepAdvice()]);
    expect(sleepTipNotes(disabled)).toEqual([
      '没有阻止这台机器睡眠：config.yaml 的 keep_awake 关着',
      sleepAdvice(),
    ]);
    expect(sleepTipNotes(unsupported)).toEqual([
      '这台机器上没法阻止睡眠：只支持 macOS 和 Linux',
      sleepAdvice(),
    ]);
  });

  it('points to the lid, the battery and the docs', () => {
    expect(sleepAdvice()).toMatch(
      /合上盖子.*用电池.*插上电.*常开的机器.*docs\/running\/upgrade\.md 的「防止机器睡眠」/,
    );
    setLang('en');
    expect(sleepAdvice()).toMatch(
      /lid closed.*battery.*plugged in.*always on.*keeping the machine awake in docs\/running\/upgrade\.md/,
    );
  });
});

describe('availabilityOutdatedBy', () => {
  it('reloads on sleeps, the work switch and the configuration', () => {
    for (const type of [
      'master.slept',
      'master.working',
      'config.reloaded',
      'master.keep_awake_unavailable',
    ]) {
      expect(availabilityOutdatedBy(type)).toBe(true);
    }
    for (const type of [
      'run.created',
      'attempt.finished',
      'scout.completed',
      'config.reload_failed',
    ]) {
      expect(availabilityOutdatedBy(type)).toBe(false);
    }
  });
});

describe('in English', () => {
  it('leaves no Chinese in any text', () => {
    setLang('en');
    const day = stretch(DAY, 3 * HOUR, 12 * HOUR);
    const rows = availabilityRows(day);
    expect(rows.map((r) => r.label)).toEqual([
      'Able to work',
      'Work switched off',
      'Machine asleep',
    ]);
    expect(availabilityText(rows)).toBe(
      'Able to work 9h 0m (38%), Work switched off 3h 0m (12%), Machine asleep 12h 0m (50%)',
    );
    const texts = [
      ...rows.flatMap((r) => [r.label, r.note]),
      availabilityText(rows),
      sleepTipTitle(),
      sleepTip(day) ?? '',
      sleepAdvice(),
      ...KEEP_AWAKE.flatMap(sleepTipNotes),
    ];
    for (const text of texts) expect(text).not.toMatch(HAN);
  });
});
