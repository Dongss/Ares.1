// How long a Run took, and how much of that the agents worked, the Run waited in the queue (for
// any Run ahead of it, or for one it overlaps), it waited for a human (to switch work on, approve,
// reply, resume, free room on a disk, or fix its repo's target branch), or the machine slept. Used
// for the scout's digest, the issue's closing comment and the Run's page on the dashboard, so that
// time spent queued behind other Runs, with work switched off, waiting for room on a disk or for
// the target branch to be fixed, paused, waiting for an approval or a reply, or with the machine
// asleep is not read as slow agents. The machine's sleeps (the global `master.slept` events) are
// taken out of every other part first: while it slept, nothing waited for a Run, a human or an
// agent, it was all stopped. By the same records, how much of a stretch of time the Master as a
// whole could work (`availability`), for the stats and home pages. Pure (type imports,
// src/i18n.ts and src/config/flow.ts only): the dashboard imports it.

import {
  DISK_HEALTH_EVENTS,
  DISK_LOW_EVENT,
  DISK_OK_EVENT,
  DISK_WAIT_EVENT,
  type DiskWaitEventData,
  diskEventData,
  diskWaitData,
  TARGET_WAIT_EVENT,
  type TargetWaitEventData,
  targetWaitData,
} from '../config/flow.js';
import { t } from '../i18n.js';
import type { Approval, Attempt, EventRow, Run, RunStatus } from '../store/types.js';

/**
 * A Run's time, split. Every part but `sleptMs` leaves out what passed while the machine slept;
 * the parts need not add up to the total (checks and merges are in no part, and executions side
 * by side each count).
 */
export interface RunTimes {
  /** From creation to finish; null while the Run has not finished. Sleeps included. */
  totalMs: number | null;
  /** Executions that ended, each from start to end; executions side by side each count in full. */
  agentMs: number;
  /**
   * Queued, from creation or each requeue until the Run's next status change: behind other Runs,
   * waiting for an upgrade or while the Master was not running. A stretch not over yet does not
   * count. The parts of the stretches told apart below are not in it.
   */
  queuedMs: number;
  /**
   * The part of those stretches in the queue spent waiting for a Run it overlaps
   * (`conflictWaitSpans`): the Run was assessed and expected to change the same place as a Run of
   * its execution slot not yet merged, so it waited for that one rather than conflict with it at
   * the merge. Comes last: none of it is in the parts told apart before it.
   */
  conflictWaitMs: number;
  /**
   * The part of those stretches in the queue while work was switched off: the Run waited for a
   * human to switch it on, not for the queue. Comes first after the sleeps: none of it counts as
   * waiting for room on a disk, for the target branch to be fixed or for a Run it overlaps either.
   */
  stoppedMs: number;
  /**
   * The part of those stretches in the queue spent waiting for room on the disks
   * (`diskWaitSpans`, while a disk was low: `diskLows`): a disk the Master writes to was low, so
   * the Run waited rather than fail for want of room. Told apart after the time stopped and
   * before the waits for the target branch and for a Run it overlaps: while a disk was low, no
   * queued Run started, whatever else it waited for.
   */
  diskWaitMs: number;
  /**
   * The part of those stretches in the queue spent waiting for the repo's target branch to be
   * fixed (`targetWaitSpans`): it was broken by itself, so the Run waited rather than fail the
   * same way. Told apart after the time stopped and the wait for room on a disk, and before the
   * wait for a Run it overlaps: while both, the Run waited for the branch, which no Run ahead of
   * it could get past either.
   */
  targetWaitMs: number;
  /** Approvals that were decided, each from asked to decided. */
  approvalMs: number;
  /**
   * Blocks until the Run's next status change (retried, answered or terminated), the
   * assessment's discussion included. A block not over yet does not count.
   */
  blockedMs: number;
  /** Paused, each time until the Run's next status change (resumed or terminated). */
  pausedMs: number;
  /**
   * The machine asleep (`sleeps`) within the time the Run has counted: from creation to finish
   * once finished; before that, its stretches that ended (its statuses up to the latest change,
   * and executions and approvals that ended). Sleeps that overlap count once. Each other part
   * leaves out the sleeps within its own stretches.
   */
  sleptMs: number;
}

/** The Master's own records every Run's times go by, whichever the Run. */
export interface GlobalTimeRecords {
  /**
   * Every time the work switch was turned on or off (the global `master.working` events), in the
   * order they were recorded. None means it was always on.
   */
  workSwitches?: readonly WorkSwitch[];
  /** Every time the machine slept (the global `master.slept` events). None means it never did. */
  sleeps?: readonly SleepSpan[];
  /**
   * The stretches a disk the Master writes to was low (`diskLowSpans`, from the global
   * `master.disk_low` and `master.disk_ok` events). A Run's waits for room on the disks count only
   * within them: a Run still queued once no disk is low waits for something else. None given, they
   * count as recorded, until the Run left the queue.
   */
  diskLows?: readonly DiskLowSpan[];
}

/** What a Run's times are worked out from: its records as the store has them. */
export interface RunRecords extends GlobalTimeRecords {
  attempts: readonly Pick<Attempt, 'startedAt' | 'endedAt'>[];
  approvals: readonly Pick<Approval, 'createdAt' | 'decidedAt'>[];
  /** `run.status` events carry the new status in `data.status`. */
  events: readonly RunEvent[];
}

/** The work switch turned on or off at `ts`. */
export interface WorkSwitch {
  ts: string;
  on: boolean;
}

/** The machine slept from `from` to `to` (ISO), as a `master.slept` event recorded it. */
export interface SleepSpan {
  from: string;
  to: string;
}

/** A disk was low from `from` (ISO) to `to`; null while it still is. */
export interface DiskLowSpan {
  from: string;
  to: string | null;
}

/**
 * A Run's event, as `runTimes`, `conflictWaitSpans`, `diskWaitSpans` and `targetWaitSpans` read
 * it.
 */
type RunEvent = Pick<EventRow, 'id' | 'ts' | 'type' | 'data'>;

/**
 * A wait for another Run that a Run's events recorded: it went back to the queue after its
 * assessment, or was passed by in it, because it overlaps a Run of its execution slot not yet past
 * its merge.
 */
export interface ConflictWaitSpan {
  /** The Run waited for. */
  runId: string;
  /** The paths both expected to change, as the event recorded them. */
  paths: string[];
  /** The id and the time of the `run.waiting_conflict` event the wait began with. */
  fromId: number;
  from: string;
  /**
   * The id and the time of the event the wait ended with; Infinity and null while the Run is
   * still in it.
   */
  toId: number;
  to: string | null;
}

/**
 * The waits for other Runs that a Run's events recorded, oldest first. Each begins with its
 * `run.waiting_conflict` event and lasts until the Run leaves the queue (its next `run.status`
 * event other than `queued`; a Run going back to the queue after its assessment records the wait
 * just before it is queued) or waits for another Run (its next `run.waiting_conflict`). The engine
 * reads the same spans back after a restart, to tell which Runs a queued Run has outlasted, and
 * `runTimes` counts their time in the queue as `conflictWaitMs` (outside the waits for the target
 * branch to be fixed): one rule for both.
 */
export function conflictWaitSpans(events: readonly RunEvent[]): ConflictWaitSpan[] {
  const waits: ConflictWaitSpan[] = [];
  let current: Omit<ConflictWaitSpan, 'toId' | 'to'> | null = null;
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.type === 'run.waiting_conflict') {
      if (current) waits.push({ ...current, toId: e.id, to: e.ts });
      const { blockedBy, paths } = e.data;
      current =
        typeof blockedBy === 'string'
          ? {
              runId: blockedBy,
              paths: Array.isArray(paths)
                ? paths.filter((p): p is string => typeof p === 'string')
                : [],
              fromId: e.id,
              from: e.ts,
            }
          : null;
    } else if (current && e.type === 'run.status' && e.data.status !== 'queued') {
      waits.push({ ...current, toId: e.id, to: e.ts });
      current = null;
    }
  }
  if (current) waits.push({ ...current, toId: Number.POSITIVE_INFINITY, to: null });
  return waits;
}

/**
 * A wait for the repo's target branch to be fixed that a Run's events recorded: what the Run
 * waited on, as its `run.waiting_target` event recorded it (`targetWaitData`), and how long.
 */
export interface TargetWaitSpan extends TargetWaitEventData {
  /** The id and the time of the `run.waiting_target` event the wait began with. */
  fromId: number;
  from: string;
  /**
   * The id and the time of the event the wait ended with; Infinity and null while the Run is
   * still in it.
   */
  toId: number;
  to: string | null;
}

/**
 * The waits for the repo's target branch to be fixed that a Run's events recorded, oldest first.
 * Each begins with its `run.waiting_target` event and lasts until the Run leaves the queue (its
 * next `run.status` event other than `queued`; a Run going back to the queue after a command
 * failed on the broken branch records the wait just before it is queued) or records another such
 * wait (its next `run.waiting_target`, for a later breakage, say). An event whose data cannot be
 * read ends the wait before it and begins none. What `runTimes` counts as `targetWaitMs`, and
 * what tells what a queued Run still waits on (the last span, while `to` is null): one rule for
 * both, read from the store, so a restart loses nothing.
 */
export function targetWaitSpans(events: readonly RunEvent[]): TargetWaitSpan[] {
  return recordedWaits(events, TARGET_WAIT_EVENT, targetWaitData);
}

/**
 * A wait for room on the disks that a Run's events recorded: the low disk it waited on, as its
 * `run.waiting_disk` event recorded it (`diskWaitData`), and how long.
 */
export interface DiskWaitSpan extends DiskWaitEventData {
  /** The id and the time of the `run.waiting_disk` event the wait began with. */
  fromId: number;
  from: string;
  /**
   * The id and the time of the event the wait ended with; Infinity and null while the Run is
   * still in the queue since.
   */
  toId: number;
  to: string | null;
}

/**
 * The waits for room on the disks that a Run's events recorded, oldest first. Each begins with its
 * `run.waiting_disk` event and lasts until the Run leaves the queue (its next `run.status` event
 * other than `queued`) or records another such wait (its next `run.waiting_disk`, for a disk
 * found low later). An event whose data cannot be read ends the wait before it and begins none.
 * What tells whether a queued Run recorded its wait already (the last span, while `to` is null),
 * and, within the stretches a disk was low (`diskLows`), what `runTimes` counts as `diskWaitMs`.
 */
export function diskWaitSpans(events: readonly RunEvent[]): DiskWaitSpan[] {
  return recordedWaits(events, DISK_WAIT_EVENT, diskWaitData);
}

/**
 * The waits of one kind that a Run's events recorded, oldest first: each from its event of `type`
 * (its data as `read` reads it) until the Run leaves the queue or records another of them; one
 * whose data `read` cannot read begins none.
 */
function recordedWaits<D extends object>(
  events: readonly RunEvent[],
  type: string,
  read: (data: Record<string, unknown>) => D | null,
): (D & { fromId: number; from: string; toId: number; to: string | null })[] {
  const waits: (D & { fromId: number; from: string; toId: number; to: string | null })[] = [];
  let current: (D & { fromId: number; from: string }) | null = null;
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.type === type) {
      if (current) waits.push({ ...current, toId: e.id, to: e.ts });
      const data = read(e.data);
      current = data ? { ...data, fromId: e.id, from: e.ts } : null;
    } else if (current && e.type === 'run.status' && e.data.status !== 'queued') {
      waits.push({ ...current, toId: e.id, to: e.ts });
      current = null;
    }
  }
  if (current) waits.push({ ...current, toId: Number.POSITIVE_INFINITY, to: null });
  return waits;
}

/**
 * The stretches each disk was low, from the global `master.disk_low` and `master.disk_ok` events
 * (in the order of their ids, whatever order `events` come in): from a disk's `master.disk_low`
 * until its next `master.disk_ok`, one still low with `to` null. A `master.disk_low` while the disk
 * is low already, or a `master.disk_ok` while it is not, changes nothing; an event whose data
 * cannot be read (`diskEventData`) is left out. Stretches of different disks may overlap.
 */
export function diskLowSpans(
  events: readonly Pick<EventRow, 'id' | 'type' | 'ts' | 'data'>[],
): DiskLowSpan[] {
  const spans: DiskLowSpan[] = [];
  const open = new Map<string, DiskLowSpan>();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.type !== DISK_LOW_EVENT && e.type !== DISK_OK_EVENT) continue;
    const key = diskEventData(e.data)?.key;
    if (key === undefined) continue;
    const low = open.get(key);
    if (e.type === DISK_LOW_EVENT && !low) {
      const span: DiskLowSpan = { from: e.ts, to: null };
      open.set(key, span);
      spans.push(span);
    } else if (e.type === DISK_OK_EVENT && low) {
      low.to = e.ts;
      open.delete(key);
    }
  }
  return spans;
}

const span = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from));

/** A stretch of time, in epoch milliseconds. */
interface Stretch {
  from: number;
  to: number;
}

/**
 * The stretches oldest first, those that overlap or touch made one, so that no time is in two;
 * those without a length (or with a time that cannot be read) are left out.
 */
function merged(stretches: readonly Stretch[]): Stretch[] {
  const out: Stretch[] = [];
  for (const s of [...stretches].filter((s) => s.to > s.from).sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

/** How much of the time from `from` to `to` falls within `stretches` (merged, oldest first). */
function within(from: number, to: number, stretches: readonly Stretch[]): number {
  let ms = 0;
  for (const s of stretches) {
    if (s.from >= to) break;
    const length = Math.min(to, s.to) - Math.max(from, s.from);
    if (length > 0) ms += length;
  }
  return ms;
}

/** How much of the time from `from` to `to` (epoch milliseconds) counts. */
type Length = (from: number, to: number) => number;

/**
 * How much of the time from `from` to `to` work was switched off, counted by `length`. Before the
 * first switch it was on; within the time, it is as the last switch before it left it.
 */
function switchedOffMs(
  from: number,
  to: number,
  switches: readonly WorkSwitch[],
  length: Length,
): number {
  let mark = from;
  let on = true;
  let off = 0;
  for (const s of switches) {
    const at = Date.parse(s.ts);
    if (at >= to) break;
    // A switch at or before the start (or out of order) only sets what it is from then on.
    if (at > mark) {
      if (!on) off += length(mark, at);
      mark = at;
    }
    on = s.on;
  }
  if (!on && to > mark) off += length(mark, to);
  return off;
}

/**
 * The stretches of a Run's waits (conflict, disk or target), or of the disks low, merged; one not
 * over yet lasts on and on, so that it covers whatever stretch in the queue it is counted within.
 */
function waitStretches(waits: readonly { from: string; to: string | null }[]): Stretch[] {
  return merged(
    waits.map((w) => ({
      from: Date.parse(w.from),
      to: w.to === null ? Number.POSITIVE_INFINITY : Date.parse(w.to),
    })),
  );
}

/** The time that is within both `a` and `b`, merged. */
function overlap(a: readonly Stretch[], b: readonly Stretch[]): Stretch[] {
  return merged(
    a.flatMap((x) => b.map((y) => ({ from: Math.max(x.from, y.from), to: Math.min(x.to, y.to) }))),
  );
}

/** How much of the time from `from` to `to` within `stretches` (merged) counts by `length`. */
function insideMs(from: number, to: number, stretches: readonly Stretch[], length: Length): number {
  let ms = 0;
  for (const s of stretches) {
    if (s.from >= to) break;
    ms += length(Math.max(from, s.from), Math.min(to, s.to));
  }
  return ms;
}

/**
 * How much of the time in the queue from `from` to `to` the Run spent in waits of one kind,
 * counted by `length`: the part within their stretches (`waits`, merged), less what passed with
 * work switched off, which counts as stopped. A wait recorded just before the Run went back to
 * the queue counts from the requeue on.
 */
function waitedMs(
  from: number,
  to: number,
  waits: readonly Stretch[],
  switches: readonly WorkSwitch[],
  length: Length,
): number {
  let waited = 0;
  for (const w of waits) {
    const start = Math.max(w.from, from);
    const end = Math.min(w.to, to);
    const part = length(start, end);
    if (part > 0) waited += part - Math.min(part, switchedOffMs(start, end, switches, length));
  }
  return waited;
}

/**
 * Splits a Run's time. Executions, approvals and blocks go by the same rules as the waits on the
 * stats page (src/api/stats.ts).
 */
export function runTimes(
  run: Pick<Run, 'createdAt' | 'finishedAt'>,
  records: RunRecords,
): RunTimes {
  // Every part counts only the time the machine was awake within its own stretches: the sleeps
  // within them are left out, and told apart as `sleptMs` once, however many parts they fell in.
  const sleeps = merged(
    (records.sleeps ?? []).map((s) => ({ from: Date.parse(s.from), to: Date.parse(s.to) })),
  );
  const awake: Length = (from, to) => (to > from ? to - from - within(from, to, sleeps) : 0);
  const awakeBetween = (from: string, to: string) => awake(Date.parse(from), Date.parse(to));
  // The stretches the Run has counted so far, besides its statuses up to the latest change.
  const ended: Stretch[] = [];
  let agentMs = 0;
  for (const a of records.attempts) {
    if (!a.endedAt) continue;
    agentMs += awakeBetween(a.startedAt, a.endedAt);
    ended.push({ from: Date.parse(a.startedAt), to: Date.parse(a.endedAt) });
  }
  let approvalMs = 0;
  for (const ap of records.approvals) {
    if (!ap.decidedAt) continue;
    approvalMs += awakeBetween(ap.createdAt, ap.decidedAt);
    ended.push({ from: Date.parse(ap.createdAt), to: Date.parse(ap.decidedAt) });
  }
  // A Run is created queued without a status event; from then on every status change records a
  // `run.status` event, which ends the status before it. A block is recorded right after the
  // status change into it, so the next status change (a retry, a reply to the discussion,
  // termination) ends it. Of each stretch in the queue, the sleeps are left out first; of the time
  // awake, what passed with work switched off is told apart next: a paused or running Run is not
  // held up by the switch, so only queueing is. Of the rest, what passed within a wait for room on
  // the disks (`diskWaitSpans`) while a disk was low (`diskLows`) is told apart, then what passed
  // within a wait for the target branch to be fixed (`targetWaitSpans`) outside those, and then
  // what passed within a wait for a Run it overlaps (`conflictWaitSpans`) outside both: no time is
  // in two parts.
  const switches = records.workSwitches ?? [];
  const events = [...records.events].sort((a, b) => a.id - b.id);
  const recordedDiskWaits = waitStretches(diskWaitSpans(events));
  const diskWaits = records.diskLows
    ? overlap(recordedDiskWaits, waitStretches(records.diskLows))
    : recordedDiskWaits;
  const targetWaits = waitStretches(targetWaitSpans(events));
  const conflictWaits = waitStretches(conflictWaitSpans(events));
  // The time awake outside the waits for room: what a wait for the target branch may still have.
  const outsideDiskWaits: Length = (from, to) =>
    awake(from, to) - insideMs(from, to, diskWaits, awake);
  // The time awake outside the waits for room and for the target branch: what a wait for a Run it
  // overlaps may still have.
  const outsideDiskAndTargetWaits: Length = (from, to) =>
    outsideDiskWaits(from, to) - insideMs(from, to, targetWaits, outsideDiskWaits);
  let queuedMs = 0;
  let conflictWaitMs = 0;
  let diskWaitMs = 0;
  let targetWaitMs = 0;
  let stoppedMs = 0;
  let pausedMs = 0;
  let blockedMs = 0;
  let status: RunStatus | null = 'queued';
  let since = run.createdAt;
  let blockedSince: string[] = [];
  for (const e of events) {
    if (e.type === 'run.blocked') {
      blockedSince.push(e.ts);
    } else if (e.type === 'run.status') {
      for (const s of blockedSince) blockedMs += awakeBetween(s, e.ts);
      blockedSince = [];
      if (status === 'queued') {
        const from = Date.parse(since);
        const to = Date.parse(e.ts);
        const queued = awake(from, to);
        const stopped = Math.min(queued, switchedOffMs(from, to, switches, awake));
        const forDisk = Math.min(queued - stopped, waitedMs(from, to, diskWaits, switches, awake));
        const forTarget = Math.min(
          queued - stopped - forDisk,
          waitedMs(from, to, targetWaits, switches, outsideDiskWaits),
        );
        const forConflict = Math.min(
          queued - stopped - forDisk - forTarget,
          waitedMs(from, to, conflictWaits, switches, outsideDiskAndTargetWaits),
        );
        stoppedMs += stopped;
        diskWaitMs += forDisk;
        targetWaitMs += forTarget;
        conflictWaitMs += forConflict;
        queuedMs += queued - stopped - forDisk - forTarget - forConflict;
      } else if (status === 'paused') pausedMs += awakeBetween(since, e.ts);
      const next = e.data.status;
      status = typeof next === 'string' ? (next as RunStatus) : null;
      since = e.ts;
    }
  }
  // A finished Run has counted all its time; one going on, its statuses that ended (from its
  // creation to its latest status change) and the executions and approvals that ended since.
  const counted = merged(
    run.finishedAt
      ? [{ from: Date.parse(run.createdAt), to: Date.parse(run.finishedAt) }]
      : [{ from: Date.parse(run.createdAt), to: Date.parse(since) }, ...ended],
  );
  return {
    totalMs: run.finishedAt ? span(run.createdAt, run.finishedAt) : null,
    agentMs,
    queuedMs,
    conflictWaitMs,
    stoppedMs,
    diskWaitMs,
    targetWaitMs,
    approvalMs,
    blockedMs,
    pausedMs,
    sleptMs: counted.reduce((sum, s) => sum + within(s.from, s.to, sleeps), 0),
  };
}

/**
 * The store's reads `storedRunTimes` needs. Declared here rather than taking the store's type,
 * so that this file does not pull the store (and node:sqlite) into the dashboard.
 */
export interface RunRecordReader extends GlobalEventReader<'id' | 'type' | 'ts' | 'data'> {
  listRunAttempts(runId: string): RunRecords['attempts'];
  listApprovals(runId: string): RunRecords['approvals'];
  listEvents(runId: string): RunRecords['events'];
}

/** The store's read of global events, with the fields `K` of each. */
export interface GlobalEventReader<K extends keyof EventRow> {
  /** Global events of the type, in the order they were recorded. */
  listGlobalEventsOfType(type: string): readonly Pick<EventRow, K>[];
}

/** Every time the work switch was turned on or off, from the store's global events. */
export function workSwitchesOf(store: GlobalEventReader<'ts' | 'data'>): WorkSwitch[] {
  // Recorded by the store's setWorking with whether work is now on.
  return store
    .listGlobalEventsOfType('master.working')
    .flatMap((e) => (typeof e.data.on === 'boolean' ? [{ ts: e.ts, on: e.data.on }] : []));
}

/**
 * Every time the machine slept, from the store's global `master.slept` events (recorded by
 * src/host/sleep-watch.ts). One without a time that can be read at either end, or that ends no
 * later than it began, is left out.
 */
export function sleepsOf(store: GlobalEventReader<'ts' | 'data'>): SleepSpan[] {
  return store.listGlobalEventsOfType('master.slept').flatMap((e) => {
    const { from, to } = e.data;
    return typeof from === 'string' && typeof to === 'string' && Date.parse(to) > Date.parse(from)
      ? [{ from, to }]
      : [];
  });
}

/**
 * The stretches a disk was low, from the store's global `master.disk_low` and `master.disk_ok`
 * events (recorded by src/host/disk-watch.ts; `diskLowSpans`).
 */
export function diskLowsOf(store: GlobalEventReader<'id' | 'type' | 'ts' | 'data'>): DiskLowSpan[] {
  return diskLowSpans(DISK_HEALTH_EVENTS.flatMap((type) => store.listGlobalEventsOfType(type)));
}

/** The global records every Run's times go by, each read once from the store. */
export function globalTimeRecordsOf(
  store: GlobalEventReader<'id' | 'type' | 'ts' | 'data'>,
): Required<GlobalTimeRecords> {
  return {
    workSwitches: workSwitchesOf(store),
    sleeps: sleepsOf(store),
    diskLows: diskLowsOf(store),
  };
}

/**
 * `runTimes` of a Run, from its records in the store. A caller working out the times of several
 * Runs passes the global records (`globalTimeRecordsOf`) read once for all of them; otherwise
 * they are read here.
 */
export function storedRunTimes(
  store: RunRecordReader,
  run: Run,
  global: Required<GlobalTimeRecords> = globalTimeRecordsOf(store),
): RunTimes {
  return runTimes(run, {
    attempts: store.listRunAttempts(run.id),
    approvals: store.listApprovals(run.id),
    events: store.listEvents(run.id),
    ...global,
  });
}

/**
 * How a stretch of time went for the Master as a whole: how much of it the Master could work,
 * and what kept it from working the rest. The three parts add up to the total exactly.
 */
export interface Availability {
  /** Where the stretch begins and ends (ISO). */
  from: string;
  to: string;
  /** From `from` to `to`. */
  totalMs: number;
  /**
   * The work switch on and the machine awake. The time the Master was not running is in it: the
   * Master cannot tell it apart, as it cannot tell whether the machine slept then.
   */
  workingMs: number;
  /** The work switch off, the machine asleep or not: nothing new would have started anyway. */
  switchedOffMs: number;
  /** The machine asleep (`master.slept`) while the work switch was on. */
  sleptMs: number;
}

/**
 * How much of the time from `window.from` to `window.to` the Master could work, by the work
 * switch and the machine's sleeps. The switch goes first, by the rule the Runs' `stoppedMs` goes
 * by: before the first switch it was on; within the window, it is as the last switch before
 * (at the window's start, as the last before the window left it). A sleep while it was off counts
 * as switched off; one while it was on, as asleep. Sleeps that overlap count once, and only their
 * part within the window. The rest is working time, the time the Master was not running included:
 * nothing it records tells it apart. A window that ends no later than it begins is all zeros.
 */
export function availability(
  window: { from: string; to: string },
  records: GlobalTimeRecords,
): Availability {
  const ends = { from: window.from, to: window.to };
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  // Also 0 when either time cannot be read: no stretch to split.
  const totalMs = to > from ? to - from : 0;
  if (totalMs === 0) return { ...ends, totalMs: 0, workingMs: 0, switchedOffMs: 0, sleptMs: 0 };
  const switches = records.workSwitches ?? [];
  const sleeps = merged(
    (records.sleeps ?? []).map((s) => ({ from: Date.parse(s.from), to: Date.parse(s.to) })),
  );
  const switchedOff = switchedOffMs(from, to, switches, (a, b) => b - a);
  // The sleeps within the window, less those within the time it was switched off.
  const sleptMs =
    within(from, to, sleeps) - switchedOffMs(from, to, switches, (a, b) => within(a, b, sleeps));
  return {
    ...ends,
    totalMs,
    workingMs: totalMs - switchedOff - sleptMs,
    switchedOffMs: switchedOff,
    sleptMs,
  };
}

/** A part of a Run's time: every field of `RunTimes` but the total. */
export type RunTimePart = Exclude<keyof RunTimes, 'totalMs'>;

/**
 * What each part of a Run's time is called in the language in use, in the order the parts are
 * listed. A Record, so that a part added to `RunTimes` has to be named here (in every language),
 * and then the scout's digest and the dashboard list it without another rule.
 */
export function runTimePartLabels(): Record<RunTimePart, string> {
  return t({
    zh: {
      agentMs: 'Agent 执行',
      queuedMs: '排队',
      conflictWaitMs: '错开等待',
      stoppedMs: '停工',
      diskWaitMs: '等磁盘空间',
      targetWaitMs: '等目标分支修好',
      approvalMs: '等审批',
      blockedMs: '卡住等人',
      pausedMs: '暂停',
      sleptMs: '机器睡眠',
    },
    en: {
      agentMs: 'Agent work',
      queuedMs: 'Queued',
      conflictWaitMs: 'Waiting for an overlapping Run',
      stoppedMs: 'Work switched off',
      diskWaitMs: 'Waiting for disk space',
      targetWaitMs: 'Waiting for the target branch to be fixed',
      approvalMs: 'Awaiting approval',
      blockedMs: 'Stuck, waiting for a human',
      pausedMs: 'Paused',
      sleptMs: 'Machine asleep',
    },
  });
}

/** [label, ms] for every part of a Run's time, in the order of `runTimePartLabels`. */
export function runTimeParts(times: RunTimes): [label: string, ms: number][] {
  const labels = runTimePartLabels();
  return (Object.keys(labels) as RunTimePart[]).map((part) => [labels[part], times[part]]);
}

/**
 * The coarser groups a Run's time is told in on the issue's closing comment: the agents' work,
 * the queue (waiting for other Runs, whether any ahead of it or one it overlaps), everything
 * spent waiting for a human (room on a disk and the target branch to be fixed among it), and the
 * machine asleep, when nothing could go on, which is neither.
 */
export type RunTimeGroup = 'agent' | 'queue' | 'human' | 'asleep';

/**
 * Which group each part of a Run's time falls in. A Record, so that a part added to `RunTimes`
 * has to be put in a group here, and the issue's closing comment counts it without another rule.
 */
export const RUN_TIME_PART_GROUP: Record<RunTimePart, RunTimeGroup> = {
  agentMs: 'agent',
  queuedMs: 'queue',
  // Queued too, behind a Run it overlaps rather than any Run.
  conflictWaitMs: 'queue',
  // Waiting for a human to switch work on again.
  stoppedMs: 'human',
  // Waiting for someone to free room on a disk: no Run started while one was low, and the agents
  // were not even started.
  diskWaitMs: 'human',
  // Waiting for someone else to fix the target branch: not for a Run ahead of it, which could not
  // get past the broken branch either, and not slow agents, which were not even started.
  targetWaitMs: 'human',
  approvalMs: 'human',
  blockedMs: 'human',
  pausedMs: 'human',
  // Neither a Run nor a human held it up: the machine slept.
  sleptMs: 'asleep',
};

/**
 * What each group is called, in the order the groups are listed. The agents' work, the queue and
 * the machine asleep are called what their parts are called, so the issue's closing comment, the
 * scout's digest and the dashboard name them alike; a Run waiting for one it overlaps is in the
 * queue as well.
 */
function runTimeGroupLabels(): Record<RunTimeGroup, string> {
  const parts = runTimePartLabels();
  return {
    agent: parts.agentMs,
    queue: parts.queuedMs,
    human: t({ zh: '等人', en: 'Waiting for a human' }),
    asleep: parts.sleptMs,
  };
}

/**
 * [label, ms] for every group of a Run's time, in the order of `runTimeGroupLabels`; each group
 * is the sum of its parts.
 */
export function groupedTimeParts(times: RunTimes): [label: string, ms: number][] {
  const parts = Object.keys(RUN_TIME_PART_GROUP) as RunTimePart[];
  const labels = runTimeGroupLabels();
  return (Object.keys(labels) as RunTimeGroup[]).map((group) => [
    labels[group],
    parts
      .filter((part) => RUN_TIME_PART_GROUP[part] === group)
      .reduce((sum, part) => sum + times[part], 0),
  ]);
}

/** Whole minutes as shown to people; at least 1, so a short time does not read as none. */
export function minutes(ms: number): number {
  return Math.max(1, Math.round(ms / 60_000));
}

/** Parts of a Run's time shorter than this are left out: they would round to no minutes. */
export const SHOWN_PART_MS = 30_000;

/**
 * 「Agent 执行 40 分钟」 for each part of a Run's time. Parts under half a minute are left out:
 * nearly every Run is queued for a few milliseconds whenever it is created or requeued, and
 * 「排队 1 分钟」 for that would be noise.
 */
export function timeParts(parts: readonly (readonly [label: string, ms: number])[]): string[] {
  return parts
    .filter(([, ms]) => ms >= SHOWN_PART_MS)
    .map(([label, ms]) =>
      t({ zh: `${label} ${minutes(ms)} 分钟`, en: `${label} ${minutes(ms)} min` }),
    );
}
