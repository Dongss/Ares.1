import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISK_OK_FREE_BYTES,
  RAW_LOG_KEEP_DAYS,
  type RawLogOwner,
  rawLogsToFreeSpace,
  runRawLogsExpired,
  runRawLogsOver,
  scoutRawLogExpired,
  scoutRawLogOver,
} from '../src/config/flow.js';
import { TemplateSchema } from '../src/config/schema.js';
import { attemptEventsPath } from '../src/engine/engine.js';
import { setLang } from '../src/i18n.js';
import { type LowDisk, type PrunedRawLogs, RawLogPruner } from '../src/logs/prune.js';
import { Store } from '../src/store/store.js';
import type { Run, RunStatus, Scout } from '../src/store/types.js';
import { GiB, type Harness, harness, tmpDir, writeFile } from './helpers.js';

const template = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });
const NOW = Date.parse('2026-11-23T00:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

let store: Store | undefined;
let h: Harness | undefined;
afterEach(async () => {
  store?.close();
  store = undefined;
  await h?.close();
  h = undefined;
  setLang('zh');
  vi.restoreAllMocks();
});

/** A store and a logs directory, with helpers that create Runs and scouts with their log files. */
function setup() {
  const dir = tmpDir('ares1-logs-');
  const logsDir = join(dir, 'logs');
  const s = new Store(join(dir, 'ares1.db'));
  store = s;
  const repo = s.createRepo({
    name: 'r',
    path: '/tmp/r',
    targetBranch: 'main',
    verifyCommands: [],
    setupCommands: [],
    mergeMode: 'direct',
  });

  /** A Run with `attempts` executions, each with raw log, stderr, events and verify log. */
  const run = (status: RunStatus, finishedAt: string | null, patch: Partial<Run> = {}) => {
    const r = s.createRun({ repoId: repo.id, templateId: 't', template, goal: 'g', overrides: {} });
    const sr = s.createStageRun(r.id, 'a', null);
    const task = s.createTask({
      runId: r.id,
      stageRunId: sr.id,
      title: 'x',
      instructions: 'x',
      agentId: 'x',
    });
    const runDir = join(logsDir, r.id);
    const raw: string[] = [];
    const kept: string[] = [join(runDir, 'setup.log'), join(runDir, `command-${sr.id}.log`)];
    for (const n of [1, 2]) {
      const logPath = join(runDir, `att_${r.id}_${n}.jsonl`);
      s.createAttempt({
        id: `att_${r.id}_${n}`,
        taskId: task.id,
        runId: r.id,
        agentId: 'x',
        prompt: 'p',
        logPath,
        sessionId: null,
      });
      raw.push(logPath, `${logPath}.stderr`);
      kept.push(attemptEventsPath(logPath), logPath.replace(/\.jsonl$/, '.verify.log'));
    }
    for (const f of [...raw, ...kept]) writeFile(f, `${f}\n`);
    s.updateRun(r.id, { status, finishedAt, ...patch });
    return { id: r.id, raw, kept };
  };

  const scout = (status: Scout['status'], endedAt: string | null, withLog = true) => {
    const sc = s.createScout({
      repoId: repo.id,
      issuesRepo: 'me/r',
      trigger: 'auto',
      agentId: 'x',
      model: null,
      logPath: '',
    });
    const logPath = withLog ? join(logsDir, 'scouts', `${sc.id}.jsonl`) : '';
    if (withLog) {
      writeFile(logPath, 'x\n');
      writeFile(`${logPath}.stderr`, 'y\n');
    }
    s.updateScout(sc.id, { status, endedAt, logPath });
    return { id: sc.id, raw: withLog ? [logPath, `${logPath}.stderr`] : [] };
  };

  const pruner = new RawLogPruner(s, () => NOW);
  const prunedEvents = () => s.listEventsOfType('logs.pruned', '');
  return { s, logsDir, run, scout, pruner, prunedEvents };
}

const sizes = (files: string[]) => files.reduce((sum, f) => sum + statSync(f).size, 0);

describe('raw log retention rules', () => {
  it('expires the raw logs of finished Runs ended over 30 days ago', () => {
    expect(RAW_LOG_KEEP_DAYS).toBe(30);
    const run = (status: RunStatus, finishedAt: string | null, issue: Run['issue'] = null) => ({
      status,
      finishedAt,
      issue,
    });
    for (const status of ['completed', 'failed', 'cancelled', 'dropped'] as const) {
      expect(runRawLogsExpired(run(status, daysAgo(31)), NOW)).toBe(true);
      expect(runRawLogsExpired(run(status, daysAgo(29)), NOW)).toBe(false);
      expect(runRawLogsExpired(run(status, null), NOW)).toBe(false);
    }
    for (const status of ['queued', 'running', 'waiting_approval', 'blocked', 'paused'] as const) {
      expect(runRawLogsExpired(run(status, daysAgo(400)), NOW)).toBe(false);
    }
    // Waiting for its issue to be redone: it still goes on.
    const issue = { repo: 'me/r', number: 1, url: 'u', auto: false, redo: 'pending' as const };
    expect(runRawLogsExpired(run('failed', daysAgo(31), issue), NOW)).toBe(false);
    expect(
      runRawLogsExpired(run('failed', daysAgo(31), { ...issue, redo: 'exhausted' }), NOW),
    ).toBe(true);
  });

  it('expires the raw log of a scout ended over 30 days ago', () => {
    expect(scoutRawLogExpired({ status: 'completed', endedAt: daysAgo(31) }, NOW)).toBe(true);
    expect(scoutRawLogExpired({ status: 'interrupted', endedAt: daysAgo(31) }, NOW)).toBe(true);
    expect(scoutRawLogExpired({ status: 'failed', endedAt: daysAgo(1) }, NOW)).toBe(false);
    expect(scoutRawLogExpired({ status: 'completed', endedAt: null }, NOW)).toBe(false);
    expect(scoutRawLogExpired({ status: 'running', endedAt: daysAgo(31) }, NOW)).toBe(false);
  });

  it('frees room from the Runs and scouts that are over, the one that ended longest ago first', () => {
    const issue = { repo: 'me/r', number: 1, url: 'u', auto: false, redo: 'pending' as const };
    const run = (
      id: string,
      status: RunStatus,
      finishedAt: string | null,
      patch: Partial<Pick<Run, 'issue' | 'updatedAt'>> = {},
    ) => ({ id, status, finishedAt, issue: null, updatedAt: daysAgo(0), ...patch });
    const scout = (
      id: string,
      status: Scout['status'],
      endedAt: string | null,
      startedAt = daysAgo(100),
    ) => ({ id, status, endedAt, startedAt });
    const runs = [
      run('r-new', 'completed', daysAgo(1)),
      run('r-old', 'failed', daysAgo(10)),
      run('r-cancelled', 'cancelled', daysAgo(5)),
      run('r-dropped', 'dropped', daysAgo(3)),
      // No recorded end: when it was last changed.
      run('r-no-end', 'cancelled', null, { updatedAt: daysAgo(7) }),
      // Past retention long ago: still first, though the round past retention took them already.
      run('r-ancient', 'completed', daysAgo(400)),
      // May still go on, however old.
      run('r-running', 'running', daysAgo(90), { updatedAt: daysAgo(90) }),
      run('r-queued', 'queued', null, { updatedAt: daysAgo(90) }),
      run('r-paused', 'paused', null, { updatedAt: daysAgo(90) }),
      run('r-blocked', 'blocked', null, { updatedAt: daysAgo(90) }),
      run('r-approval', 'waiting_approval', null, { updatedAt: daysAgo(90) }),
      run('r-redo', 'failed', daysAgo(90), { issue }),
      run('r-exhausted', 'failed', daysAgo(2), { issue: { ...issue, redo: 'exhausted' } }),
    ];
    const scouts = [
      scout('s-old', 'completed', daysAgo(8)),
      scout('s-running', 'running', null),
      scout('s-no-end', 'interrupted', null, daysAgo(4)),
      // Ended with a Run at the same time: the Run first.
      scout('s-tie', 'failed', daysAgo(5)),
      scout('s-limited', 'rate_limited', daysAgo(6)),
    ];
    const order = [
      { kind: 'run', id: 'r-ancient' },
      { kind: 'run', id: 'r-old' },
      { kind: 'scout', id: 's-old' },
      { kind: 'run', id: 'r-no-end' },
      { kind: 'scout', id: 's-limited' },
      { kind: 'run', id: 'r-cancelled' },
      { kind: 'scout', id: 's-tie' },
      { kind: 'scout', id: 's-no-end' },
      { kind: 'run', id: 'r-dropped' },
      { kind: 'run', id: 'r-exhausted' },
      { kind: 'run', id: 'r-new' },
    ] satisfies RawLogOwner[];
    expect(rawLogsToFreeSpace(runs, scouts)).toEqual(order);
    // Whatever order they come in.
    expect(rawLogsToFreeSpace([...runs].reverse(), [...scouts].reverse())).toEqual(order);
    expect(rawLogsToFreeSpace([], [])).toEqual([]);
    for (const r of runs) expect(runRawLogsOver(r), r.id).toBe(order.some((o) => o.id === r.id));
    for (const s of scouts) expect(scoutRawLogOver(s), s.id).toBe(s.status !== 'running');
  });
});

describe('pruning raw logs', () => {
  it('deletes only the raw logs and stderr of Runs finished over 30 days ago', () => {
    const { run, pruner, prunedEvents } = setup();
    const old = run('completed', daysAgo(31));
    const recent = run('failed', daysAgo(1));
    const bytes = sizes(old.raw);

    const pruned = pruner.prune();
    expect(pruned).toEqual({ runs: 1, scouts: 0, files: 4, bytes } satisfies PrunedRawLogs);
    for (const f of old.raw) expect(existsSync(f), f).toBe(false);
    // Events, verify, setup and command logs stay; so does everything of the recent Run.
    for (const f of [...old.kept, ...recent.raw, ...recent.kept])
      expect(existsSync(f), f).toBe(true);
    const events = prunedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ runId: null });
    expect(events[0]?.data).toEqual({ reason: 'retention', ...pruned });
  });

  it('leaves Runs that may still go on, however old', () => {
    const { run, pruner, prunedEvents } = setup();
    const issue = { repo: 'me/r', number: 1, url: 'u', auto: false, redo: 'pending' as const };
    const runs = [
      run('running', daysAgo(90)),
      run('queued', daysAgo(90)),
      run('blocked', daysAgo(90)),
      run('waiting_approval', daysAgo(90)),
      run('paused', daysAgo(90)),
      run('failed', daysAgo(90), { issue }),
      // Finished without a recorded end: nothing to count from.
      run('cancelled', null),
    ];
    expect(pruner.prune()).toEqual({ runs: 0, scouts: 0, files: 0, bytes: 0 });
    for (const r of runs)
      for (const f of [...r.raw, ...r.kept]) expect(existsSync(f), f).toBe(true);
    expect(prunedEvents()).toEqual([]);
  });

  it('deletes the raw logs of scouts ended over 30 days ago and keeps newer ones', () => {
    const { scout, pruner } = setup();
    const old = scout('completed', daysAgo(31));
    const interrupted = scout('interrupted', daysAgo(45));
    const recent = scout('failed', daysAgo(2));
    const running = scout('running', null);
    // A scout that never got a log path: nothing to delete, and certainly no directory.
    scout('failed', daysAgo(60), false);
    const bytes = sizes([...old.raw, ...interrupted.raw]);

    expect(pruner.prune()).toEqual({ runs: 0, scouts: 2, files: 4, bytes });
    for (const f of [...old.raw, ...interrupted.raw]) expect(existsSync(f), f).toBe(false);
    for (const f of [...recent.raw, ...running.raw]) expect(existsSync(f), f).toBe(true);
  });

  it('does nothing more and records nothing more when run again', () => {
    const { run, scout, pruner, prunedEvents } = setup();
    run('completed', daysAgo(31));
    scout('completed', daysAgo(31));
    expect(pruner.prune()).toMatchObject({ runs: 1, scouts: 1, files: 6 });
    expect(pruner.prune()).toEqual({ runs: 0, scouts: 0, files: 0, bytes: 0 });
    expect(prunedEvents()).toHaveLength(1);
  });

  it('counts only the files that were there, once at start', () => {
    const { run, pruner, prunedEvents } = setup();
    const old = run('completed', daysAgo(31));
    // No stderr for the first execution.
    const [log, stderr, ...rest] = old.raw;
    rmSync(stderr ?? '');
    const bytes = sizes([log ?? '', ...rest]);
    pruner.start({ timer: false });
    for (const f of old.raw) expect(existsSync(f), f).toBe(false);
    expect(prunedEvents().map((e) => e.data)).toEqual([
      { reason: 'retention', runs: 1, scouts: 0, files: 3, bytes },
    ]);
  });

  it('starts the other housekeeping of a round after the raw logs', () => {
    const { s, run } = setup();
    const old = run('completed', daysAgo(31));
    const rounds: boolean[] = [];
    const pruner = new RawLogPruner(
      s,
      () => NOW,
      () => rounds.push(old.raw.every((f) => !existsSync(f))),
    );
    pruner.start({ timer: false });
    expect(rounds).toEqual([true]);
  });

  it('keeps a directory where a log path points to one', () => {
    const { s, logsDir, scout, pruner } = setup();
    const sc = scout('completed', daysAgo(31), false);
    const dir = join(logsDir, 'scouts', 'a-dir.jsonl');
    mkdirSync(dir, { recursive: true });
    s.updateScout(sc.id, { logPath: dir });
    expect(pruner.prune().files).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('reports a file it cannot delete once and goes on with the others', () => {
    if (process.getuid?.() === 0) return; // root deletes from read-only directories
    const { s, logsDir, run, pruner, prunedEvents } = setup();
    const stuck = run('completed', daysAgo(31));
    const other = run('cancelled', daysAgo(40));
    const dir = join(logsDir, stuck.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chmodSync(dir, 0o555);
    try {
      expect(pruner.prune()).toMatchObject({ runs: 1, files: 4 });
      for (const f of other.raw) expect(existsSync(f), f).toBe(false);
      for (const f of stuck.raw) expect(existsSync(f), f).toBe(true);
      const warned = warn.mock.calls.length;
      expect(warned).toBe(stuck.raw.length);
      expect(String(warn.mock.calls[0]?.[0])).toContain(stuck.raw[0]);
      // Not again in the next round.
      expect(pruner.prune()).toMatchObject({ files: 0 });
      expect(warn.mock.calls.length).toBe(warned);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(prunedEvents()).toHaveLength(1);
    // Once it can, it deletes them.
    expect(pruner.prune()).toMatchObject({ runs: 1, files: 4 });
    expect(s.listEventsOfType('logs.pruned', '')).toHaveLength(2);
  });

  it('runs when the Master starts', async () => {
    const home = tmpDir('ares1-home-');
    h = await harness({ home });
    const repo = h.repo;
    const r = h.master.store.createRun({
      repoId: repo.id,
      templateId: 't',
      template,
      goal: 'g',
      overrides: {},
    });
    const sr = h.master.store.createStageRun(r.id, 'a', null);
    const task = h.master.store.createTask({
      runId: r.id,
      stageRunId: sr.id,
      title: 'x',
      instructions: 'x',
      agentId: 'x',
    });
    const logPath = join(h.master.paths.logsDir, r.id, 'att_old.jsonl');
    h.master.store.createAttempt({
      id: 'att_old',
      taskId: task.id,
      runId: r.id,
      agentId: 'x',
      prompt: 'p',
      logPath,
      sessionId: null,
    });
    writeFile(logPath, 'raw\n');
    writeFile(attemptEventsPath(logPath), 'events\n');
    h.master.store.updateRun(r.id, {
      status: 'completed',
      queuePos: null,
      finishedAt: new Date(Date.now() - 31 * 86_400_000).toISOString(),
    });
    await h.close();

    h = await harness({ home });
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(attemptEventsPath(logPath))).toBe(true);
    const [event] = h.master.store.listEventsOfType('logs.pruned', '');
    expect(event?.data).toEqual({ reason: 'retention', runs: 1, scouts: 0, files: 1, bytes: 4 });
  });
});

/**
 * A disk recorded low whose room is `base`, plus half a GiB for each of `files` gone: deleting a
 * Run's raw logs (4 files) frees 2 GiB, a scout's (2 files) 1 GiB. `looks`: each look's result.
 */
function lowDisk(
  files: () => string[],
  opts: { holdsLogs?: boolean; base?: number; onLook?: (n: number) => void } = {},
) {
  const looks: number[] = [];
  const disk: LowDisk = {
    key: '/h/.ares1',
    holdsLogs: opts.holdsLogs ?? true,
    freeBytes: async () => {
      const gone = files().filter((f) => !existsSync(f)).length;
      const free = (opts.base ?? 0) + gone * (GiB / 2);
      looks.push(free);
      opts.onLook?.(looks.length);
      return free;
    },
  };
  return { disk, looks };
}

describe('cleaning up right away for a low disk', () => {
  it('waits for the usual round, then deletes the raw logs that ended longest ago until room enough', async () => {
    const { s, run, scout, prunedEvents } = setup();
    const expired = run('completed', daysAgo(40));
    const oldest = run('failed', daysAgo(20));
    const older = scout('completed', daysAgo(10));
    const newer = run('cancelled', daysAgo(5));
    const newest = scout('failed', daysAgo(1));
    const running = run('running', null);
    const runs = [expired, oldest, newer, running];
    const all = [...runs, older, newest].flatMap((x) => x.raw);
    // Nothing past retention at start: the round for the low disk does that part itself.
    let now = NOW - 15 * 86_400_000;
    const steps: string[] = [];
    let rounds = 0;
    const pruner = new RawLogPruner(
      s,
      () => now,
      async () => {
        const n = ++rounds;
        steps.push(`housekeeping ${n}`);
        await new Promise((r) => setTimeout(r, 20));
        steps.push(`housekeeping ${n} done`);
      },
    );
    pruner.start({ timer: false });
    now = NOW;
    const { disk, looks } = lowDisk(() => all, { onLook: (n) => steps.push(`look ${n}`) });
    const gone = [...expired.raw, ...oldest.raw, ...older.raw];
    const bytes = sizes(gone);

    const data = await pruner.roundNow(disk);
    // The housekeeping of this round settled before the disk was looked at again.
    expect(steps.indexOf('housekeeping 2 done')).toBeLessThan(steps.indexOf('look 1'));
    // Past retention: 2 GiB; then the oldest Run: 4 GiB; then the older scout: 5 GiB, enough.
    expect(looks).toEqual([2 * GiB, 4 * GiB, DISK_OK_FREE_BYTES]);
    for (const f of gone) expect(existsSync(f), f).toBe(false);
    for (const f of [...newer.raw, ...newest.raw, ...running.raw])
      expect(existsSync(f), f).toBe(true);
    for (const r of runs) for (const f of r.kept) expect(existsSync(f), f).toBe(true);
    expect(data).toEqual({
      reason: 'disk_low',
      runs: 2,
      scouts: 1,
      files: 10,
      bytes,
      key: '/h/.ares1',
      freeBytes: DISK_OK_FREE_BYTES,
    });
    // One event for the whole round.
    expect(prunedEvents().map((e) => e.data)).toEqual([data]);
  });

  it('leaves Runs and scouts that may still go on, and stops once there is none left', async () => {
    const { s, run, scout, prunedEvents } = setup();
    const issue = { repo: 'me/r', number: 1, url: 'u', auto: false, redo: 'pending' as const };
    const first = run('completed', daysAgo(20));
    const restarted = run('failed', daysAgo(10));
    const last = run('cancelled', daysAgo(5));
    const ended = scout('interrupted', daysAgo(3));
    const left = [
      run('running', daysAgo(90)),
      run('queued', daysAgo(90)),
      run('paused', daysAgo(90)),
      run('blocked', daysAgo(90)),
      run('waiting_approval', daysAgo(90)),
      run('failed', daysAgo(2), { issue }),
      scout('running', null),
    ];
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    // The room never comes back; a Run is started again while the round goes on.
    const { disk, looks } = lowDisk(() => [], {
      base: GiB,
      onLook: (n) => {
        if (n === 2) s.updateRun(restarted.id, { status: 'queued', finishedAt: null });
      },
    });

    const data = await pruner.roundNow(disk);
    expect(looks).toEqual([GiB, GiB, GiB, GiB]);
    for (const f of [...first.raw, ...last.raw, ...ended.raw]) expect(existsSync(f), f).toBe(false);
    for (const f of [...restarted.raw, ...left.flatMap((x) => x.raw)]) {
      expect(existsSync(f), f).toBe(true);
    }
    expect(data).toMatchObject({
      reason: 'disk_low',
      runs: 2,
      scouts: 1,
      files: 10,
      freeBytes: GiB,
    });
    expect(prunedEvents()).toHaveLength(1);
  });

  it('does only the usual round for a disk the raw logs are not on', async () => {
    const { s, run, prunedEvents } = setup();
    const expired = run('completed', daysAgo(40));
    const recent = run('completed', daysAgo(2));
    let now = NOW - 15 * 86_400_000;
    const pruner = new RawLogPruner(s, () => now);
    pruner.start({ timer: false });
    now = NOW;
    const { disk, looks } = lowDisk(() => [], { holdsLogs: false, base: GiB });
    disk.key = '/work';
    const bytes = sizes(expired.raw);

    const data = await pruner.roundNow(disk);
    expect(looks).toEqual([GiB]);
    for (const f of expired.raw) expect(existsSync(f), f).toBe(false);
    for (const f of recent.raw) expect(existsSync(f), f).toBe(true);
    expect(data).toEqual({
      reason: 'disk_low',
      runs: 1,
      scouts: 0,
      files: 4,
      bytes,
      key: '/work',
      freeBytes: GiB,
    });
    expect(prunedEvents().map((e) => e.data)).toEqual([data]);
  });

  it('records nothing when it deletes nothing, and goes no further with room enough', async () => {
    const { s, run, prunedEvents } = setup();
    const recent = run('completed', daysAgo(2));
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    const { disk } = lowDisk(() => [], { base: DISK_OK_FREE_BYTES });
    expect(await pruner.roundNow(disk)).toEqual({
      reason: 'disk_low',
      runs: 0,
      scouts: 0,
      files: 0,
      bytes: 0,
      key: '/h/.ares1',
      freeBytes: DISK_OK_FREE_BYTES,
    });
    for (const f of recent.raw) expect(existsSync(f), f).toBe(true);
    expect(prunedEvents()).toEqual([]);
  });

  it('deletes no more before retention when the disk cannot be looked at again', async () => {
    const { s, run, prunedEvents } = setup();
    const recent = run('completed', daysAgo(2));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    const disk: LowDisk = {
      key: '/h/.ares1',
      holdsLogs: true,
      freeBytes: () => Promise.reject(new Error('statfs failed')),
    };
    expect(await pruner.roundNow(disk)).toEqual({
      reason: 'disk_low',
      runs: 0,
      scouts: 0,
      files: 0,
      bytes: 0,
      key: '/h/.ares1',
    });
    for (const f of recent.raw) expect(existsSync(f), f).toBe(true);
    expect(String(warn.mock.calls[0]?.[0])).toContain('statfs failed');
    expect(prunedEvents()).toEqual([]);
  });

  it('runs one round at a time once started, and joins a round asked for the same disk', async () => {
    const { s, run } = setup();
    const recent = run('completed', daysAgo(2));
    const steps: string[] = [];
    let rounds = 0;
    const pruner = new RawLogPruner(
      s,
      () => NOW,
      async () => {
        const n = ++rounds;
        steps.push(`housekeeping ${n}`);
        await new Promise((r) => setTimeout(r, 10));
        steps.push(`housekeeping ${n} done`);
      },
    );
    const a = lowDisk(() => recent.raw, { onLook: () => steps.push('look a') });
    const b = lowDisk(() => [], {
      base: GiB,
      holdsLogs: false,
      onLook: () => steps.push('look b'),
    });
    b.disk.key = '/work';
    const first = pruner.roundNow(a.disk);
    expect(pruner.roundNow(a.disk)).toBe(first);
    const second = pruner.roundNow(b.disk);
    await new Promise((r) => setTimeout(r, 30));
    // Not before the pruner starts.
    expect(steps).toEqual([]);

    pruner.start({ timer: false });
    expect(await first).toMatchObject({ runs: 1, files: 4 });
    expect(await second).toMatchObject({ key: '/work', files: 0 });
    expect(steps).toEqual([
      'housekeeping 1',
      'housekeeping 2',
      'housekeeping 1 done',
      'housekeeping 2 done',
      'look a',
      'look a',
      'housekeeping 3',
      'housekeeping 3 done',
      'look b',
    ]);
    // Over: the same disk gets a round of its own again.
    const again = pruner.roundNow(a.disk);
    expect(again).not.toBe(first);
    expect(await again).toMatchObject({ files: 0 });
  });

  it('skips a scout removed with its repo meanwhile, and goes on', async () => {
    const { s, run, scout, prunedEvents } = setup();
    // A repo of its own with no Run, which may be removed, its scouts with it.
    const other = s.createRepo({
      name: 'other',
      path: '/tmp/other',
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    const oldest = run('completed', daysAgo(20));
    const removed = scout('completed', daysAgo(10));
    s.updateScout(removed.id, { repoId: other.id });
    const newer = run('failed', daysAgo(5));
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    // The room never comes back; the repo goes while the round looks at the disk.
    const { disk } = lowDisk(() => [], {
      base: GiB,
      onLook: (n) => {
        if (n === 2) s.deleteRepo(other.id);
      },
    });

    const data = await pruner.roundNow(disk);
    for (const f of [...oldest.raw, ...newer.raw]) expect(existsSync(f), f).toBe(false);
    // Gone from the store: its raw log is no longer the round's to delete.
    for (const f of removed.raw) expect(existsSync(f), f).toBe(true);
    expect(data).toMatchObject({ runs: 2, scouts: 0, files: 8 });
    expect(prunedEvents().map((e) => e.data)).toEqual([data]);
  });

  it('records what it deleted when it fails partway', async () => {
    const { s, run, prunedEvents } = setup();
    const oldest = run('completed', daysAgo(20));
    const newer = run('failed', daysAgo(5));
    const bytes = sizes(oldest.raw);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    const { disk } = lowDisk(() => [], {
      base: GiB,
      onLook: (n) => {
        // The store fails while the round deletes the next Run's.
        if (n === 2) {
          vi.spyOn(s, 'getRun').mockImplementation(() => {
            throw new Error('database is locked');
          });
        }
      },
    });

    expect(await pruner.roundNow(disk)).toBeNull();
    expect(String(warn.mock.calls[0]?.[0])).toContain('database is locked');
    for (const f of oldest.raw) expect(existsSync(f), f).toBe(false);
    for (const f of newer.raw) expect(existsSync(f), f).toBe(true);
    expect(prunedEvents().map((e) => e.data)).toEqual([
      {
        reason: 'disk_low',
        runs: 1,
        scouts: 0,
        files: 4,
        bytes,
        key: '/h/.ares1',
        freeBytes: GiB,
      },
    ]);
  });

  it('records what it deleted when stopped partway, and deletes nothing more', async () => {
    const { s, run, prunedEvents } = setup();
    const oldest = run('completed', daysAgo(20));
    const newer = run('failed', daysAgo(5));
    const pruner = new RawLogPruner(s, () => NOW);
    pruner.start({ timer: false });
    const { disk, looks } = lowDisk(() => [], {
      base: GiB,
      onLook: (n) => {
        if (n === 2) pruner.stop();
      },
    });

    expect(await pruner.roundNow(disk)).toBeNull();
    expect(looks).toEqual([GiB, GiB]);
    for (const f of oldest.raw) expect(existsSync(f), f).toBe(false);
    for (const f of newer.raw) expect(existsSync(f), f).toBe(true);
    expect(prunedEvents().map((e) => e.data)).toEqual([
      expect.objectContaining({ reason: 'disk_low', runs: 1, files: 4, freeBytes: GiB }),
    ]);
  });

  it('does nothing once stopped', async () => {
    const { s, run, prunedEvents } = setup();
    const recent = run('completed', daysAgo(2));
    let rounds = 0;
    const pruner = new RawLogPruner(
      s,
      () => NOW,
      () => {
        rounds++;
      },
    );
    const { disk, looks } = lowDisk(() => recent.raw);
    const waiting = pruner.roundNow(disk);
    pruner.stop();
    expect(await waiting).toBeNull();
    expect(await pruner.roundNow(disk)).toBeNull();
    expect(rounds).toBe(0);
    expect(looks).toEqual([]);
    for (const f of recent.raw) expect(existsSync(f), f).toBe(true);
    expect(prunedEvents()).toEqual([]);
  });
});
