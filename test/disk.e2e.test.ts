// One disk filling up, from start to end: the disk looked at on the timer is found low, the
// Master cleans up for it, a new Run waits in the queue, a Run whose check found the disk full
// goes back to the queue without spending its reworks or its issue's attempts, the automatic
// scout waits, and once there is room again both Runs go on by themselves and merge, their time
// telling the wait for disk space apart, a human told once each way. The detection, the engine,
// the cleanup and the notifications are each tested on their own elsewhere; this proves that
// together they get the Master through a full disk. Neither the real disk nor real time decides
// anything: a fake probe gives the room, and the looks come when the test fires the fake timer.

import { existsSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  DISK_WAIT_EVENT,
  ENOSPC_REQUEUE_EVENT,
} from '../src/config/flow.js';
import { attemptEventsPath } from '../src/engine/engine.js';
import { runTimeParts, storedRunTimes } from '../src/engine/times.js';
import { LABELS } from '../src/github/issues.js';
import { rawLogFiles } from '../src/logs/prune.js';
import type { Fetch, WebhookPayload } from '../src/notify/webhook.js';
import type { Run } from '../src/store/types.js';
import {
  done,
  FakeGitHub,
  fakeDiskProbe,
  fakeSleepTimer,
  GiB,
  git,
  type Harness,
  harness,
  initRepo,
  TEST_AGENTS_YAML,
  TEST_WORKFLOW_YAML,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;

/**
 * demo takes its requirements from GitHub issues. other, on the local backlog, has nothing to do
 * but scout by itself: demo's Runs waiting in the queue hold its own scout back anyway, so only a
 * repo with nothing else holding its scout shows that a low disk does. Both notification channels
 * on.
 */
const CONFIG = `
notify:
  system: true
  webhook:
    url: https://hook.example.com/ares1
github:
  repos:
    demo:
      template: dev
backlog:
  repos:
    other:
      template: dev
      scout:
        agent: scout
        auto: true
        max_proposals: 3
`;

describe('a disk filling up, end to end', () => {
  it('finds it low, cleans up, holds new Runs, sends a full-disk Run back unspent, and goes on once there is room, telling a human once each way', async () => {
    const gh = new FakeGitHub();
    const disks = fakeDiskProbe();
    const diskTimer = fakeSleepTimer();
    const sent: string[] = [];
    const posted: WebhookPayload[] = [];
    const fetch: Fetch = async (_url, init) => {
      posted.push(JSON.parse(String(init.body)) as WebhookPayload);
      return new Response('ok');
    };
    // While this file exists the disk is full: the repo's first check says so, and fails.
    const full = join(tmpDir('ares1-disk-'), 'full');
    h = await harness({
      agents: AGENTS,
      config: CONFIG,
      github: gh,
      workflow: TEST_WORKFLOW_YAML.replace('gate: true', 'gate: false'),
      verifyCommands: [
        `if [ -e ${full} ]; then echo 'write error: No space left on device' >&2; exit 1; fi`,
        'grep -q ok feature.txt',
      ],
      master: {
        diskProbe: disks.probe,
        diskTimer: diskTimer.timer,
        notice: (title) => sent.push(title),
        fetch,
      },
    });
    const t = h;
    const { store, engine } = t.master;
    const other = store.createRepo({
      name: 'other',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    t.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    // Each Run writes feature.txt and a file of its own, named after its worktree (its id), once
    // the gate lets it.
    let gate = Promise.resolve();
    t.scripts.coder = async (ctx) => {
      await gate;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(join(ctx.input.workdir, `${basename(ctx.input.workdir)}.txt`), 'ok\n');
      return done();
    };

    const events = (run: Run, type: string) =>
      store.listEvents(run.id).filter((e) => e.type === type);
    const status = (run: Run) => store.getRun(run.id).status;
    const everFailed = (run: Run) =>
      events(run, 'run.status').some((e) => e.data.status === 'failed');
    const coderCalls = () => t.fake.calls.filter((c) => c.model === 'coder');
    const issueRun = (number: number) => {
      const runs = store.listRuns().filter((r) => r.issue?.number === number);
      expect(runs).toHaveLength(1);
      const [run] = runs;
      if (!run) throw new Error(`no Run for #${number}`);
      return run;
    };
    const lows = () => store.listGlobalEventsOfType(DISK_LOW_EVENT);
    const oks = () => store.listGlobalEventsOfType(DISK_OK_EVENT);
    const pruned = () => store.listGlobalEventsOfType('logs.pruned');
    const otherScout = () => t.master.backlog.status().repos.find((r) => r.name === 'other')?.scout;
    /** The disk has `freeBytes` left; the timer fires, as it does every minute, and its look ends. */
    const lookAtDisks = async (freeBytes: number) => {
      disks.room(freeBytes);
      diskTimer.tick();
      await waitFor(
        () => t.master.diskWatch.disks()[0]?.freeBytes === freeBytes,
        'the look at the disks',
      );
    };

    // A Run that ended before, its raw logs well within retention: what the cleanup can delete.
    const earlier = t.run('先做完的需求');
    await t.waitStatus(earlier.id, 'completed');
    const earlierLogs = store
      .listRunAttempts(earlier.id)
      .flatMap((a) => rawLogFiles(a.logPath))
      .filter((file) => existsSync(file));
    expect(earlierLogs.length).toBeGreaterThan(0);
    const earlierBytes = earlierLogs.reduce((sum, file) => sum + statSync(file).size, 0);
    // The look at start found room enough.
    expect(t.master.diskWatch.disks()).toEqual([expect.objectContaining({ low: false })]);

    // A Run of issue #1 executing, its agent at work.
    let release = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    gh.add({ title: '添加 a', body: '写 a', labels: [LABELS.ready] });
    await t.master.issues.poll();
    const a = issueRun(1);
    expect(a.issue).toMatchObject({ number: 1, attempt: 1 });
    await waitFor(() => coderCalls().length === 2, "the coder of #1's Run to start");
    expect(status(a)).toBe('running');

    // The disk fills up. The next look finds it low, and records it once.
    writeFile(full, '');
    await lookAtDisks(GiB);
    expect(lows().map((e) => e.data)).toEqual([
      {
        key: t.home,
        path: t.home,
        paths: [t.home, join(t.home, 'worktrees'), join(t.home, 'tmp'), t.repoDir, other.path],
        freeBytes: GiB,
        totalBytes: 500 * GiB,
        lowBytes: DISK_LOW_FREE_BYTES,
        okBytes: DISK_OK_FREE_BYTES,
      },
    ]);
    const [low] = lows();
    if (!low) throw new Error('the disk was not recorded low');

    // The Master cleans up at once: the raw logs of the Run that is over go before retention (the
    // disk still low after each), the normalized events the dashboard shows stay. The executing
    // Run's are left alone, and it goes on.
    await waitFor(() => pruned().length === 1, 'the cleanup for the low disk');
    expect(pruned()[0]?.data).toEqual({
      reason: 'disk_low',
      runs: 1,
      scouts: 0,
      files: earlierLogs.length,
      bytes: earlierBytes,
      key: t.home,
      freeBytes: GiB,
    });
    for (const file of earlierLogs) expect(existsSync(file)).toBe(false);
    for (const attempt of store.listRunAttempts(earlier.id)) {
      expect(existsSync(attemptEventsPath(attempt.logPath))).toBe(true);
    }
    for (const attempt of store.listRunAttempts(a.id)) {
      expect(existsSync(attempt.logPath)).toBe(true);
    }
    expect(status(a)).toBe('running');
    expect(events(a, DISK_WAIT_EVENT)).toEqual([]);

    // A new Run, of issue #2, stops in the queue: it records its wait for room at once, and no
    // agent starts for it.
    const wait = {
      key: t.home,
      path: t.home,
      freeBytes: GiB,
      totalBytes: 500 * GiB,
      lowBytes: DISK_LOW_FREE_BYTES,
      okBytes: DISK_OK_FREE_BYTES,
      since: low.ts,
      disks: 1,
    };
    gh.add({ title: '添加 b', body: '写 b', labels: [LABELS.ready] });
    await t.master.issues.poll();
    const b = issueRun(2);
    expect(b.issue).toMatchObject({ number: 2, attempt: 1 });
    await waitFor(() => events(b, DISK_WAIT_EVENT).length > 0, "#2's Run to wait for room");
    expect(status(b)).toBe('queued');
    expect(events(b, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([wait]);

    // #1's agent ends, and its check finds the disk full: the Run goes back to the queue to wait
    // for room, neither failed nor reworked, still the issue's first attempt, the agent's work
    // kept in its worktree for the checks to run again on.
    release();
    await waitFor(() => events(a, DISK_WAIT_EVENT).length > 0, "#1's Run to wait for room");
    const requeued = await t.waitStatus(a.id, 'queued');
    expect(events(a, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      { ...wait, reason: 'enospc', step: 'check' },
    ]);
    expect(events(a, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    expect(events(a, 'task.rework')).toEqual([]);
    expect(everFailed(a)).toBe(false);
    expect(requeued).toMatchObject({ blocked: null, error: null });
    expect(requeued.issue).toMatchObject({ number: 1, attempt: 1 });
    expect(requeued.issue?.redo).toBeUndefined();
    expect(existsSync(join(requeued.worktreePath as string, `${a.id}.txt`))).toBe(true);
    // Still the same time low: the look after the failure recorded nothing more.
    expect(lows()).toHaveLength(1);

    // Kicked again, neither starts nor records its wait a second time.
    engine.kick();
    expect([status(a), status(b)]).toEqual(['queued', 'queued']);
    expect(events(a, DISK_WAIT_EVENT)).toHaveLength(1);
    expect(events(b, DISK_WAIT_EVENT)).toHaveLength(1);
    expect(coderCalls()).toHaveLength(2);

    // other has nothing to do, yet its automatic scout does not start: it waits for room.
    await t.master.backlog.poll();
    expect(store.listScouts({ limit: null })).toEqual([]);
    expect(otherScout()?.waiting?.reason).toBe(
      `磁盘空间偏低（${t.home} 所在的磁盘只剩 1.00 GB），等空间恢复`,
    );

    // Room again. The next look records the disk fine, and both Runs go on by themselves: #1's
    // only runs its checks again, #2's starts; both merge.
    rmSync(full);
    await lookAtDisks(10 * GiB);
    expect(oks().map((e) => e.data)).toEqual([
      {
        key: t.home,
        path: t.home,
        paths: [t.home, join(t.home, 'worktrees'), join(t.home, 'tmp'), t.repoDir, other.path],
        freeBytes: 10 * GiB,
        totalBytes: 500 * GiB,
        lowBytes: DISK_LOW_FREE_BYTES,
        okBytes: DISK_OK_FREE_BYTES,
        lowSince: low.ts,
      },
    ]);
    const [ok] = oks();
    if (!ok) throw new Error('the disk was not recorded fine again');
    const doneA = await t.waitStatus(a.id, 'completed');
    const doneB = await t.waitStatus(b.id, 'completed');
    expect(git(t.repoDir, 'show', `main:${a.id}.txt`)).toBe('ok');
    expect(git(t.repoDir, 'show', `main:${b.id}.txt`)).toBe('ok');
    expect(events(a, 'task.verify_resumed')).toHaveLength(1);
    expect(coderCalls()).toHaveLength(3);
    expect(coderCalls().filter((c) => basename(c.workdir) === a.id)).toHaveLength(1);

    // Nothing spent: no rework, no failure, no other Run for either issue, each still its first
    // attempt; each waited for room once.
    for (const [run, finished] of [
      [a, doneA],
      [b, doneB],
    ] as const) {
      expect(everFailed(run)).toBe(false);
      expect(events(run, 'task.rework')).toEqual([]);
      expect(events(run, DISK_WAIT_EVENT)).toHaveLength(1);
      expect(finished.issue?.attempt).toBe(1);
      expect(finished.issue?.redo).toBeUndefined();
    }
    expect(store.listRuns()).toHaveLength(3);
    expect([issueRun(1).id, issueRun(2).id]).toEqual([a.id, b.id]);

    // Their issues are closed as done.
    await t.master.issues.poll();
    for (const number of [1, 2]) {
      await waitFor(() => gh.get(number).state === 'closed', `issue #${number} to close`);
      expect(gh.get(number).stateReason).toBe('completed');
    }

    // Each Run's time tells its wait for disk space apart: some of the time the disk was low.
    const lowMs = Date.parse(ok.ts) - Date.parse(low.ts);
    for (const finished of [doneA, doneB]) {
      const times = storedRunTimes(store, finished);
      expect(times.diskWaitMs).toBeGreaterThan(0);
      expect(times.diskWaitMs).toBeLessThanOrEqual(lowMs);
      expect(runTimeParts(times)).toContainEqual(['等磁盘空间', times.diskWaitMs]);
    }

    // The automatic scout is no longer held: other's starts by itself.
    await t.master.backlog.poll();
    await waitFor(
      () =>
        store.listScouts({ repoId: other.id }).some((s) => s.status !== 'running') &&
        !t.master.scouting.running,
      "other's scout to end, its worktree removed",
    );
    expect(store.listScouts({ limit: null }).map((s) => [s.repoId, s.trigger])).toEqual([
      [other.id, 'auto'],
    ]);

    // A human was told once that the disk was low and once that it had room again, by each
    // channel: no more for the looks after the failure, nor for the Runs going on.
    await t.master.webhook.idle();
    expect(sent.filter((title) => title.startsWith('磁盘空间'))).toEqual([
      `磁盘空间不足：${t.home}`,
      `磁盘空间恢复了：${t.home}`,
    ]);
    expect(posted.filter((p) => p.kind === 'disk').map((p) => p.eventType)).toEqual([
      DISK_LOW_EVENT,
      DISK_OK_EVENT,
    ]);
  });
});
