import { afterEach, describe, expect, it } from 'vitest';
import {
  availability,
  conflictWaitSpans,
  diskLowSpans,
  diskWaitSpans,
  globalTimeRecordsOf,
  groupedTimeParts,
  minutes,
  RUN_TIME_PART_GROUP,
  type RunRecords,
  type RunTimePart,
  runTimePartLabels,
  runTimeParts,
  runTimes,
  sleepsOf,
  targetWaitSpans,
  timeParts,
  workSwitchesOf,
} from '../src/engine/times.js';
import { setLang } from '../src/i18n.js';

const T0 = Date.parse('2026-11-19T00:00:00.000Z');
/** Time `min` minutes (and `ms` milliseconds) after T0, as ISO. */
const at = (min: number, ms = 0) => new Date(T0 + min * 60_000 + ms).toISOString();
const MIN = 60_000;

describe('runTimes', () => {
  let id = 0;
  const event = (type: string, min: number, data: Record<string, unknown> = {}) => ({
    id: ++id,
    type,
    ts: at(min),
    data,
  });
  const status = (to: string, min: number) => event('run.status', min, { status: to });
  const blocked = (min: number) => event('run.blocked', min);
  const created = { createdAt: at(0), finishedAt: null };

  // Created at 0, queued until a status event says otherwise.
  const records: RunRecords = {
    attempts: [
      { startedAt: at(5), endedAt: at(15) },
      // Redone after a failed check: counts too.
      { startedAt: at(16), endedAt: at(21, 30_500) },
      { startedAt: at(60), endedAt: at(64) },
      // Still running: not counted.
      { startedAt: at(150), endedAt: null },
    ],
    approvals: [
      { createdAt: at(70), decidedAt: at(130) },
      // Not decided yet: not counted.
      { createdAt: at(140), decidedAt: null },
    ],
    events: [
      event('run.created', 0),
      // Queued behind another Run for 5 minutes.
      status('running', 5),
      event('task.started', 5),
      // Blocked: the status change comes first, then the block.
      status('blocked', 25),
      blocked(25),
      event('run.note', 30),
      // Retried: the block lasted until here, and the Run is requeued for 3 minutes.
      status('queued', 45),
      status('running', 48),
      // The assessment's discussion counts as waiting for a human too; answering requeues.
      status('blocked', 50),
      blocked(50),
      status('queued', 53),
      status('running', 54),
      status('waiting_approval', 70),
      // Approved: requeued for a moment.
      status('queued', 130),
      status('running', 130),
      // Paused for 10 minutes, resumed into the queue for 2.
      status('paused', 135),
      status('queued', 145),
      status('running', 147),
      // Blocked again and not over yet: not counted.
      status('blocked', 160),
      blocked(160),
    ],
  };

  it('sums the executions, the queueing, the decided approvals, the blocks and the pauses', () => {
    expect(runTimes(created, records)).toEqual({
      totalMs: null,
      agentMs: 10 * MIN + 5 * MIN + 30_500 + 4 * MIN,
      queuedMs: (5 + 3 + 1 + 2) * MIN,
      conflictWaitMs: 0,
      stoppedMs: 0,
      diskWaitMs: 0,
      targetWaitMs: 0,
      approvalMs: 60 * MIN,
      blockedMs: 20 * MIN + 3 * MIN,
      pausedMs: 10 * MIN,
      sleptMs: 0,
    });
  });

  it('gives the total once the Run has finished', () => {
    expect(runTimes({ createdAt: at(0), finishedAt: at(957) }, records).totalMs).toBe(957 * MIN);
  });

  it('goes by the order the events were recorded in', () => {
    const shuffled = { ...records, events: [...records.events].reverse() };
    expect(runTimes(created, shuffled)).toMatchObject({
      queuedMs: 11 * MIN,
      blockedMs: 23 * MIN,
      pausedMs: 10 * MIN,
    });
  });

  it('counts a Run that waited most of its time in the queue', () => {
    const times = runTimes(
      { createdAt: at(0), finishedAt: at(35) },
      {
        attempts: [{ startedAt: at(30), endedAt: at(35) }],
        approvals: [],
        events: [status('running', 30), status('completed', 35)],
      },
    );
    expect(times).toMatchObject({ totalMs: 35 * MIN, agentMs: 5 * MIN, queuedMs: 30 * MIN });
  });

  it('does not count a queue or a pause that is not over yet', () => {
    const empty = { attempts: [], approvals: [] };
    // Still waiting for its first start.
    expect(runTimes(created, { ...empty, events: [] }).queuedMs).toBe(0);
    // Still paused, and queued again after being paused.
    const paused = [status('running', 2), status('paused', 4)];
    expect(runTimes(created, { ...empty, events: paused })).toMatchObject({
      queuedMs: 2 * MIN,
      pausedMs: 0,
    });
    const resumed = [...paused, status('queued', 9)];
    expect(runTimes(created, { ...empty, events: resumed })).toMatchObject({
      queuedMs: 2 * MIN,
      pausedMs: 5 * MIN,
    });
  });

  it('counts a pause that ended the Run, until it was terminated', () => {
    const times = runTimes(
      { createdAt: at(0), finishedAt: at(30) },
      {
        attempts: [],
        approvals: [],
        events: [status('running', 0), status('paused', 10), status('cancelled', 30)],
      },
    );
    expect(times).toMatchObject({ queuedMs: 0, pausedMs: 20 * MIN });
  });

  it('is all zero for a Run without records', () => {
    expect(
      runTimes(
        { createdAt: at(0), finishedAt: at(1) },
        { attempts: [], approvals: [], events: [] },
      ),
    ).toEqual({
      totalMs: MIN,
      agentMs: 0,
      queuedMs: 0,
      conflictWaitMs: 0,
      stoppedMs: 0,
      diskWaitMs: 0,
      targetWaitMs: 0,
      approvalMs: 0,
      blockedMs: 0,
      pausedMs: 0,
      sleptMs: 0,
    });
  });

  describe('with the machine asleep', () => {
    const slept = (from: number, to: number) => ({ from: at(from), to: at(to) });
    const without = runTimes(created, records);

    it('is as without sleeps when the machine never slept within the Run', () => {
      expect(runTimes(created, { ...records, sleeps: [] })).toEqual(without);
      // Before the Run was created, and after its latest status change while it goes on.
      expect(
        runTimes(created, { ...records, sleeps: [slept(-100, -10), slept(165, 300)] }),
      ).toEqual(without);
    });

    it.each([
      ['the queue', slept(1, 3), 'queuedMs', 2],
      ['an execution', slept(7, 9), 'agentMs', 2],
      ['a block', slept(30, 40), 'blockedMs', 10],
      ['the assessment discussion', slept(51, 52), 'blockedMs', 1],
      ['an approval', slept(80, 100), 'approvalMs', 20],
      ['a pause', slept(137, 140), 'pausedMs', 3],
    ] as const)('takes a sleep in %s out of that part alone', (_, sleep, part, min) => {
      expect(runTimes(created, { ...records, sleeps: [sleep] })).toEqual({
        ...without,
        [part]: without[part] - min * MIN,
        sleptMs: min * MIN,
      });
    });

    it('counts a sleep while running between executions as asleep only', () => {
      // Running from 5 to 25, executing until 21:30 (the checks, say): no part has the time.
      expect(runTimes(created, { ...records, sleeps: [slept(22, 24)] })).toEqual({
        ...without,
        sleptMs: 2 * MIN,
      });
    });

    it('takes a sleep across several parts out of each, by the time in it', () => {
      // Executing until 21:30, blocked from 25 to 45, queued to 48, running to 50.
      const times = runTimes(created, { ...records, sleeps: [slept(20, 50)] });
      expect(times).toEqual({
        ...without,
        agentMs: without.agentMs - 90_500,
        blockedMs: without.blockedMs - 20 * MIN,
        queuedMs: without.queuedMs - 3 * MIN,
        sleptMs: 30 * MIN,
      });
    });

    it('takes a sleep out of every execution side by side, and counts it once', () => {
      const side = {
        attempts: [
          { startedAt: at(0), endedAt: at(10) },
          { startedAt: at(2), endedAt: at(12) },
        ],
        approvals: [],
        events: [status('running', 0), status('completed', 12)],
      };
      const finished = { createdAt: at(0), finishedAt: at(12) };
      expect(runTimes(finished, { ...side, sleeps: [slept(4, 8)] })).toMatchObject({
        totalMs: 12 * MIN,
        agentMs: (10 - 4 + 10 - 4) * MIN,
        sleptMs: 4 * MIN,
      });
    });

    it('counts overlapping sleeps once', () => {
      const times = runTimes(created, {
        ...records,
        sleeps: [slept(1, 3), slept(2, 4), slept(1, 3), slept(3, 4)],
      });
      expect(times).toEqual({ ...without, queuedMs: without.queuedMs - 3 * MIN, sleptMs: 3 * MIN });
    });

    it('counts only the part within the Run of a sleep across its creation or finish', () => {
      const finished = { createdAt: at(0), finishedAt: at(80) };
      const events = [
        status('running', 30),
        status('paused', 40),
        status('queued', 60),
        status('running', 70),
        status('completed', 80),
      ];
      const none = { attempts: [], approvals: [] };
      const times = runTimes(finished, {
        ...none,
        events,
        sleeps: [slept(-60, 10), slept(75, 200)],
      });
      // The total stays from creation to finish, sleeps and all.
      expect(times).toMatchObject({
        totalMs: 80 * MIN,
        queuedMs: (30 - 10 + 10) * MIN,
        pausedMs: 20 * MIN,
        sleptMs: (10 + 5) * MIN,
      });
    });

    it('counts, while the Run goes on, the sleeps in the stretches that ended', () => {
      // Running since 2 and not finished: the execution from 5 to 20 ended, the status did not.
      const going = {
        attempts: [
          { startedAt: at(5), endedAt: at(20) },
          { startedAt: at(22), endedAt: null },
        ],
        approvals: [],
        events: [status('running', 2)],
      };
      expect(
        runTimes(created, { ...going, sleeps: [slept(1, 3), slept(10, 12), slept(14, 15)] }),
      ).toMatchObject({ queuedMs: MIN, agentMs: 12 * MIN, sleptMs: (1 + 2 + 1) * MIN });
      // Not in an execution that ended nor before the latest status change: not counted yet.
      expect(runTimes(created, { ...going, sleeps: [slept(3, 4), slept(25, 40)] })).toMatchObject({
        queuedMs: 2 * MIN,
        agentMs: 15 * MIN,
        sleptMs: 0,
      });
    });

    it('leaves sleeps that end before they begin out', () => {
      expect(runTimes(created, { ...records, sleeps: [slept(3, 1), slept(2, 2)] })).toEqual(
        without,
      );
    });

    describe('in the queue with work switched off or waiting for an overlapping Run', () => {
      const turned = (on: boolean, min: number) => ({ ts: at(min), on });
      const none = { attempts: [], approvals: [] };
      const finished = { createdAt: at(0), finishedAt: at(80) };
      // Queued from 0 to 30, running to 40, paused to 60, queued again to 70, running to 80.
      const events = [
        status('running', 30),
        status('paused', 40),
        status('queued', 60),
        status('running', 70),
        status('completed', 80),
      ];
      const off = [turned(false, 10), turned(true, 25)];

      it('takes a sleep with work switched off out of the time stopped', () => {
        expect(
          runTimes(finished, { ...none, events, workSwitches: off, sleeps: [slept(15, 20)] }),
        ).toMatchObject({ queuedMs: 25 * MIN, stoppedMs: 10 * MIN, sleptMs: 5 * MIN });
      });

      it('takes the sleeps out of the queue first, then tells the time stopped from the rest', () => {
        // Asleep from 5 to 15: half of it queued, half with work switched off.
        const times = runTimes(finished, {
          ...none,
          events,
          workSwitches: off,
          sleeps: [slept(5, 15)],
        });
        expect(times).toMatchObject({
          queuedMs: (5 + 5 + 10) * MIN,
          stoppedMs: 10 * MIN,
          pausedMs: 20 * MIN,
          sleptMs: 10 * MIN,
        });
        // Nothing is counted twice: the parts in the queue and asleep add up to its time.
        expect(times.queuedMs + times.stoppedMs + times.sleptMs).toBe(40 * MIN);
      });

      it('takes a sleep while waiting for an overlapping Run out of the wait', () => {
        const conflictEvents = [
          status('running', 0),
          event('run.waiting_conflict', 5, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
          status('queued', 5),
          status('running', 40),
          status('completed', 50),
        ];
        const ended = { createdAt: at(0), finishedAt: at(50) };
        expect(
          runTimes(ended, { ...none, events: conflictEvents, sleeps: [slept(20, 30)] }),
        ).toMatchObject({ queuedMs: 0, conflictWaitMs: 25 * MIN, sleptMs: 10 * MIN });
        // Asleep from 15 to 25, with work switched off from 10 to 20: each part loses its share.
        const times = runTimes(ended, {
          ...none,
          events: conflictEvents,
          workSwitches: [turned(false, 10), turned(true, 20)],
          sleeps: [slept(15, 25)],
        });
        expect(times).toMatchObject({
          queuedMs: 0,
          stoppedMs: 5 * MIN,
          conflictWaitMs: 20 * MIN,
          sleptMs: 10 * MIN,
        });
        expect(times.queuedMs + times.stoppedMs + times.conflictWaitMs + times.sleptMs).toBe(
          35 * MIN,
        );
      });
    });
  });

  describe('with work switched off', () => {
    const turned = (on: boolean, min: number) => ({ ts: at(min), on });
    const none = { attempts: [], approvals: [] };
    // Queued from 0 to 30, running to 40, paused to 60, queued again to 70, running to 80.
    const events = [
      status('running', 30),
      status('paused', 40),
      status('queued', 60),
      status('running', 70),
      status('completed', 80),
    ];
    const finished = { createdAt: at(0), finishedAt: at(80) };

    it('tells the time queued with work switched off apart from the queue', () => {
      // Off from 10 to 25, while queued.
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [turned(false, 10), turned(true, 25)],
      });
      expect(times).toMatchObject({
        queuedMs: (10 + 5 + 10) * MIN,
        stoppedMs: 15 * MIN,
        pausedMs: 20 * MIN,
      });
    });

    it('counts work switched off before the Run was created', () => {
      // Off since before the Run, on again at 20; off again from 65 to after the Run finished.
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [turned(true, -100), turned(false, -50), turned(true, 20), turned(false, 65)],
      });
      expect(times).toMatchObject({
        queuedMs: (10 + 5) * MIN,
        stoppedMs: (20 + 5) * MIN,
      });
      // Off all along: the Run's whole time in the queue was waiting for work to be switched on.
      expect(
        runTimes(finished, { ...none, events, workSwitches: [turned(false, -1)] }),
      ).toMatchObject({ queuedMs: 0, stoppedMs: 40 * MIN });
    });

    it('does not take the switch while the Run is running or paused', () => {
      // Off from 32 to 38 (running) and from 45 to 55 (paused): the queue keeps all its time.
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [turned(false, 32), turned(true, 38), turned(false, 45), turned(true, 55)],
      });
      expect(times).toEqual(runTimes(finished, { ...none, events }));
      expect(times).toMatchObject({ queuedMs: 40 * MIN, stoppedMs: 0, pausedMs: 20 * MIN });
      // Switched off while running and on while paused: the queue before and after is all queue.
      expect(
        runTimes(finished, {
          ...none,
          events,
          workSwitches: [turned(false, 35), turned(true, 50)],
        }),
      ).toMatchObject({ queuedMs: 40 * MIN, stoppedMs: 0 });
      // Switched off while paused: the Run is resumed into the queue with work off.
      expect(
        runTimes(finished, {
          ...none,
          events,
          workSwitches: [turned(false, 50), turned(true, 64)],
        }),
      ).toMatchObject({ queuedMs: (30 + 6) * MIN, stoppedMs: 4 * MIN, pausedMs: 20 * MIN });
    });

    it('is as without switches when work stayed on', () => {
      const without = runTimes(created, records);
      expect(runTimes(created, { ...records, workSwitches: [] })).toEqual(without);
      expect(
        runTimes(created, { ...records, workSwitches: [turned(true, -10), turned(true, 3)] }),
      ).toEqual(without);
    });

    it('does not count a stretch in the queue that is not over yet', () => {
      expect(
        runTimes(created, { ...none, events: [], workSwitches: [turned(false, 1)] }),
      ).toMatchObject({ queuedMs: 0, stoppedMs: 0 });
    });

    it('counts switches on and off within one stretch in the queue', () => {
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [
          turned(false, 2),
          turned(true, 4),
          // Switched off twice in a row: off from the first.
          turned(false, 10),
          turned(false, 12),
          turned(true, 20),
          // Switched on again just as the Run started running.
          turned(false, 28),
          turned(true, 30),
        ],
      });
      expect(times).toMatchObject({ queuedMs: (30 - 14) * MIN + 10 * MIN, stoppedMs: 14 * MIN });
    });
  });

  describe('waiting for an overlapping Run', () => {
    const none = { attempts: [], approvals: [] };
    const waiting = (min: number, blockedBy = 'run-a', paths = ['src/a.ts']) =>
      event('run.waiting_conflict', min, { stageId: 'assess', blockedBy, paths });
    const finished = { createdAt: at(0), finishedAt: at(50) };

    it('tells the wait after the assessment apart from the queue, until the Run starts again', () => {
      // Assessed from 0 to 5, then back in the queue for run-a (the wait is recorded just before
      // the requeue), and for run-b from 20 on: one wait, until the Run starts again at 40.
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        waiting(20, 'run-b'),
        status('running', 40),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 0,
        conflictWaitMs: 35 * MIN,
      });
    });

    it('divides the time as before without such a wait', () => {
      const events = [
        status('running', 0),
        status('queued', 5),
        status('running', 40),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 35 * MIN,
        conflictWaitMs: 0,
      });
    });

    it('counts a wait that began in the queue from when it was recorded', () => {
      // Passed by in the queue from 10 on; it waits on until it leaves the queue at 30.
      const events = [waiting(10), status('running', 30), status('completed', 50)];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 10 * MIN,
        conflictWaitMs: 20 * MIN,
      });
    });

    it('ends the wait when the Run leaves the queue, and does not count a wait not over', () => {
      // Paused while waiting at 15, resumed into the queue at 25 waiting for nothing.
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        status('paused', 15),
        status('queued', 25),
        status('running', 30),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 5 * MIN,
        conflictWaitMs: 10 * MIN,
        pausedMs: 10 * MIN,
      });
      const still = [status('running', 0), waiting(5), status('queued', 5)];
      expect(runTimes(created, { ...none, events: still })).toMatchObject({
        queuedMs: 0,
        conflictWaitMs: 0,
      });
    });

    it('counts the time work was switched off as stopped, not as waiting', () => {
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        status('running', 40),
        status('completed', 50),
      ];
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [
          { ts: at(10), on: false },
          { ts: at(20), on: true },
        ],
      });
      expect(times).toMatchObject({ queuedMs: 0, stoppedMs: 10 * MIN, conflictWaitMs: 25 * MIN });
      // Nothing is counted twice: the parts add up to the time not spent executing.
      expect(times.queuedMs + times.stoppedMs + times.conflictWaitMs).toBe(35 * MIN);
    });
  });

  describe('waiting for the target branch to be fixed', () => {
    const none = { attempts: [], approvals: [] };
    const waiting = (min: number, data: Record<string, unknown> = {}) =>
      event('run.waiting_target', min, {
        repo: 'acme/app',
        commit: 'c0ffee',
        phase: 'setup',
        command: 'npm ci',
        since: at(min),
        ...data,
      });
    const finished = { createdAt: at(0), finishedAt: at(50) };
    const sum = (times: ReturnType<typeof runTimes>) =>
      times.queuedMs + times.stoppedMs + times.targetWaitMs + times.conflictWaitMs + times.sleptMs;

    it('tells the wait after a failed setup apart from the queue, until the Run starts again', () => {
      // Its setup failed on the broken branch at 5: back in the queue (the wait is recorded just
      // before the requeue) until the branch is fixed and the Run starts again at 40.
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        status('running', 40),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 0,
        targetWaitMs: 35 * MIN,
        conflictWaitMs: 0,
      });
    });

    it('counts a wait that began in the queue from when it was recorded', () => {
      // Queued from 0, held back from 10 on as its repo's target branch is broken.
      const events = [waiting(10), status('running', 30), status('completed', 50)];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 10 * MIN,
        targetWaitMs: 20 * MIN,
      });
    });

    it('ends the wait when the Run leaves the queue, and does not count a wait not over', () => {
      // Paused while waiting at 15, resumed into the queue at 25 waiting for nothing.
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        status('paused', 15),
        status('queued', 25),
        status('running', 30),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 5 * MIN,
        targetWaitMs: 10 * MIN,
        pausedMs: 10 * MIN,
      });
      const still = [status('running', 0), waiting(5), status('queued', 5)];
      expect(runTimes(created, { ...none, events: still })).toMatchObject({
        queuedMs: 0,
        targetWaitMs: 0,
      });
    });

    it('takes the sleeps out first, then the time stopped, which counts as stopped', () => {
      const events = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        status('running', 40),
        status('completed', 50),
      ];
      // Work switched off from 10 to 20, the machine asleep from 15 to 25.
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [
          { ts: at(10), on: false },
          { ts: at(20), on: true },
        ],
        sleeps: [{ from: at(15), to: at(25) }],
      });
      expect(times).toMatchObject({
        queuedMs: 0,
        stoppedMs: 5 * MIN,
        targetWaitMs: 20 * MIN,
        sleptMs: 10 * MIN,
      });
      expect(sum(times)).toBe(35 * MIN);
    });

    it('counts the time also spent waiting for an overlapping Run as the target wait only', () => {
      // Waiting for run-a from 5, and for the target branch too from 15: both until 40.
      const conflictFirst = [
        status('running', 0),
        event('run.waiting_conflict', 5, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
        status('queued', 5),
        waiting(15, { phase: 'verify', command: 'npm test' }),
        status('running', 40),
        status('completed', 50),
      ];
      const times = runTimes(finished, { ...none, events: conflictFirst });
      expect(times).toMatchObject({
        queuedMs: 0,
        conflictWaitMs: 10 * MIN,
        targetWaitMs: 25 * MIN,
      });
      expect(sum(times)).toBe(35 * MIN);
      // Waiting for the target branch from 5, passed by for run-a in the queue from 20: none of
      // it counts as waiting for run-a.
      const targetFirst = [
        status('running', 0),
        waiting(5),
        status('queued', 5),
        event('run.waiting_conflict', 20, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
        status('running', 40),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events: targetFirst })).toMatchObject({
        queuedMs: 0,
        conflictWaitMs: 0,
        targetWaitMs: 35 * MIN,
      });
    });

    it('splits the queue with work switched off, a sleep and both waits, counting none twice', () => {
      // Queued from 5 to 45: waiting for run-a from 10, for the target branch from 20; work off
      // from 15 to 25, the machine asleep from 22 to 30.
      const events = [
        status('running', 0),
        status('queued', 5),
        event('run.waiting_conflict', 10, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
        waiting(20),
        status('running', 45),
        status('completed', 50),
      ];
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [
          { ts: at(15), on: false },
          { ts: at(25), on: true },
        ],
        sleeps: [{ from: at(22), to: at(30) }],
      });
      expect(times).toMatchObject({
        queuedMs: 5 * MIN,
        // Off from 15 to 22 awake.
        stoppedMs: 7 * MIN,
        // From 30 to 45: from 20 to 22 work was off, from 22 to 30 the machine asleep.
        targetWaitMs: 15 * MIN,
        // From 10 to 15, before the wait for the target branch and before work was off.
        conflictWaitMs: 5 * MIN,
        sleptMs: 8 * MIN,
      });
      expect(sum(times)).toBe(40 * MIN);
    });

    it('takes no time from the queue for a wait whose data cannot be read', () => {
      const events = [
        status('running', 0),
        waiting(5, { since: undefined }),
        status('queued', 5),
        status('running', 40),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 35 * MIN,
        targetWaitMs: 0,
      });
    });
  });

  describe('waiting for room on the disks', () => {
    const none = { attempts: [], approvals: [] };
    const waiting = (min: number, data: Record<string, unknown> = {}) =>
      event('run.waiting_disk', min, {
        key: '/home/me/.ares1',
        path: '/home/me/.ares1',
        freeBytes: 1024 ** 3,
        totalBytes: 500 * 1024 ** 3,
        lowBytes: 2 * 1024 ** 3,
        okBytes: 5 * 1024 ** 3,
        since: at(min),
        disks: 1,
        ...data,
      });
    const targetWaiting = (min: number) =>
      event('run.waiting_target', min, {
        repo: 'acme/app',
        commit: 'c0ffee',
        phase: 'setup',
        command: 'npm ci',
        since: at(min),
      });
    const finished = { createdAt: at(0), finishedAt: at(50) };
    const sum = (times: ReturnType<typeof runTimes>) =>
      times.queuedMs +
      times.stoppedMs +
      times.diskWaitMs +
      times.targetWaitMs +
      times.conflictWaitMs +
      times.sleptMs;

    it('tells the wait apart from the queue while the disk was low, not after', () => {
      // Queued from 0, held back from 10 as a disk was low until 30; started at 40, behind
      // another Run once the disk had room again.
      const events = [waiting(10), status('running', 40), status('completed', 50)];
      const times = runTimes(finished, {
        ...none,
        events,
        diskLows: [{ from: at(10), to: at(30) }],
      });
      expect(times).toMatchObject({ queuedMs: 20 * MIN, diskWaitMs: 20 * MIN, agentMs: 0 });
      expect(sum(times)).toBe(40 * MIN);
      // Without the stretches the disks were low, the wait lasts until the Run left the queue.
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 10 * MIN,
        diskWaitMs: 30 * MIN,
      });
      // A disk still low: the wait lasts until the Run left the queue.
      expect(
        runTimes(finished, { ...none, events, diskLows: [{ from: at(8), to: null }] }),
      ).toMatchObject({ queuedMs: 10 * MIN, diskWaitMs: 30 * MIN });
    });

    it('counts no time a disk was low that the Run did not record waiting for', () => {
      const events = [status('running', 40), status('completed', 50)];
      expect(
        runTimes(finished, { ...none, events, diskLows: [{ from: at(10), to: at(30) }] }),
      ).toMatchObject({ queuedMs: 40 * MIN, diskWaitMs: 0 });
    });

    it('ends the wait when the Run leaves the queue, and does not count a wait not over', () => {
      // Paused while waiting at 15, resumed into the queue at 25 waiting for nothing.
      const events = [
        waiting(5),
        status('paused', 15),
        status('queued', 25),
        status('running', 30),
        status('completed', 50),
      ];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 5 * MIN + 5 * MIN,
        diskWaitMs: 10 * MIN,
        pausedMs: 10 * MIN,
      });
      expect(runTimes(created, { ...none, events: [waiting(5)] })).toMatchObject({
        queuedMs: 0,
        diskWaitMs: 0,
      });
    });

    it('takes the sleeps out first, then the time stopped, which counts as stopped', () => {
      const events = [waiting(5), status('running', 40), status('completed', 50)];
      // Low from 5 to 35; work switched off from 10 to 15, the machine asleep from 20 to 25.
      const times = runTimes(finished, {
        ...none,
        events,
        workSwitches: [
          { ts: at(10), on: false },
          { ts: at(15), on: true },
        ],
        sleeps: [{ from: at(20), to: at(25) }],
        diskLows: [{ from: at(5), to: at(35) }],
      });
      expect(times).toMatchObject({
        queuedMs: 10 * MIN,
        stoppedMs: 5 * MIN,
        diskWaitMs: 20 * MIN,
        sleptMs: 5 * MIN,
      });
      expect(sum(times)).toBe(40 * MIN);
    });

    it('counts the time also spent waiting for the target branch or a Run as the disk wait', () => {
      // Waiting for the target branch from 5 and for run-a from 8, both until 40; a disk was low
      // from 10 to 20, the Run waiting for it.
      const events = [
        status('running', 0),
        targetWaiting(5),
        status('queued', 5),
        event('run.waiting_conflict', 8, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
        waiting(10),
        status('running', 40),
        status('completed', 50),
      ];
      const times = runTimes(finished, {
        ...none,
        events,
        diskLows: [{ from: at(10), to: at(20) }],
      });
      expect(times).toMatchObject({
        queuedMs: 0,
        diskWaitMs: 10 * MIN,
        // From 5 to 10, and from 20 to 40 once the disk had room again.
        targetWaitMs: 25 * MIN,
        conflictWaitMs: 0,
      });
      expect(sum(times)).toBe(35 * MIN);
      // Only waiting for run-a besides: the time outside the disk wait is its.
      const conflictOnly = [
        status('running', 0),
        event('run.waiting_conflict', 5, { blockedBy: 'run-a', paths: ['src/a.ts'] }),
        status('queued', 5),
        waiting(10),
        status('running', 40),
        status('completed', 50),
      ];
      const split = runTimes(finished, {
        ...none,
        events: conflictOnly,
        diskLows: [{ from: at(10), to: at(20) }],
      });
      expect(split).toMatchObject({ queuedMs: 0, diskWaitMs: 10 * MIN, conflictWaitMs: 25 * MIN });
      expect(sum(split)).toBe(35 * MIN);
    });

    it('takes no time from the queue for a wait whose data cannot be read', () => {
      const events = [waiting(5, { key: '' }), status('running', 40), status('completed', 50)];
      expect(runTimes(finished, { ...none, events })).toMatchObject({
        queuedMs: 40 * MIN,
        diskWaitMs: 0,
      });
    });
  });
});

describe('targetWaitSpans', () => {
  let id = 0;
  const event = (type: string, min: number, data: Record<string, unknown> = {}) => ({
    id: ++id,
    type,
    ts: at(min),
    data,
  });
  const broken = {
    repo: 'acme/app',
    commit: 'c0ffee',
    phase: 'setup',
    command: 'npm ci',
    since: at(1),
  };

  it('gives each wait and what it waited on, until the Run leaves the queue or waits anew', () => {
    const first = event('run.waiting_target', 2, broken);
    const queued = event('run.status', 2, { status: 'queued' });
    // Broken again on another commit while it waits.
    const second = event('run.waiting_target', 9, { ...broken, commit: 'dead02', since: at(8) });
    const running = event('run.status', 12, { status: 'running' });
    // A task's verify command failed on the broken branch: the Run stopped before the task.
    const third = event('run.waiting_target', 20, {
      ...broken,
      phase: 'verify',
      command: 'npm test',
      taskId: 'task-1',
      stageRunId: 'sr-1',
    });
    const requeued = event('run.status', 20, { status: 'queued' });
    expect(targetWaitSpans([requeued, third, running, second, queued, first])).toEqual([
      { ...broken, phase: 'setup', fromId: first.id, from: at(2), toId: second.id, to: at(9) },
      {
        ...broken,
        commit: 'dead02',
        since: at(8),
        fromId: second.id,
        from: at(9),
        toId: running.id,
        to: at(12),
      },
      // Still waiting.
      {
        ...broken,
        phase: 'verify',
        command: 'npm test',
        taskId: 'task-1',
        stageRunId: 'sr-1',
        fromId: third.id,
        from: at(20),
        toId: Number.POSITIVE_INFINITY,
        to: null,
      },
    ]);
  });

  it('starts no wait from an event whose data cannot be read, but ends the one before', () => {
    const events = [
      event('run.waiting_target', 1, broken),
      event('run.waiting_target', 2, { ...broken, phase: 'deploy' }),
      event('run.waiting_target', 3, { ...broken, taskId: 'task-1' }),
      event('run.status', 4, { status: 'running' }),
    ];
    expect(targetWaitSpans(events).map((w) => [w.from, w.to])).toEqual([[at(1), at(2)]]);
  });

  it('is none without such an event', () => {
    const events = [
      event('run.waiting_conflict', 1, { blockedBy: 'run-a' }),
      event('run.status', 2, { status: 'running' }),
    ];
    expect(targetWaitSpans(events)).toEqual([]);
  });
});

describe('conflictWaitSpans', () => {
  let id = 0;
  const event = (type: string, min: number, data: Record<string, unknown> = {}) => ({
    id: ++id,
    type,
    ts: at(min),
    data,
  });

  it('gives each wait, its Run and paths, until the Run leaves the queue or waits for another', () => {
    const first = event('run.waiting_conflict', 5, { blockedBy: 'run-a', paths: ['src/a', 3] });
    const queued = event('run.status', 5, { status: 'queued' });
    const second = event('run.waiting_conflict', 9, { blockedBy: 'run-b', paths: ['docs'] });
    const running = event('run.status', 12, { status: 'running' });
    const third = event('run.waiting_conflict', 20, { blockedBy: 'run-a' });
    expect(conflictWaitSpans([third, running, second, queued, first])).toEqual([
      {
        runId: 'run-a',
        paths: ['src/a'],
        fromId: first.id,
        from: at(5),
        toId: second.id,
        to: at(9),
      },
      {
        runId: 'run-b',
        paths: ['docs'],
        fromId: second.id,
        from: at(9),
        toId: running.id,
        to: at(12),
      },
      // Still waiting.
      {
        runId: 'run-a',
        paths: [],
        fromId: third.id,
        from: at(20),
        toId: Number.POSITIVE_INFINITY,
        to: null,
      },
    ]);
  });

  it('starts no wait from an event without the Run waited for', () => {
    const events = [
      event('run.waiting_conflict', 1, { blockedBy: 'run-a' }),
      event('run.waiting_conflict', 2, {}),
      event('run.status', 3, { status: 'running' }),
    ];
    expect(conflictWaitSpans(events).map((w) => [w.runId, w.to])).toEqual([['run-a', at(2)]]);
  });
});

describe('workSwitchesOf', () => {
  it('reads the switches from the master.working events, leaving out those without on/off', () => {
    const types: string[] = [];
    const switches = workSwitchesOf({
      listGlobalEventsOfType: (type) => {
        types.push(type);
        return [
          { ts: at(1), data: { on: false } },
          { ts: at(2), data: {} },
          { ts: at(3), data: { on: 'true' } },
          { ts: at(4), data: { on: true } },
        ];
      },
    });
    expect(types).toEqual(['master.working']);
    expect(switches).toEqual([
      { ts: at(1), on: false },
      { ts: at(4), on: true },
    ]);
  });
});

describe('sleepsOf', () => {
  it('reads the sleeps from the master.slept events, leaving out those it cannot read', () => {
    const types: string[] = [];
    const sleeps = sleepsOf({
      listGlobalEventsOfType: (type) => {
        types.push(type);
        return [
          { ts: at(10), data: { from: at(1), to: at(9) } },
          { ts: at(11), data: { from: at(2) } },
          { ts: at(12), data: { from: 3, to: at(4) } },
          { ts: at(13), data: { from: 'last night', to: at(5) } },
          { ts: at(14), data: { from: at(6), to: 'this morning' } },
          // Ends before it began, or as it began.
          { ts: at(15), data: { from: at(8), to: at(7) } },
          { ts: at(16), data: { from: at(8), to: at(8) } },
          { ts: at(30), data: { from: at(20), to: at(29) } },
        ];
      },
    });
    expect(types).toEqual(['master.slept']);
    expect(sleeps).toEqual([
      { from: at(1), to: at(9) },
      { from: at(20), to: at(29) },
    ]);
  });

  it('reads the work switch, the sleeps and the disks low once each, for every Run', () => {
    const types: string[] = [];
    const disk = {
      key: '/home',
      path: '/home',
      paths: ['/home'],
      freeBytes: 1,
      totalBytes: 10,
      lowBytes: 2,
      okBytes: 5,
    };
    const global = globalTimeRecordsOf({
      listGlobalEventsOfType: (type) => {
        types.push(type);
        if (type === 'master.slept') {
          return [{ id: 2, type, ts: at(5), data: { from: at(1), to: at(4) } }];
        }
        if (type === 'master.disk_low') return [{ id: 3, type, ts: at(6), data: disk }];
        if (type === 'master.disk_ok') return [{ id: 4, type, ts: at(9), data: disk }];
        return [{ id: 1, type, ts: at(0), data: { on: false } }];
      },
    });
    expect(types.sort()).toEqual([
      'master.disk_low',
      'master.disk_ok',
      'master.slept',
      'master.working',
    ]);
    expect(global).toEqual({
      workSwitches: [{ ts: at(0), on: false }],
      sleeps: [{ from: at(1), to: at(4) }],
      diskLows: [{ from: at(6), to: at(9) }],
    });
  });
});

describe('diskLowSpans', () => {
  let id = 0;
  const disk = (key: string) => ({
    key,
    path: key,
    paths: [key],
    freeBytes: 1,
    totalBytes: 10,
    lowBytes: 2,
    okBytes: 5,
  });
  const event = (type: string, min: number, data: Record<string, unknown>) => ({
    id: ++id,
    type,
    ts: at(min),
    data,
  });

  it("gives each disk's stretches low, by the order of the events, one still low open", () => {
    const aLow = event('master.disk_low', 1, disk('/a'));
    const bLow = event('master.disk_low', 3, disk('/b'));
    // Found low again while low, or fine while not: nothing changes.
    const aAgain = event('master.disk_low', 4, disk('/a'));
    const aOk = event('master.disk_ok', 6, disk('/a'));
    const aOkAgain = event('master.disk_ok', 7, disk('/a'));
    const aLowLater = event('master.disk_low', 10, disk('/a'));
    // Its data cannot be read: left out.
    const bOkUnread = event('master.disk_ok', 11, { key: '/b' });
    const other = event('master.slept', 12, { from: at(11), to: at(12) });
    expect(diskLowSpans([aLowLater, other, bOkUnread, aOkAgain, aOk, aAgain, bLow, aLow])).toEqual([
      { from: at(1), to: at(6) },
      { from: at(3), to: null },
      { from: at(10), to: null },
    ]);
  });

  it('is none without a disk found low', () => {
    expect(diskLowSpans([event('master.disk_ok', 1, disk('/a'))])).toEqual([]);
  });
});

describe('diskWaitSpans', () => {
  let id = 0;
  const event = (type: string, min: number, data: Record<string, unknown> = {}) => ({
    id: ++id,
    type,
    ts: at(min),
    data,
  });
  const low = {
    key: '/home',
    path: '/home',
    freeBytes: 1024,
    totalBytes: 4096,
    lowBytes: 2048,
    okBytes: 3072,
    since: at(1),
    disks: 1,
  };

  it('gives each wait and the disk it waited on, until the Run leaves the queue or waits anew', () => {
    const first = event('run.waiting_disk', 2, low);
    // Another disk found low while the first was fine again.
    const second = event('run.waiting_disk', 9, { ...low, key: '/data', since: at(8) });
    const running = event('run.status', 12, { status: 'running' });
    const requeued = event('run.status', 20, { status: 'queued' });
    const third = event('run.waiting_disk', 21, { ...low, since: at(20) });
    expect(diskWaitSpans([third, requeued, running, second, first])).toEqual([
      { ...low, fromId: first.id, from: at(2), toId: second.id, to: at(9) },
      {
        ...low,
        key: '/data',
        since: at(8),
        fromId: second.id,
        from: at(9),
        toId: running.id,
        to: at(12),
      },
      {
        ...low,
        since: at(20),
        fromId: third.id,
        from: at(21),
        toId: Number.POSITIVE_INFINITY,
        to: null,
      },
    ]);
  });

  it('starts no wait from an event whose data cannot be read, but ends the one before', () => {
    const events = [
      event('run.waiting_disk', 1, low),
      event('run.waiting_disk', 2, { ...low, since: undefined }),
      event('run.waiting_disk', 3, { ...low, disks: 0 }),
      event('run.status', 4, { status: 'running' }),
    ];
    expect(diskWaitSpans(events).map((w) => [w.from, w.to])).toEqual([[at(1), at(2)]]);
    expect(diskWaitSpans([event('run.waiting_target', 1, low)])).toEqual([]);
  });
});

describe('availability', () => {
  // Four hours, from minute 0 to minute 240.
  const window = { from: at(0), to: at(240) };
  const off = (min: number) => ({ ts: at(min), on: false });
  const on = (min: number) => ({ ts: at(min), on: true });
  const sleep = (from: number, to: number) => ({ from: at(from), to: at(to) });
  /** The parts in minutes, after checking they add up to the total. */
  const split = (records: Parameters<typeof availability>[1], w = window) => {
    const a = availability(w, records);
    expect(a.workingMs + a.switchedOffMs + a.sleptMs).toBe(a.totalMs);
    expect([a.from, a.to]).toEqual([w.from, w.to]);
    return {
      total: a.totalMs / MIN,
      working: a.workingMs / MIN,
      off: a.switchedOffMs / MIN,
      slept: a.sleptMs / MIN,
    };
  };

  it('is all working time with the switch never turned off and no sleep', () => {
    expect(split({})).toEqual({ total: 240, working: 240, off: 0, slept: 0 });
    expect(split({ workSwitches: [], sleeps: [] })).toEqual(split({}));
    // Switched on again only: it was on anyway.
    expect(split({ workSwitches: [on(30)] })).toEqual(split({}));
  });

  it('tells apart the time the switch was off', () => {
    expect(split({ workSwitches: [off(60), on(90), off(200)] })).toEqual({
      total: 240,
      working: 240 - 30 - 40,
      off: 30 + 40,
      slept: 0,
    });
    // Turned off twice in a row: off from the first.
    expect(split({ workSwitches: [off(60), off(70), on(90)] }).off).toBe(30);
  });

  it('tells apart the time the machine slept with the switch on', () => {
    expect(split({ sleeps: [sleep(100, 130), sleep(150, 155)] })).toEqual({
      total: 240,
      working: 240 - 35,
      off: 0,
      slept: 35,
    });
  });

  it('counts a sleep with the switch off as switched off', () => {
    expect(split({ workSwitches: [off(60), on(90)], sleeps: [sleep(70, 80)] })).toEqual({
      total: 240,
      working: 210,
      off: 30,
      slept: 0,
    });
    // Asleep from before the switch went off to after it went on: only the time it was on.
    expect(split({ workSwitches: [off(60), on(90)], sleeps: [sleep(50, 100)] })).toEqual({
      total: 240,
      working: 240 - 30 - 20,
      off: 30,
      slept: 10 + 10,
    });
  });

  it('cuts sleeps across the ends of the window to the part within it', () => {
    expect(split({ sleeps: [sleep(-600, 20), sleep(230, 300)] })).toEqual({
      total: 240,
      working: 240 - 30,
      off: 0,
      slept: 20 + 10,
    });
    // Over before the window, or begun after it: none of it.
    expect(split({ sleeps: [sleep(-60, -10), sleep(240, 300)] }).slept).toBe(0);
    // Across the whole window.
    expect(split({ sleeps: [sleep(-60, 300)] })).toEqual({
      total: 240,
      working: 0,
      off: 0,
      slept: 240,
    });
  });

  it('counts sleeps that overlap once', () => {
    expect(
      split({ sleeps: [sleep(120, 140), sleep(100, 130), sleep(125, 126), sleep(100, 130)] }),
    ).toEqual({ total: 240, working: 200, off: 0, slept: 40 });
  });

  it('goes by the switch before the window for how the window begins', () => {
    // Turned off yesterday, on again half an hour into the window.
    expect(split({ workSwitches: [off(-1440), on(30)], sleeps: [sleep(10, 40)] })).toEqual({
      total: 240,
      working: 240 - 30 - 10,
      off: 30,
      slept: 10,
    });
    // Off before the window and never on again: all of it switched off, the sleeps too.
    expect(split({ workSwitches: [on(-2000), off(-1440)], sleeps: [sleep(10, 40)] })).toEqual({
      total: 240,
      working: 0,
      off: 240,
      slept: 0,
    });
    // On again before the window: none of it.
    expect(split({ workSwitches: [off(-1440), on(-60)] }).off).toBe(0);
    // Turned off right as the window begins, and on right as it ends.
    expect(split({ workSwitches: [off(0), on(240)] }).off).toBe(240);
  });

  it('splits a window with every kind of time together', () => {
    // Off 60–90 and from 200 on; asleep 20–40, 80–110 (half off) and 190–260 (mostly off).
    expect(
      split({
        workSwitches: [off(60), on(90), off(200)],
        sleeps: [sleep(20, 40), sleep(80, 110), sleep(190, 260)],
      }),
    ).toEqual({
      total: 240,
      working: 240 - 70 - 50,
      off: 30 + 40,
      slept: 20 + 20 + 10,
    });
  });

  it('is all zeros for a window that ends no later than it begins', () => {
    const records = { workSwitches: [off(-60)], sleeps: [sleep(-10, 300)] };
    for (const w of [
      { from: at(240), to: at(0) },
      { from: at(60), to: at(60) },
      { from: 'yesterday', to: at(60) },
    ]) {
      expect(split(records, w)).toEqual({ total: 0, working: 0, off: 0, slept: 0 });
    }
  });
});

describe('time texts', () => {
  it('rounds to whole minutes, at least one', () => {
    expect(minutes(0)).toBe(1);
    expect(minutes(20_000)).toBe(1);
    expect(minutes(90_000)).toBe(2);
    expect(minutes(957 * MIN + 10_000)).toBe(957);
  });

  it('leaves out the parts under half a minute', () => {
    expect(
      timeParts([
        ['Agent 执行', 40 * MIN],
        ['排队', 20],
        ['等审批', 0],
        ['卡住等人', 29_999],
        ['暂停', 30_000],
      ]),
    ).toEqual(['Agent 执行 40 分钟', '暂停 1 分钟']);
  });

  it('lists every part of the time but the total, named, in a fixed order', () => {
    const times = {
      pausedMs: 5,
      blockedMs: 4,
      approvalMs: 3,
      stoppedMs: 6,
      targetWaitMs: 9,
      diskWaitMs: 10,
      conflictWaitMs: 7,
      queuedMs: 2,
      agentMs: 1,
      sleptMs: 8,
      totalMs: 100,
    };
    expect(runTimeParts(times)).toEqual([
      ['Agent 执行', 1],
      ['排队', 2],
      ['错开等待', 7],
      ['停工', 6],
      ['等磁盘空间', 10],
      ['等目标分支修好', 9],
      ['等审批', 3],
      ['卡住等人', 4],
      ['暂停', 5],
      ['机器睡眠', 8],
    ]);
  });
});

describe('grouped time parts', () => {
  const times = {
    totalMs: 1000,
    agentMs: 1,
    queuedMs: 20,
    conflictWaitMs: 7000000,
    stoppedMs: 600000,
    diskWaitMs: 10000000000,
    targetWaitMs: 900000000,
    approvalMs: 300,
    blockedMs: 4000,
    pausedMs: 50000,
    sleptMs: 80000000,
  };
  const parts = Object.keys(runTimePartLabels()) as RunTimePart[];

  it('puts every part of the time but the total in exactly one group', () => {
    expect(Object.keys(RUN_TIME_PART_GROUP).sort()).toEqual([...parts].sort());
    for (const part of parts) {
      expect(['agent', 'queue', 'human', 'asleep']).toContain(RUN_TIME_PART_GROUP[part]);
    }
  });

  it('lists the agents, the queue, the waiting for a human and the machine asleep, in order', () => {
    // Waiting for an overlapping Run is waiting in the queue, for another Run; waiting for room on
    // a disk or the target branch to be fixed is waiting for a human, not the queue; the machine
    // asleep is neither the queue nor waiting for a human.
    expect(groupedTimeParts(times)).toEqual([
      ['Agent 执行', 1],
      ['排队', 20 + 7000000],
      ['等人', 600000 + 10000000000 + 900000000 + 300 + 4000 + 50000],
      ['机器睡眠', 80000000],
    ]);
  });

  it('puts the wait for the target branch to be fixed with the waits for a human', () => {
    expect(RUN_TIME_PART_GROUP.targetWaitMs).toBe('human');
    expect(runTimePartLabels().targetWaitMs).toBe('等目标分支修好');
  });

  it('puts the wait for room on a disk with the waits for a human', () => {
    expect(RUN_TIME_PART_GROUP.diskWaitMs).toBe('human');
    expect(runTimePartLabels().diskWaitMs).toBe('等磁盘空间');
  });

  it('names the agents, the queue and the machine asleep as their parts are named', () => {
    const labels = groupedTimeParts(times).map(([label]) => label);
    const named = runTimePartLabels();
    expect(labels.slice(0, 2)).toEqual([named.agentMs, named.queuedMs]);
    expect(labels[3]).toBe(named.sleptMs);
  });

  it('adds up to the parts of the time', () => {
    const sum = (list: [string, number][]) => list.reduce((s, [, ms]) => s + ms, 0);
    expect(sum(groupedTimeParts(times))).toBe(sum(runTimeParts(times)));
    // A human group is waiting for work to be switched on, room on a disk, the target branch to be
    // fixed, approvals, replies to a block and resumes.
    const human = groupedTimeParts(times).find(([label]) => label === '等人')?.[1];
    expect(human).toBe(
      times.stoppedMs +
        times.diskWaitMs +
        times.targetWaitMs +
        times.approvalMs +
        times.blockedMs +
        times.pausedMs,
    );
  });
});

describe('time texts in English', () => {
  afterEach(() => setLang('zh'));

  it("names the parts and groups of a Run's time in English", () => {
    setLang('en');
    const times = {
      totalMs: 100 * MIN,
      agentMs: 40 * MIN,
      queuedMs: 3 * MIN,
      conflictWaitMs: 4 * MIN,
      stoppedMs: 50 * MIN,
      diskWaitMs: 20 * MIN,
      targetWaitMs: 30 * MIN,
      approvalMs: 2 * MIN,
      blockedMs: 0,
      pausedMs: 0,
      sleptMs: 600 * MIN,
    };
    expect(timeParts(runTimeParts(times))).toEqual([
      'Agent work 40 min',
      'Queued 3 min',
      'Waiting for an overlapping Run 4 min',
      'Work switched off 50 min',
      'Waiting for disk space 20 min',
      'Waiting for the target branch to be fixed 30 min',
      'Awaiting approval 2 min',
      'Machine asleep 600 min',
    ]);
    expect(timeParts(groupedTimeParts(times))).toEqual([
      'Agent work 40 min',
      'Queued 7 min',
      'Waiting for a human 102 min',
      'Machine asleep 600 min',
    ]);
    expect(groupedTimeParts(times).map(([label]) => label)).toEqual([
      'Agent work',
      'Queued',
      'Waiting for a human',
      'Machine asleep',
    ]);
  });

  it('names every part of the time in English, without Chinese left', () => {
    setLang('en');
    const labels = Object.values(runTimePartLabels());
    expect(labels).toContain('Work switched off');
    expect(labels).toContain('Waiting for disk space');
    expect(labels).toContain('Waiting for the target branch to be fixed');
    expect(labels).toContain('Machine asleep');
    for (const label of labels) expect(label).not.toMatch(/[一-鿿]/);
  });
});
