import type { KeepAwakeOffReason, KeepAwakeView } from '../../../src/api/types.js';
import type { Availability } from '../../../src/engine/times.js';
import { join, t } from '../../../src/i18n.js';
import { formatDuration } from './format.js';

// How much of a stretch of time the Master could work (GET /api/availability), in words: the
// stats page's panel, the home page's tip when the machine slept too much, and whether the Master
// keeps the machine from sleeping (GET /api/health's keepAwake).

/** The three parts of an `Availability`, in the order they are listed and drawn. */
export type AvailabilityPart = 'working' | 'switchedOff' | 'slept';

export interface AvailabilityRow {
  id: AvailabilityPart;
  /** 「能干活」 */
  label: string;
  /** What the part is, in a few words. */
  note: string;
  ms: number;
  /** "42%"; the shares of the rows add up to 100%. "" when the stretch is empty. */
  share: string;
  /** `ms` of the whole, from 0 to 1, for the widths of the bar; 0 when the stretch is empty. */
  fraction: number;
}

/**
 * Whole percentages of `parts` of `whole` that add up to 100%: each is rounded down, and the
 * points that lost go to the parts with the largest remainders (the earlier first on a tie).
 * A part above zero that still gets none reads "<1%". All "" when the whole is zero.
 */
export function percentShares(parts: readonly number[], whole: number): string[] {
  if (!(whole > 0)) return parts.map(() => '');
  const exact = parts.map((part) => (Math.max(0, part) / whole) * 100);
  const points = exact.map((e) => Math.floor(e));
  let left = 100 - points.reduce((sum, p) => sum + p, 0);
  const rest = (i: number) => (exact[i] ?? 0) - (points[i] ?? 0);
  // Remainders equal but for floating-point noise (4/6 and 1/6 both leave 2/3) are a tie.
  const order = exact
    .map((_, i) => i)
    .sort((a, b) => {
      const d = rest(b) - rest(a);
      return Math.abs(d) > 1e-9 ? d : a - b;
    });
  for (const i of order) {
    if (left <= 0) break;
    if (rest(i) <= 0) continue;
    points[i] = (points[i] ?? 0) + 1;
    left--;
  }
  return points.map((p, i) => (p === 0 && (exact[i] ?? 0) > 0 ? '<1%' : `${p}%`));
}

/** What each part is called and what it is, read in the language in use. */
function partTexts(id: AvailabilityPart): { label: string; note: string } {
  switch (id) {
    case 'working':
      return t({
        zh: { label: '能干活', note: '工作开关开着、机器醒着' },
        en: { label: 'Able to work', note: 'Work switched on and the machine awake' },
      });
    case 'switchedOff':
      return t({
        zh: { label: '开关关着', note: '工作开关关着，不论机器醒没醒' },
        en: { label: 'Work switched off', note: 'Awake or asleep, nothing new starts' },
      });
    case 'slept':
      return t({
        zh: { label: '机器睡眠', note: '工作开关开着，机器却睡着了' },
        en: { label: 'Machine asleep', note: 'Work switched on, but the machine asleep' },
      });
  }
}

/** The three parts of `a`, each with its name, length and share: able to work, switched off, asleep. */
export function availabilityRows(a: Availability): AvailabilityRow[] {
  const parts: [AvailabilityPart, number][] = [
    ['working', a.workingMs],
    ['switchedOff', a.switchedOffMs],
    ['slept', a.sleptMs],
  ];
  const shares = percentShares(
    parts.map(([, ms]) => ms),
    a.totalMs,
  );
  return parts.map(([id, ms], i) => ({
    id,
    ...partTexts(id),
    ms,
    share: shares[i] ?? '',
    fraction: a.totalMs > 0 ? Math.max(0, ms) / a.totalMs : 0,
  }));
}

/** 「能干活 30 小时 5 分（18%）、…」: the whole bar in words, for its accessible name. */
export function availabilityText(rows: readonly AvailabilityRow[]): string {
  return join(
    rows.map((row) => {
      const ms = formatDuration(row.ms);
      if (!row.share) return `${row.label} ${ms}`;
      return t({
        zh: `${row.label} ${ms}（${row.share}）`,
        en: `${row.label} ${ms} (${row.share})`,
      });
    }),
  );
}

/**
 * The share of a stretch the machine may sleep with work switched on before the home page says
 * so (`sleepTip`) and the stats page tells how to keep it awake: more than 30%.
 */
export const SLEEP_TIP_SHARE = 0.3;

/** Whether the machine slept with work switched on for more than SLEEP_TIP_SHARE of `a`. */
export function sleptMuch(a: Pick<Availability, 'totalMs' | 'sleptMs'>): boolean {
  return a.totalMs > 0 && a.sleptMs / a.totalMs > SLEEP_TIP_SHARE;
}

/** Title of the home page's tip. */
export function sleepTipTitle(): string {
  return t({ zh: '机器睡得太多', en: 'The machine sleeps too much' });
}

/**
 * The home page's tip on the last 24 hours (`day` of GET /api/availability) when the machine slept
 * with work switched on for more than SLEEP_TIP_SHARE of them: how long, what share, and that
 * the Master could have worked all that time; how much it could work. null otherwise.
 */
export function sleepTip(day: Availability): string | null {
  if (!sleptMuch(day)) return null;
  const rows = availabilityRows(day);
  const row = (id: AvailabilityPart) => rows.find((r) => r.id === id) as AvailabilityRow;
  const slept = row('slept');
  const working = row('working');
  return t({
    zh: `最近 24 小时，工作开关开着时机器睡了 ${formatDuration(slept.ms)}，占 ${slept.share}：这些时间 Master 本可以干活，却什么也做不了。能干活的只有 ${formatDuration(working.ms)}（${working.share}）。`,
    en: `In the last 24 hours the machine slept for ${formatDuration(slept.ms)} (${slept.share}) with work switched on: time the Master could have worked, and did nothing. It could work for only ${formatDuration(working.ms)} (${working.share}).`,
  });
}

/** What keeps a machine asleep that no lock can, and what to do about it. */
export function sleepAdvice(): string {
  return t({
    zh: '合上盖子（没接外接显示器）或用电池时，macOS 不管 Master 有没有申请都会睡眠，软件绕不过去。要让 Master 晚上和周末也干活，把机器插上电、不合盖放着，或者把 Master 跑在一台常开的机器上（见 docs/running/upgrade.md 的「防止机器睡眠」）。',
    en: 'With the lid closed (and no external display) or on battery, macOS sleeps whether or not the Master asks it not to, and no software can get around that. For the Master to work at night and over the weekend, keep the machine plugged in with its lid open, or run the Master on a machine that is always on (see the section on keeping the machine awake in docs/running/upgrade.md).',
  });
}

/** The program a reason names, or both when the Master did not say which it looked for. */
function programName(program: string | null): string {
  return program ?? t({ zh: 'caffeinate 或 systemd-inhibit', en: 'caffeinate or systemd-inhibit' });
}

/** Whether the Master keeps this machine from sleeping now, and why not, in a sentence. */
export function keepAwakeText(keepAwake: KeepAwakeView): string {
  switch (keepAwake.state) {
    case 'active':
      return t({
        zh: `Master 正在阻止这台机器睡眠（${keepAwake.program}）`,
        en: `The Master is keeping this machine from sleeping (${keepAwake.program})`,
      });
    case 'off':
      return keepAwakeOffText(keepAwake.reason, keepAwake.program);
    case 'unavailable':
      return keepAwake.reason === 'program_missing'
        ? t({
            zh: `这台机器上没法阻止睡眠：PATH 里找不到 ${programName(keepAwake.program)}`,
            en: `Cannot keep this machine from sleeping: ${programName(keepAwake.program)} is not on the PATH`,
          })
        : t({
            zh: '这台机器上没法阻止睡眠：只支持 macOS 和 Linux',
            en: 'Cannot keep this machine from sleeping: only macOS and Linux are supported',
          });
  }
}

/** Why the Master holds no lock against sleep though it could on this machine. */
function keepAwakeOffText(reason: KeepAwakeOffReason, program: string | null): string {
  switch (reason) {
    case 'disabled':
      return t({
        zh: '没有阻止这台机器睡眠：config.yaml 的 keep_awake 关着',
        en: 'Not keeping this machine from sleeping: keep_awake is off in config.yaml',
      });
    case 'not_working':
      return t({
        zh: '没有阻止这台机器睡眠：工作开关关着，打开后会阻止',
        en: 'Not keeping this machine from sleeping: work is switched off, and it will once work is switched on',
      });
    case 'restarting':
      return t({
        zh: `阻止睡眠的 ${programName(program)} 意外退出了，过一会儿重新起`,
        en: `${programName(program)}, which keeps the machine from sleeping, ended by itself and starts again shortly`,
      });
    case 'stopped':
      return t({
        zh: 'Master 正在退出，不再阻止这台机器睡眠',
        en: 'The Master is shutting down and no longer keeps this machine from sleeping',
      });
  }
}

/**
 * The lines under the home page's tip: why the Master did not keep the machine awake, when that is
 * why (it cannot on this machine, or keep_awake is off), then what to do about it.
 */
export function sleepTipNotes(keepAwake: KeepAwakeView | undefined): string[] {
  const why =
    keepAwake &&
    (keepAwake.state === 'unavailable' ||
      (keepAwake.state === 'off' && keepAwake.reason === 'disabled'))
      ? [keepAwakeText(keepAwake)]
      : [];
  return [...why, sleepAdvice()];
}

/**
 * Whether an event may change how much of the time the Master could work or whether it keeps the
 * machine awake: a sleep recorded, the work switch, the configuration (keep_awake) reloaded, the
 * lock found impossible on this machine.
 */
export function availabilityOutdatedBy(type: string): boolean {
  return (
    type === 'master.slept' ||
    type === 'master.working' ||
    type === 'config.reloaded' ||
    type === 'master.keep_awake_unavailable'
  );
}

/**
 * How often the panels reload by themselves: the windows end now, so they move on with no event
 * at all, and a tip about a night's sleep goes away as the day goes on.
 */
export const AVAILABILITY_REFRESH_MS = 5 * 60_000;
