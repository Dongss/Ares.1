import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAdapter, type FakeContext, type FakeOutcome } from '../src/adapters/fake.js';
import { AGENT_GH_TOKEN, AGENT_GITLAB_TOKEN } from '../src/adapters/process.js';
import type { AgentAdapter } from '../src/adapters/types.js';
import type { RunDetail, RunSummary } from '../src/api/types.js';
import { defaultSelfDevYaml } from '../src/config/defaults.js';
import {
  backoffMs,
  DISK_HEALTH_EVENTS,
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  DISK_WAIT_EVENT,
  ENOSPC_REQUEUE_EVENT,
  MAX_ENOSPC_REQUEUES,
  RATE_LIMIT_WAIT,
  REDO_BACKOFF_MAX_HOURS,
  RELATED_SNAPSHOTS_EVENT,
  rateLimitDelayMs,
  relatedSnapshotName,
  relatedSnapshotsData,
  serviceContainerName,
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_WAIT_EVENT,
  targetBranchHealth,
  targetCiHealthChange,
  trialServiceContainerName,
} from '../src/config/flow.js';
import { homePaths, relatedSnapshotsDir } from '../src/config/load.js';
import { repoEnvFile, saveRepoFiles, writeRepoEnv } from '../src/config/repo-env.js';
import {
  ACCEPTANCE_REPORT_JSON_SCHEMA,
  ASSESS_REPORT_JSON_SCHEMA,
  PLAN_REPORT_JSON_SCHEMA,
  TASK_REPORT_JSON_SCHEMA,
} from '../src/engine/contracts.js';
import { AGENT_RETRY_BACKOFF, attemptEventsPath, InvalidStateError } from '../src/engine/engine.js';
import { storedRunTimes, targetWaitSpans } from '../src/engine/times.js';
import { giteaChecks } from '../src/gitea/client.js';
import {
  codeBlock,
  LABELS,
  parseTargetRepair,
  RETRIES_EXHAUSTED_MARKER,
} from '../src/github/issues.js';
import type { PrReworkKind } from '../src/github/pr-rework.js';
import { MIN_SECRET_LENGTH } from '../src/github/redact.js';
import { runDigest } from '../src/github/scout.js';
import type { HostCheck } from '../src/host/code-host.js';
import { setLang } from '../src/i18n.js';
import { noticeFor } from '../src/notify/notice.js';
import { NotFoundError } from '../src/store/store.js';
import type { BlockInfo, EventRow, Run, StageRun, Task } from '../src/store/types.js';
import { runScriptDir } from '../src/verify/run-script.js';
import {
  bootId,
  listProcesses,
  type RecordedProcess,
  type ServiceGroupRecord,
  serviceContainerLabels,
  serviceGroupRecordPath,
} from '../src/verify/serve.js';
import { removeSnapshotDir } from '../src/workspace/related.js';
import {
  ASSESS_AGENTS_YAML,
  ASSESS_WORKFLOW_YAML,
  acceptance,
  assessment,
  blockOnAgentError,
  done,
  FAKE_DOCKER_MISSING_IMAGE,
  type FakeDocker,
  FakeGitea,
  FakeGitHub,
  FakeGitLab,
  fakeDiskProbe,
  fakeDocker,
  GiB,
  git,
  type Harness,
  type HarnessOptions,
  harness,
  initRepo,
  readEnvFile,
  review,
  type Script,
  TEST_AGENTS_YAML,
  TEST_WORKFLOW_YAML,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

/** TEST_WORKFLOW_YAML whose reworks and rollbacks, once used up, wait for a human. */
const WAIT_WHEN_EXHAUSTED = TEST_WORKFLOW_YAML.replace(
  '    on_agent_error: switch_agent\n',
  '    on_agent_error: switch_agent\n    on_exhausted: human\n',
);

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.unstubAllEnvs();
});

describe('engine: full run with fake agents', () => {
  it('implements, reviews, waits for merge approval, then merges into main', async () => {
    h = await harness();
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(waiting.worktreePath).toBeTruthy();
    const worktree = waiting.worktreePath as string;
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('ok\n');

    // One commit per task on the run branch, authored by the repo identity.
    const log = git(worktree, 'log', '--format=%s', `${waiting.baseCommit}..HEAD`);
    expect(log.split('\n')).toEqual(['编码: 添加 feature.txt']);

    // main is untouched until approval.
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(false);

    h.master.engine.approve(run.id, '可以合并');
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.finishedAt).toBeTruthy();
    expect(readFileSync(join(h.repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
    // Merged runs clean up their worktree and branch.
    expect(existsSync(worktree)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', `ares1/${run.id}`)).toBe('');

    const checks = h.master.store.listChecks(run.id);
    expect(checks.map((c) => [c.kind, c.passed])).toEqual([
      ['result', true],
      ['command', true],
      ['review', true],
      ['merge', true],
    ]);
  });

  it('records the model and effort of each attempt as they were when it ran', async () => {
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder, effort: high }
  reviewer: { cli: fake, model: reviewer, args: [--effort, low] }
`,
    });
    h.scripts.coder = (ctx) => {
      // what Claude Code reports in its system/init event
      ctx.input.onEvent?.({ type: 'model', model: 'fake-coder-1' });
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    // The effort field goes to the adapter; an --effort in args stays in extraArgs.
    const coderCall = h.fake.calls.find((c) => c.model === 'coder');
    expect(coderCall?.effort).toBe('high');
    const reviewerCall = h.fake.calls.find((c) => c.model === 'reviewer');
    expect(reviewerCall?.effort).toBeUndefined();
    expect(reviewerCall?.extraArgs).toEqual(['--effort', 'low']);

    const snapshot = () =>
      h?.master.store.listRunAttempts(run.id).map((a) => ({
        agentId: a.agentId,
        model: a.model,
        actual: a.actualModel,
        effort: a.effort,
      }));
    const expected = [
      { agentId: 'coder', model: 'coder', actual: 'fake-coder-1', effort: 'high' },
      { agentId: 'reviewer', model: 'reviewer', actual: null, effort: 'low' },
    ];
    expect(snapshot()).toEqual(expected);
    const events = h.master.store.listEvents(run.id).filter((e) => e.type === 'attempt.model');
    expect(events.map((e) => e.data.model)).toEqual(['fake-coder-1']);

    // Changing the config later does not rewrite history.
    const coder = h.master.config.agents.get('coder');
    if (coder) Object.assign(coder, { model: 'other', effort: 'max' });
    expect(snapshot()).toEqual(expected);
  });

  it('reworks in the same session when a verify command fails', async () => {
    h = await harness();
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), calls === 1 ? 'wrong\n' : 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const coderCalls = h.fake.calls.filter((c) => c.model === 'coder');
    expect(coderCalls).toHaveLength(2);
    // Rework resumes the previous session and carries the failing command's output.
    expect(coderCalls[1]?.resumeSessionId).toBeTruthy();
    expect(coderCalls[1]?.prompt).toContain('grep -q ok feature.txt');
    expect(coderCalls[1]?.prompt).toContain('没有通过验收');

    const tasks = h.master.store.listRunTasks(run.id);
    expect(tasks[0]?.retries).toBe(1);
    const attempts = h.master.store.listAttempts(tasks[0]?.id as string);
    expect(attempts.map((a) => a.outcome)).toEqual(['rework', 'passed']);
  });

  it('asks for rework when the agent does not report the agreed JSON', async () => {
    h = await harness();
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return calls === 1 ? { finalMessage: '我做完了' } : done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
    expect(h.fake.calls[1]?.prompt).toContain('没有找到约定格式的 JSON 结果');
  });

  it('goes back to implement when review finds must-fix issues', async () => {
    h = await harness();
    let reviews = 0;
    h.scripts.reviewer = () => {
      reviews++;
      return reviews === 1 ? review([{ severity: 'must', description: '缺少测试' }]) : review();
    };
    let coderRuns = 0;
    h.scripts.coder = (ctx) => {
      coderRuns++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), `ok\nround ${coderRuns}\n`);
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const stages = h.master.store
      .listStageRuns(run.id)
      .map((s) => `${s.stageId}#${s.round}:${s.status}`);
    expect(stages).toEqual([
      'implement#1:passed',
      'review#1:failed',
      'implement#2:passed',
      'review#2:passed',
      'merge#1:waiting_approval',
    ]);
    const secondImplement = h.fake.calls.filter((c) => c.model === 'coder')[1];
    expect(secondImplement?.prompt).toContain('缺少测试');
    expect(secondImplement?.resumeSessionId).toBeUndefined();

    // The second review round first checks the first round's issues; the first round has none.
    const reviewerPrompts = h.fake.calls.filter((c) => c.model === 'reviewer').map((c) => c.prompt);
    expect(reviewerPrompts).toHaveLength(2);
    expect(reviewerPrompts[0]).not.toContain('上一轮评审的意见');
    expect(reviewerPrompts[1]).toContain('## 上一轮评审的意见（第 1 轮）');
    expect(reviewerPrompts[1]).toContain('[必须修改] 缺少测试');
    expect(reviewerPrompts[1]).toContain('逐条确认上一轮的「必须修改」是否已经解决');

    // Rounds after the first are marked in the commit title.
    const waiting = h.master.store.getRun(run.id);
    const worktree = waiting.worktreePath as string;
    const log = git(worktree, 'log', '--format=%s', `${waiting.baseCommit}..HEAD`);
    expect(log.split('\n')).toEqual([
      '编码（第 2 轮）: 添加 feature.txt',
      '编码: 添加 feature.txt',
    ]);
  });

  it('asks the reviewer to redo a review whose output had the wrong format', async () => {
    h = await harness();
    let reviews = 0;
    h.scripts.reviewer = () => {
      reviews++;
      return reviews === 1 ? { finalMessage: '看起来没问题' } : review();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const reviewerPrompts = h.fake.calls.filter((c) => c.model === 'reviewer').map((c) => c.prompt);
    expect(reviewerPrompts).toHaveLength(2);
    expect(reviewerPrompts[0]).not.toContain('上一次评审没有完成');
    expect(reviewerPrompts[1]).toContain('## 上一次评审没有完成');
    expect(reviewerPrompts[1]).toContain('没有找到约定格式的 JSON 结果');
    expect(reviewerPrompts[1]).not.toContain('上一次评审的问题');
    // Same round: there is no previous round's review to check.
    expect(reviewerPrompts[1]).not.toContain('上一轮评审的意见');
  });

  it('tells the reviewer which verify commands already passed on the current code', async () => {
    h = await harness({ verifyCommands: ['grep -q ok feature.txt', 'test -f feature.txt'] });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const reviewerCall = h.fake.calls.find((c) => c.model === 'reviewer');
    expect(reviewerCall?.prompt).toContain('## 已通过的检查');
    expect(reviewerCall?.prompt).toContain('`grep -q ok feature.txt`、`test -f feature.txt`');
    expect(reviewerCall?.prompt).toContain('不需要重复运行');
  });

  it('tells a second review in a row the same verify commands passed', async () => {
    h = await harness({
      workflow: TEST_WORKFLOW_YAML.replace(
        '  - id: merge\n',
        '  - id: review2\n    name: 复审\n    kind: review\n    agent: reviewer\n    on_fail: implement\n  - id: merge\n',
      ),
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    // The first review's task passed on the same commit, without commands of its own.
    const prompts = h.fake.calls.filter((c) => c.model === 'reviewer').map((c) => c.prompt);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain('## 已通过的检查');
      expect(prompt).toContain('`grep -q ok feature.txt`');
    }
  });

  it("words the coding prompt after the running agent's permission", async () => {
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder, permission: safe }
  reviewer: { cli: fake, model: reviewer }
`,
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const coderCall = h.fake.calls.find((c) => c.model === 'coder');
    expect(coderCall?.permission).toBe('safe');
    expect(coderCall?.prompt).toContain('你只能修改文件，不能执行命令');
    expect(coderCall?.prompt).toContain('检查命令由 Master 在你完成后运行');
    expect(coderCall?.prompt).toContain('`grep -q ok feature.txt`');
    expect(coderCall?.prompt).not.toContain('先自己运行确认');
  });

  it('records the agent, model and effort in the commit body', async () => {
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder, effort: high }
  reviewer: { cli: fake, model: reviewer }
`,
    });
    h.scripts.coder = (ctx) => {
      ctx.input.onEvent?.({ type: 'model', model: 'fake-coder-1' });
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    const body = git(waiting.worktreePath as string, 'log', '-1', '--format=%b');
    expect(body).toContain(`Run: ${run.id}`);
    expect(body).toContain('Agent: coder (fake, model: fake-coder-1, effort: high)');
  });

  it('leaves the home directory out of the commit message, which may be pushed', async () => {
    h = await harness();
    const file = join(homedir(), '.ares1', 'worktrees', 'run-x', 'feature.txt');
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done(`写了 ${file}`);
    };
    const run = h.run(`改 ${file}`);
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    const message = git(waiting.worktreePath as string, 'log', '-1', '--format=%B');
    expect(message).toContain('改 ~/.ares1/worktrees/run-x/feature.txt');
    expect(message).toContain('写了 ~/.ares1/worktrees/run-x/feature.txt');
    expect(message).not.toContain(homedir());
    // The Run itself keeps the goal as it was given.
    expect(waiting.goal).toBe(`改 ${file}`);
  });

  it.each(['zh', 'en'] as const)(
    "masks the repo's variables in the commit messages, before the goal is cut (%s)",
    async (lang) => {
      h = await harness(lang === 'en' ? { config: 'language: en\n' } : {});
      try {
        const secret = 'sk-commit-5e6f7a8b9c0d';
        writeRepoEnv(h.master.paths, h.repo.id, { TOKEN: secret });
        h.scripts.coder = (ctx) => {
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done(`connected with ${secret}, wrote feature.txt`);
        };
        // The value reaches past the 60 characters of the goal that go in the title.
        const lead = 'x'.repeat(55);
        const run = h.run(`${lead} ${secret}\n${secret} again`);
        const waiting = await h.waitStatus(run.id, 'waiting_approval');
        const message = git(waiting.worktreePath as string, 'log', '-1', '--format=%B');
        expect(message.split('\n')[0]).toBe(`编码: ${lead} ***`);
        expect(message).toContain('connected with ***, wrote feature.txt');
        expect(message).toContain(`Run: ${run.id}`);
        expect(message).not.toContain(secret.slice(0, MIN_SECRET_LENGTH));
        // The Run keeps the goal as it was given.
        expect(waiting.goal).toContain(secret);

        // Nor in what the merge puts on the target branch: main moved, so it is merged in first.
        writeFile(join(h.repoDir, 'other.txt'), 'from main\n');
        git(h.repoDir, 'add', '-A');
        git(h.repoDir, 'commit', '-q', '-m', 'main moved');
        h.master.engine.approve(run.id);
        await h.waitStatus(run.id, 'completed');
        const log = git(h.repoDir, 'log', 'main', '--format=%B');
        expect(log).toContain(`Merge main into ${waiting.branch}`);
        expect(log).toContain('connected with ***, wrote feature.txt');
        expect(log).not.toContain(secret.slice(0, MIN_SECRET_LENGTH));
      } finally {
        setLang('zh');
      }
    },
  );

  it('a rejected merge approval sends the comment back to implement', async () => {
    h = await harness();
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(() => h?.master.engine.reject(run.id, '  ')).toThrow(/必须填写意见/);
    h.master.engine.reject(run.id, '请把文件名改成 feature.md');
    await waitFor(
      () => h?.master.store.countStageRounds(run.id, 'merge') === 2,
      'second merge round',
    );
    await h.waitStatus(run.id, 'waiting_approval');
    const implementPrompts = h.fake.calls.filter((c) => c.model === 'coder').map((c) => c.prompt);
    expect(implementPrompts[1]).toContain('请把文件名改成 feature.md');
    expect(implementPrompts[1]).toContain('审批被驳回');
  });

  it('passes a placeholder stage without doing anything; a gated one waits for a human', async () => {
    const workflow = TEST_WORKFLOW_YAML.replace(
      '  - id: merge\n',
      '  - id: e2e\n    name: E2E\n    kind: placeholder\n  - id: merge\n',
    );
    h = await harness({ workflow });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const store = h.master.store;
    const stages = store.listStageRuns(run.id).map((sr) => [sr.stageId, sr.status]);
    expect(stages).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    expect(store.listEvents(run.id).map((e) => e.type)).toContain('stage.placeholder');
    // No agent ran for it: one coder and one reviewer call only.
    expect(h.fake.calls).toHaveLength(2);
    // Rejecting the merge goes back to implement, not to the placeholder.
    h.master.engine.reject(run.id, '再改改');
    await waitFor(() => store.countStageRounds(run.id, 'merge') === 2, 'second merge round');
    expect(store.countStageRounds(run.id, 'implement')).toBe(2);
    await h.waitStatus(run.id, 'waiting_approval');
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');

    // With its gate turned on, the placeholder waits for an approval (e.g. a manual E2E check).
    const gated = h.run('人工验收', { stages: { e2e: { gate: true } } });
    await h.waitStatus(gated.id, 'waiting_approval');
    const current = store.getStageRun(store.getRun(gated.id).currentStageRunId as string);
    expect(current.stageId).toBe('e2e');
    h.master.engine.reject(gated.id, 'E2E 没过');
    await waitFor(
      () => store.countStageRounds(gated.id, 'implement') === 2,
      'rolled back to implement',
    );
  });

  it('with on_exhausted: human, blocks after max_retries, rolls back, and a manual retry can switch agent', async () => {
    h = await harness();
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'wrong\n');
      writeFile(join(ctx.input.workdir, 'junk.txt'), 'junk\n');
      return done();
    };
    // Set on the stage only: a rework follows the stage's effective setting.
    const run = h.run('目标', { stages: { implement: { escalate: { on_exhausted: 'human' } } } });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('task_failed');
    expect(blocked.blocked?.message).toContain('Task「编码」返工 2 次后仍未通过验收');
    expect(blocked.error).toBeNull();
    // 1 first try + 2 reworks (max_retries: 2)
    expect(h.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(3);
    // A task that finally fails is rolled back to before it started.
    const worktree = blocked.worktreePath as string;
    expect(existsSync(join(worktree, 'junk.txt'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');

    await h.master.engine.retry(run.id, { agentId: 'coder2', note: '用 coder2 再试一次' });
    await h.waitStatus(run.id, 'waiting_approval');
    const coder2 = h.fake.calls.filter((c) => c.model === 'coder2');
    expect(coder2).toHaveLength(1);
    expect(coder2[0]?.prompt).toContain('用 coder2 再试一次');
    expect(h.master.store.listRunTasks(run.id)[0]?.agentId).toBe('coder2');
  });

  it('pausing stops the agent and discards its changes; resuming redoes the task', async () => {
    h = await harness();
    let calls = 0;
    h.scripts.coder = async (ctx) => {
      calls++;
      writeFile(join(ctx.input.workdir, 'partial.txt'), 'half\n');
      if (calls === 1) {
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        return done();
      }
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    await waitFor(() => calls === 1, 'agent to start');
    const paused = await h.master.engine.pause(run.id);
    expect(paused.status).toBe('paused');
    const worktree = paused.worktreePath as string;
    expect(existsSync(join(worktree, 'partial.txt'))).toBe(false);
    const attempts = h.master.store.listRunAttempts(run.id);
    expect(attempts[0]?.status).toBe('stopped');

    h.master.engine.resume(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
    // The redo starts a fresh session.
    expect(h.fake.calls[1]?.resumeSessionId).toBeUndefined();
  });

  it('cancels a running run and keeps its worktree', async () => {
    h = await harness();
    h.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const run = h.run();
    await waitFor(() => h?.fake.calls.length === 1, 'agent to start');
    const cancelled = await h.master.engine.cancel(run.id);
    expect(cancelled.status).toBe('cancelled');
    expect(existsSync(cancelled.worktreePath as string)).toBe(true);
    expect(h.master.store.listRunTasks(run.id)[0]?.status).toBe('cancelled');
  });

  it('cancels a running Run once when cancelled twice at once, the second refused', async () => {
    h = await harness();
    h.scripts.coder = async (ctx) => {
      writeFile(join(ctx.input.workdir, 'partial.txt'), 'half\n');
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const run = h.run();
    await waitFor(() => h?.fake.calls.length === 1, 'agent to start');
    const { engine, store } = h.master;
    const [first, second] = await Promise.allSettled([
      engine.cancel(run.id),
      engine.cancel(run.id),
    ]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'cancelled' } });
    expect(second).toMatchObject({ status: 'rejected' });
    expect((second as PromiseRejectedResult).reason).toBeInstanceOf(InvalidStateError);
    const cancels = store
      .listEvents(run.id)
      .filter((e) => e.type === 'run.status' && e.data.status === 'cancelled');
    expect(cancels).toHaveLength(1);
    expect(existsSync(join(store.getRun(run.id).worktreePath as string, 'partial.txt'))).toBe(
      false,
    );
  });

  it('runs one Run at a time; the next starts when the first waits for a human', async () => {
    h = await harness();
    const first = h.run('第一个');
    const second = h.run('第二个');
    expect(h.master.store.getRun(second.id).status).toBe('queued');
    await h.waitStatus(first.id, 'waiting_approval');
    await h.waitStatus(second.id, 'waiting_approval');
    // Approving puts the first back at the head of the queue.
    h.master.engine.approve(first.id);
    await h.waitStatus(first.id, 'completed');
  });

  it('syncs main when it moved, re-runs checks, then merges', async () => {
    h = await harness();
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    writeFile(join(h.repoDir, 'other.txt'), 'from main\n');
    git(h.repoDir, 'add', '-A');
    git(h.repoDir, 'commit', '-q', '-m', 'main moved');

    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(readFileSync(join(h.repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(readFileSync(join(h.repoDir, 'other.txt'), 'utf8')).toBe('from main\n');
    expect(h.master.store.listEvents(run.id).some((e) => e.type === 'merge.synced')).toBe(true);
  });

  it('refuses to merge into a checked-out target branch with uncommitted changes', async () => {
    h = await harness();
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    writeFile(join(h.repoDir, 'README.md'), '# local edit\n');

    h.master.engine.approve(run.id);
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('target_dirty');
    expect(readFileSync(join(h.repoDir, 'README.md'), 'utf8')).toBe('# local edit\n');

    git(h.repoDir, 'checkout', '--', 'README.md');
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(true);
  });

  /** A Run blocked because main, checked out in the repo, has an uncommitted edit. */
  async function blockOnDirtyTarget(target: Harness): Promise<Run> {
    const run = target.run();
    await target.waitStatus(run.id, 'waiting_approval');
    writeFile(join(target.repoDir, 'README.md'), '# local edit\n');
    target.master.engine.approve(run.id);
    const blocked = await target.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('target_dirty');
    await waitFor(() => target.master.engine.activeRunIds.length === 0, 'the Run to stop');
    return blocked;
  }

  it('goes on merging by itself once the changes on the target branch are gone', async () => {
    const sent: string[] = [];
    h = await harness({
      config: 'notify:\n  system: true\n',
      master: { notice: (title) => sent.push(title) },
    });
    const { store, engine } = h.master;
    const run = await blockOnDirtyTarget(h);
    expect(run.blocked?.message).toContain('README.md');
    expect(run.blocked?.message).toContain('提交或丢弃这些改动后，Run 会自动继续合并，不用重试');
    expect(sent.at(-1)).toContain('Run 卡住了');

    // The changes are still there: nothing changes, and nobody is notified again.
    const events = store.listEvents(run.id).length;
    const notices = sent.length;
    expect(await engine.checkDirtyTargets()).toEqual([]);
    expect(store.getRun(run.id)).toMatchObject({
      status: 'blocked',
      blocked: { kind: 'target_dirty' },
    });
    expect(store.listEvents(run.id)).toHaveLength(events);
    expect(sent).toHaveLength(notices);

    // Committed: main moved, so the merge stage syncs and checks again before it fast-forwards.
    git(h.repoDir, 'commit', '-q', '-am', 'local edit');
    expect(await engine.checkDirtyTargets()).toEqual([run.id]);
    await h.waitStatus(run.id, 'completed');
    expect(readFileSync(join(h.repoDir, 'README.md'), 'utf8')).toBe('# local edit\n');
    expect(readFileSync(join(h.repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
    const after = store.listEvents(run.id);
    expect(after.find((e) => e.type === 'merge.target_clean')?.data).toEqual({ target: 'main' });
    expect(after.some((e) => e.type === 'merge.synced')).toBe(true);
    expect(after.filter((e) => e.type === 'run.blocked')).toHaveLength(1);
    expect(after.some((e) => e.type === 'run.retry')).toBe(false);
    // Nothing is left to check.
    expect(await engine.checkDirtyTargets()).toEqual([]);
  });

  it('checks the target branch again by itself while a Run waits for it', async () => {
    h = await harness({ master: { dirtyTargetCheckMs: 20 } });
    const { store } = h.master;
    const run = await blockOnDirtyTarget(h);
    // Several checks find the changes still there and leave the Run as it is.
    const events = store.listEvents(run.id).length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(store.getRun(run.id).status).toBe('blocked');
    expect(store.listEvents(run.id)).toHaveLength(events);

    // Discarded: the next check moves it on, with no call from anyone.
    git(h.repoDir, 'checkout', '--', 'README.md');
    await h.waitStatus(run.id, 'completed');
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(true);
  });

  it('does not go on by itself while the work switch is off; switching it on checks again', async () => {
    h = await harness();
    const { store, engine } = h.master;
    const run = await blockOnDirtyTarget(h);
    git(h.repoDir, 'checkout', '--', 'README.md');

    engine.setWorking(false);
    expect(await engine.checkDirtyTargets()).toEqual([]);
    expect(store.getRun(run.id).status).toBe('blocked');
    expect(store.listEvents(run.id).some((e) => e.type === 'merge.target_clean')).toBe(false);

    engine.setWorking(true);
    await h.waitStatus(run.id, 'completed');
    expect(store.listEvents(run.id).some((e) => e.type === 'merge.target_clean')).toBe(true);
  });

  it('goes on at start when the changes were cleared while the Master was stopped', async () => {
    const first = await harness();
    const run = await blockOnDirtyTarget(first);
    await first.close();
    git(first.repoDir, 'checkout', '--', 'README.md');

    h = await harness({ home: first.home, repoDir: first.repoDir });
    await h.waitStatus(run.id, 'completed');
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(true);
  });

  it('with on_exhausted: human, blocks on max_loops and a retry grants one more round', async () => {
    h = await harness({ workflow: WAIT_WHEN_EXHAUSTED });
    h.scripts.reviewer = () => review([{ severity: 'must', description: '还是不行' }]);
    const run = h.run('目标', { max_loops: 1 });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('max_loops');
    expect(h.master.store.countStageRounds(run.id, 'implement')).toBe(2);

    h.scripts.reviewer = () => review();
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.master.store.countStageRounds(run.id, 'implement')).toBe(3);
  });

  it('refuses to create a Run with an unknown repo or template, or invalid overrides', async () => {
    h = await harness();
    const { engine, store } = h.master;
    const create = (input: Partial<Parameters<typeof engine.createRun>[0]>) => () =>
      engine.createRun({ repo: 'demo', template: 'dev', goal: '目标', ...input });
    expect(create({ repo: 'nope' })).toThrow(NotFoundError);
    expect(create({ template: 'nope' })).toThrow(/模板 nope 不存在或无效/);
    expect(create({ goal: '  ' })).toThrow(InvalidStateError);
    expect(create({ overrides: { budget_usd: -1 } })).toThrow(/budget_usd/);
    expect(create({ overrides: { stages: { nope: { gate: false } } } })).toThrow(/阶段 nope/);
    expect(store.listRuns()).toEqual([]);
  });

  it('run overrides can turn off the merge gate', async () => {
    h = await harness();
    const run = h.run('目标', { stages: { merge: { gate: false } } });
    await h.waitStatus(run.id, 'completed');
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(true);
  });

  it('discards files a reviewer changed', async () => {
    h = await harness();
    h.scripts.reviewer = (ctx) => {
      writeFile(join(ctx.input.workdir, 'reviewer-was-here.txt'), 'x\n');
      return review();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(existsSync(join(waiting.worktreePath as string, 'reviewer-was-here.txt'))).toBe(false);
  });

  it('ends the Run as failed when setup commands fail, keeping the workspace', async () => {
    h = await harness({ setupCommands: ['echo 依赖装不上 && false'] });
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe(
      '准备命令 `echo 依赖装不上 && false` 失败（退出码 1）。输出末尾：\n```\n依赖装不上\n\n```\nRun 结束，工作目录和分支已保留。',
    );
    expect(h.master.store.listEvents(run.id).map((e) => e.type)).not.toContain('run.blocked');
    expect(h.fake.calls).toEqual([]);
    // The workspace is kept and on record, like any failed Run's.
    const base = git(h.repoDir, 'rev-parse', 'main');
    expect(failed).toMatchObject({ baseCommit: base, headCommit: base });
    expect(existsSync(failed.worktreePath as string)).toBe(true);
    expect(git(h.repoDir, 'branch', '--list', failed.branch as string)).not.toBe('');
    // Nothing waits for a human: the next Run starts.
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
    h.master.store.updateRepo(h.repo.id, { setupCommands: [] });
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  it('gives agents and the setup and verify commands no GitHub or GitLab credentials', async () => {
    vi.stubEnv('GH_TOKEN', 'gho_master');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', 'ghe_master');
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', 'ghe_master2');
    vi.stubEnv('GITLAB_TOKEN', 'glpat-master');
    vi.stubEnv('GLAB_TOKEN', 'glpat-glab');
    vi.stubEnv('ARES1_TEST_KEEP', 'kept');
    const out = tmpDir('ares1-env-');
    h = await harness({
      // The setup command also leaves a gh login behind, which the next agent must not get.
      setupCommands: [`env > ${out}/setup.env && echo token > "$GH_CONFIG_DIR/hosts.yml"`],
      verifyCommands: [`env > ${out}/verify.env`, 'grep -q ok feature.txt'],
    });
    const ghDir = h.master.paths.agentGhConfigDir;
    const seen: string[][] = [];
    const coder = h.scripts.coder as Script;
    h.scripts.coder = (ctx) => {
      seen.push(readdirSync(ghDir));
      return coder(ctx);
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const expectNoCredentials = (env: Record<string, string | undefined>) => {
      expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined();
      expect(env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
      expect(env.GH_CONFIG_DIR).toBe(ghDir);
      expect(env.GITLAB_TOKEN).toBe(AGENT_GITLAB_TOKEN);
      expect(env.GLAB_TOKEN).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(env.ARES1_TEST_KEEP).toBe('kept');
      expect(env.PATH).toBe(process.env.PATH);
    };
    // The coder and the reviewer.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
    for (const call of h.fake.calls) expectNoCredentials(call.env);
    expectNoCredentials(readEnvFile(join(out, 'setup.env')));
    expectNoCredentials(readEnvFile(join(out, 'verify.env')));
    expect(seen).toEqual([[]]);
    // The Master keeps its own credentials.
    expect(process.env.GH_TOKEN).toBe('gho_master');
    expect(process.env.GITLAB_TOKEN).toBe('glpat-master');
  });

  it("gives agents and the setup and verify commands no Gitea token, the one gitea.token_env names included, whatever the repo's variables say", async () => {
    vi.stubEnv('GITEA_TOKEN', 'gitea-master');
    vi.stubEnv('FORGEJO_TOKEN', 'forgejo-master');
    vi.stubEnv('CODEBERG_PAT', 'codeberg-master');
    const out = tmpDir('ares1-env-');
    h = await harness({
      config: 'gitea:\n  url: https://codeberg.org\n  token_env: CODEBERG_PAT\n',
      setupCommands: [`env > ${out}/setup.env`],
      verifyCommands: [`env > ${out}/verify.env`, 'grep -q ok feature.txt'],
    });
    // Saved before token_env named it, or written by hand: never the repo's commands' or agents'.
    writeRepoEnv(h.master.paths, h.repo.id, { FOO: 'bar', CODEBERG_PAT: 'codeberg-repo' });
    writeFileSync(
      repoEnvFile(h.master.paths, h.repo.id),
      JSON.stringify({ FOO: 'bar', CODEBERG_PAT: 'codeberg-repo', GITEA_TOKEN: 'gitea-repo' }),
    );
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const expectNoGiteaToken = (env: Record<string, string | undefined>) => {
      expect(env.FOO).toBe('bar');
      for (const name of ['GITEA_TOKEN', 'FORGEJO_TOKEN', 'CODEBERG_PAT']) {
        expect(env[name], name).toBeUndefined();
      }
    };
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
    for (const call of h.fake.calls) expectNoGiteaToken(call.env);
    expectNoGiteaToken(readEnvFile(join(out, 'setup.env')));
    expectNoGiteaToken(readEnvFile(join(out, 'verify.env')));
    // The Master keeps its own.
    expect(process.env.CODEBERG_PAT).toBe('codeberg-master');
    expect(process.env.GITEA_TOKEN).toBe('gitea-master');
  });

  it("gives the Run's commands and the agents working on its code a temporary directory of its own, outside the worktree", async () => {
    const out = tmpDir('ares1-tmp-seen-');
    // What each command saw as TMPDIR, and a file it left there.
    const record = (name: string) =>
      `printf %s "$TMPDIR" > ${out}/${name}.tmpdir && echo x > "$TMPDIR/${name}.left"`;
    const seen: { model: string; tmp?: string; files: string[] | null; workdir: string }[] = [];
    const recordAgent = (ctx: FakeContext) => {
      const tmp = ctx.input.env?.TMPDIR;
      seen.push({
        model: ctx.input.model,
        ...(tmp === undefined ? {} : { tmp }),
        files: tmp !== undefined && existsSync(tmp) ? readdirSync(tmp).sort() : null,
        workdir: ctx.input.workdir,
      });
    };
    h = await harness({
      agents: ASSESS_AGENTS_YAML,
      workflow: ASSESS_WORKFLOW_YAML,
      setupCommands: [record('setup')],
      verifyCommands: [record('verify'), 'grep -q ok feature.txt'],
      scripts: {
        assessor: (ctx) => {
          recordAgent(ctx);
          return assessment('go');
        },
        coder: (ctx) => {
          recordAgent(ctx);
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done();
        },
        reviewer: (ctx) => {
          recordAgent(ctx);
          return review();
        },
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const runTmp = join(h.master.paths.tmpDir, run.id);
    expect(runTmp).toBe(join(h.master.paths.home, 'tmp', run.id));

    for (const name of ['setup', 'verify']) {
      expect(readFileSync(join(out, `${name}.tmpdir`), 'utf8'), name).toBe(runTmp);
    }
    expect(seen.map((s) => s.model)).toEqual(['assessor', 'coder', 'reviewer']);
    for (const s of seen.filter((s) => s.model !== 'assessor')) {
      expect(s.tmp, s.model).toBe(runTmp);
      expect(runTmp.startsWith(s.workdir), s.model).toBe(false);
    }
    // There while the Run goes on, with what its commands left: the same directory throughout.
    expect(seen.slice(1).map((s) => [s.model, s.files])).toEqual([
      ['coder', ['setup.left']],
      ['reviewer', ['setup.left', 'verify.left']],
    ]);
    // The assessment only reads the code: the Master's own TMPDIR, not the Run's.
    const assessor = seen[0];
    expect(assessor?.tmp).not.toBe(runTmp);
    expect(assessor?.tmp).toBe(process.env.TMPDIR);
    // Nothing of it went into the work.
    expect(git(h.repoDir, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual([
      'README.md',
      'feature.txt',
    ]);
    // Merged, its worktree went, and the temporary directory with it.
    const worktree = seen[1]?.workdir;
    expect(worktree).toBeTruthy();
    expect(existsSync(worktree as string)).toBe(false);
    expect(existsSync(runTmp)).toBe(false);
  });
});

describe("engine: removing the Runs' temporary directories", () => {
  /** The coder hangs until released, so that its Run stays executing. */
  const hanging = () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const coder = async (ctx: FakeContext) => {
      await released;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    return { coder, release };
  };

  it("removes a stopped Run's with its worktree, also when the worktree is gone already", async () => {
    const { coder } = hanging();
    h = await harness({ scripts: { coder, reviewer: () => review() } });
    const { engine, store } = h.master;
    const run = h.run();
    await waitFor(() => h?.fake.calls.length === 1, 'the coder');
    const runTmp = join(h.master.paths.tmpDir, run.id);
    // Made for the coder, which leaves something there.
    expect(existsSync(runTmp)).toBe(true);
    writeFile(join(runTmp, 'left.txt'), 'x\n');
    await engine.cancel(run.id);
    await h.waitStatus(run.id, 'cancelled');
    // Kept with the worktree, for a human to look at.
    const cancelled = store.getRun(run.id);
    expect(existsSync(cancelled.worktreePath as string)).toBe(true);
    expect(existsSync(runTmp)).toBe(true);

    await engine.cleanupWorkspace(run.id);
    expect(existsSync(cancelled.worktreePath as string)).toBe(false);
    expect(existsSync(runTmp)).toBe(false);

    // Neither worktree nor branch is left to remove: the directory goes all the same.
    writeFile(join(runTmp, 'left.txt'), 'x\n');
    await engine.cleanupWorkspace(run.id);
    expect(existsSync(runTmp)).toBe(false);
  });

  it("removes the leftover ones of Runs not executing at start, never a trial's", async () => {
    const home = tmpDir('ares1-home-');
    const left = join(home, 'tmp', 'run-0123456789');
    writeFile(join(left, 'deep', 'left.txt'), 'x\n');
    h = await harness({ home });
    await waitFor(() => !existsSync(left), 'the sweep at start');
    // A trial's is the trials' to remove (their own sweep at start takes those left behind),
    // never the engine's.
    const trial = join(home, 'tmp', 'trial-demo-beef');
    writeFile(join(trial, 'left.txt'), 'x\n');
    await h.master.engine.sweepLeftoverRunTmpDirs();
    expect(readdirSync(trial)).toEqual(['left.txt']);
    // Again, nothing more to remove: fine.
    await h.master.engine.sweepLeftoverRunTmpDirs();
    expect(readdirSync(join(home, 'tmp'))).toEqual(['trial-demo-beef']);
  });

  it("keeps an executing Run's, and removes the others", async () => {
    const { coder, release } = hanging();
    h = await harness({ scripts: { coder, reviewer: () => review() } });
    const { engine, paths } = h.master;
    const run = h.run();
    await waitFor(() => h?.fake.calls.length === 1, 'the coder');
    const runTmp = join(paths.tmpDir, run.id);
    writeFile(join(runTmp, 'in-use.txt'), 'x\n');
    const left = join(paths.tmpDir, 'run-0123456789');
    writeFile(join(left, 'left.txt'), 'x\n');

    // Two calls at once share one sweep.
    await Promise.all([engine.sweepLeftoverRunTmpDirs(), engine.sweepLeftoverRunTmpDirs()]);
    expect(existsSync(left)).toBe(false);
    expect(readdirSync(runTmp)).toEqual(['in-use.txt']);

    // The Run goes on with it, and it goes with the merged worktree.
    release();
    await h.waitStatus(run.id, 'waiting_approval');
    engine.approve(run.id, '可以合并');
    await h.waitStatus(run.id, 'completed');
    expect(existsSync(runTmp)).toBe(false);
  });
});

/** TEST_WORKFLOW_YAML with an E2E command stage (`e2e`, lines of YAML) between review and merge. */
const withCommandStage = (e2e: string) =>
  TEST_WORKFLOW_YAML.replace(
    '  - id: merge\n',
    `  - id: e2e\n    name: E2E\n    kind: command\n${e2e}  - id: merge\n`,
  );

/**
 * Coding → docs (another agent stage) → E2E commands going back to coding → merge without
 * approval, with one rollback allowed.
 */
const commandOnFail = (e2eCommand: string, defaults = '') => `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 2
    on_agent_error: switch_agent
${defaults}  max_loops: 1
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: docs
    name: 文档
    kind: agent
    agent: coder2
  - id: e2e
    name: E2E
    kind: command
    on_fail: implement
    verify:
      commands: [${JSON.stringify(e2eCommand)}]
  - id: merge
    name: 合并
    kind: merge
`;

describe('engine: command stages', () => {
  const store = () => (h as Harness).master.store;
  const stagesOf = (runId: string) =>
    store()
      .listStageRuns(runId)
      .map((sr) => [sr.stageId, sr.status]);
  const stageRun = (runId: string, stageId: string, round = 1) =>
    store()
      .listStageRuns(runId)
      .find((sr) => sr.stageId === stageId && sr.round === round);
  const checksOf = (runId: string, stageId: string, round = 1) => {
    const id = stageRun(runId, stageId, round)?.id;
    return store()
      .listChecks(runId)
      .filter((c) => c.stageRunId === id);
  };
  const eventTypes = (runId: string) =>
    store()
      .listEvents(runId)
      .map((e) => e.type);

  it('runs its commands without an agent and without GitHub credentials, then goes on', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    const out = tmpDir('ares1-command-');
    h = await harness({
      workflow: withCommandStage(
        `    verify:\n      commands: [${JSON.stringify(`env > ${out}/e2e.env`)}, "grep -q ok feature.txt && echo e2e-ok && echo report > e2e-report.txt"]\n`,
      ),
    });
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    // Only the coder and the reviewer ran; the command stage has no task.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
    const e2e = stageRun(run.id, 'e2e');
    expect(store().listTasks(e2e?.id as string)).toEqual([]);
    const checks = checksOf(run.id, 'e2e');
    expect(checks.map((c) => [c.kind, c.name, c.passed, c.attemptId])).toEqual([
      ['command', `env > ${out}/e2e.env`, true, null],
      [
        'command',
        'grep -q ok feature.txt && echo e2e-ok && echo report > e2e-report.txt',
        true,
        null,
      ],
    ]);
    expect(checks[1]?.detail).toContain('e2e-ok');
    const log = join(h.master.paths.logsDir, run.id, `command-${e2e?.id}.log`);
    expect(readFileSync(log, 'utf8')).toContain('e2e-ok');
    // No GitHub credentials, like the verify commands.
    const env = readEnvFile(join(out, 'e2e.env'));
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(env.GH_CONFIG_DIR).toBe(h.master.paths.agentGhConfigDir);
    // Nothing is committed, and what the commands left behind is not part of the work.
    const worktree = waiting.worktreePath as string;
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(waiting.headCommit);
    expect(existsSync(join(worktree, 'e2e-report.txt'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(eventTypes(run.id)).toContain('command.discarded_changes');

    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(h.repoDir, 'ls-tree', '--name-only', 'main')).not.toContain('e2e-report.txt');
  });

  it('drops commits the commands made; whether the stage passes is up to their exit codes', async () => {
    // Fails until the coder writes "fixed", committing a report either way.
    const command =
      'grep -q fixed feature.txt; s=$?; echo report > cmd.txt && git add -A && git -c user.name=cmd -c user.email=cmd@example.com commit -q -m cmd && exit $s';
    h = await harness({
      workflow: withCommandStage(`    verify:\n      commands: [${JSON.stringify(command)}]\n`),
    });
    let round = 0;
    const sawReport: boolean[] = [];
    h.scripts.coder = (ctx) => {
      round++;
      sawReport.push(existsSync(join(ctx.input.workdir, 'cmd.txt')));
      writeFile(join(ctx.input.workdir, 'feature.txt'), round === 1 ? 'ok\n' : 'ok fixed\n');
      return done();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    // The coder went on from its own commit, without the commands' one.
    expect(sawReport).toEqual([false, false]);
    const worktree = waiting.worktreePath as string;
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(waiting.headCommit);
    expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(waiting.branch);
    expect(existsSync(join(worktree, 'cmd.txt'))).toBe(false);

    const discarded = store()
      .listEvents(run.id)
      .filter((e) => e.type === 'command.discarded_changes')
      .map((e) => e.data);
    expect(discarded).toHaveLength(2);
    // The second time, on the coder's second commit, which is the one merged.
    expect(discarded[1]?.fromHead).toBe(waiting.headCommit);
    for (const data of discarded) {
      const commits = data.discardedCommits as string[];
      expect(commits).toHaveLength(1);
      expect(data).toEqual({
        stageId: 'e2e',
        fromHead: expect.any(String),
        toHead: commits[0],
        discardedCommits: commits,
        uncommitted: false,
      });
      expect(git(h.repoDir, 'log', '-1', '--format=%s', commits[0] as string)).toBe('cmd');
      expect(git(h.repoDir, 'rev-parse', `${commits[0]}^`)).toBe(data.fromHead);
    }

    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok fixed');
    expect(git(h.repoDir, 'ls-tree', '--name-only', 'main')).not.toContain('cmd.txt');
    const merged = git(h.repoDir, 'log', '--format=%H', 'main').split('\n');
    for (const data of discarded) {
      expect(merged).not.toContain((data.discardedCommits as string[])[0]);
    }
  });

  it("runs the repo's verify commands when it names none, and passes when there are none", async () => {
    h = await harness({
      workflow: withCommandStage(''),
      verifyCommands: ['grep -q ok feature.txt'],
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(checksOf(run.id, 'e2e').map((c) => [c.name, c.passed])).toEqual([
      ['grep -q ok feature.txt', true],
    ]);
    expect(eventTypes(run.id)).not.toContain('stage.no_commands');

    store().updateRepo(h.repo.id, { verifyCommands: [] });
    const bare = h.run('下一个');
    await h.waitStatus(bare.id, 'waiting_approval');
    expect(stageRun(bare.id, 'e2e')?.status).toBe('passed');
    expect(checksOf(bare.id, 'e2e')).toEqual([]);
    expect(eventTypes(bare.id)).toContain('stage.no_commands');
  });

  it('goes back to the nearest agent stage with the failed command and its output', async () => {
    h = await harness({
      workflow: withCommandStage(
        '    verify:\n      commands: ["echo E2E 挂了：找不到按钮 && grep -q fixed feature.txt"]\n',
      ),
    });
    let round = 0;
    h.scripts.coder = (ctx) => {
      round++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), round === 1 ? 'ok\n' : 'ok fixed\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    const failed = stageRun(run.id, 'e2e', 1);
    expect(failed?.failReason).toBe('check');
    expect(failed?.failFeedback).toBe(
      '检查命令 `echo E2E 挂了：找不到按钮 && grep -q fixed feature.txt` 未通过（退出码 1）。输出末尾：\n```\nE2E 挂了：找不到按钮\n\n```',
    );
    expect(checksOf(run.id, 'e2e', 1).map((c) => c.passed)).toEqual([false]);
    const rollback = store()
      .listEvents(run.id)
      .find((e) => e.type === 'stage.rollback');
    expect(rollback?.data).toEqual({ from: 'e2e', to: 'implement' });
    // No agent ran for the command stage; the coder got the failure as feedback.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer', 'coder', 'reviewer']);
    const prompt = h.fake.calls[2]?.prompt ?? '';
    expect(prompt).toContain('「E2E」没有通过');
    expect(prompt).toContain(
      '检查命令 `echo E2E 挂了：找不到按钮 && grep -q fixed feature.txt` 未通过',
    );
    expect(prompt).toContain('E2E 挂了：找不到按钮');
  });

  it('goes back to on_fail, and ends the Run once past max_loops (on_exhausted: fail)', async () => {
    h = await harness({ workflow: commandOnFail('echo 页面打不开 && false') });
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    // on_fail skips the nearer agent stage (docs): back to implement.
    const rollbacks = store()
      .listEvents(run.id)
      .filter((e) => e.type === 'stage.rollback')
      .map((e) => e.data);
    expect(rollbacks).toEqual([{ from: 'e2e', to: 'implement' }]);
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
    ]);
    const coder = h.fake.calls.filter((c) => c.model === 'coder');
    expect(coder).toHaveLength(2);
    expect(coder[1]?.prompt).toContain('「E2E」没有通过');
    expect(coder[1]?.prompt).toContain('页面打不开');
    expect(failed.blocked).toBeNull();
    expect(failed.error).toContain(
      '阶段「编码」已执行 2 轮，超过回退上限 1，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次「E2E」没有通过：\n检查命令 `echo 页面打不开 && false` 未通过（退出码 1）',
    );
    expect(failed.error).toContain('页面打不开');
    expect(eventTypes(run.id)).not.toContain('run.blocked');
  });

  it('with on_exhausted: human, waits at max_loops; a retry grants one more round', async () => {
    const marker = join(tmpDir('ares1-e2e-'), 'fixed');
    h = await harness({
      workflow: commandOnFail(`test -f ${marker}`, '    on_exhausted: human\n'),
    });
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('max_loops');
    expect(blocked.blocked?.message).toContain('阶段 implement 已执行 2 轮，超过回退上限 1');
    expect(blocked.blocked?.message).toContain(`检查命令 \`test -f ${marker}\` 未通过`);

    writeFile(marker, '1\n');
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(store().countStageRounds(run.id, 'implement')).toBe(3);
    expect(stageRun(run.id, 'e2e', 3)?.status).toBe('passed');
  });

  it('with a gate, waits for an approval once the commands pass; a rejection goes back', async () => {
    h = await harness({
      workflow: withCommandStage(
        '    gate: true\n    verify:\n      commands: ["grep -q ok feature.txt"]\n',
      ),
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const current = () => store().getStageRun(store().getRun(run.id).currentStageRunId as string);
    expect(current().stageId).toBe('e2e');
    expect(current().status).toBe('waiting_approval');
    // The commands ran before the approval.
    expect(checksOf(run.id, 'e2e').map((c) => c.passed)).toEqual([true]);
    expect(store().latestApproval(current().id)?.status).toBe('pending');

    // A rejection goes back to the nearest agent stage with the comment.
    h.master.engine.reject(run.id, 'E2E 截图里按钮颜色不对');
    await waitFor(
      () =>
        current().stageId === 'e2e' &&
        current().round === 2 &&
        current().status === 'waiting_approval',
      'second e2e approval',
    );
    expect(store().countStageRounds(run.id, 'implement')).toBe(2);
    const coder = h.fake.calls.filter((c) => c.model === 'coder');
    expect(coder[1]?.prompt).toContain('E2E 截图里按钮颜色不对');

    h.master.engine.approve(run.id);
    await waitFor(
      () => current().stageId === 'merge' && current().status === 'waiting_approval',
      'merge approval',
    );
    expect(stageRun(run.id, 'e2e', 2)?.status).toBe('passed');
  });

  it('runs its commands again after a restart', async () => {
    const marker = join(tmpDir('ares1-e2e-'), 'may-finish');
    const first = await harness({
      workflow: withCommandStage(
        `    verify:\n      commands: [${JSON.stringify(`test -f ${marker} || sleep 30; echo half > partial.txt; grep -q ok feature.txt`)}]\n`,
      ),
    });
    const run = first.run();
    const e2eExecuting = () => {
      const s = first.master.store;
      const id = s.getRun(run.id).currentStageRunId;
      const sr = id ? s.getStageRun(id) : undefined;
      return sr?.stageId === 'e2e' && sr.status === 'executing';
    };
    await waitFor(e2eExecuting, 'the command stage to start');
    // Stopped in the middle of the commands (a crash goes through the same recovery).
    await first.close();

    writeFile(marker, '1\n');
    h = await harness({ home: first.home, repoDir: first.repoDir });
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    expect(checksOf(run.id, 'e2e').map((c) => c.passed)).toEqual([true]);
    expect(existsSync(join(waiting.worktreePath as string, 'partial.txt'))).toBe(false);
    expect(h.fake.calls).toEqual([]);
  });
});

/**
 * The repo's service for `serve: true` stages, as a start command runs it in the Run's worktree:
 * an HTTP server on 127.0.0.1:$PORT answering every request with `hello from <port><path>`. It
 * starts a `sleep` in its process group, which must go with it, and appends what it is and got
 * to `services.txt` in the directory given (its pid is the group's id when the start command
 * `exec`s it). The worktree's `mode.txt`, as the coder wrote it, can make it fail: `exit` exits
 * with 1 at once, `never` stays up without ever listening. Listening, it exits by itself with 4,
 * as a crash would, once `exit-now` appears in the directory given.
 */
const SERVICE_SCRIPT = `import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const out = process.argv[2];
const mode = existsSync('mode.txt') ? readFileSync('mode.txt', 'utf8').trim() : 'ok';
const port = Number(process.env.PORT);
const child = mode === 'exit' ? null : spawn('sleep', ['60'], { stdio: 'ignore' });
appendFileSync(join(out, 'services.txt'), JSON.stringify({
  pgid: process.pid,
  child: child?.pid ?? null,
  port,
  mode,
  url: process.env.ARES1_SERVICE_URL ?? null,
  githubToken: process.env.GITHUB_TOKEN ?? null,
  ghToken: process.env.GH_TOKEN ?? null,
}) + '\\n');
if (mode === 'exit') {
  console.error('boom: the service cannot start');
  process.exit(1);
}
if (mode === 'never') {
  console.log('still starting');
  setInterval(() => {}, 1000);
} else {
  createServer((req, res) => {
    console.log('request ' + req.url);
    res.end('hello from ' + port + req.url);
  }).listen(port, '127.0.0.1', () => console.log('listening on ' + port));
  setInterval(() => {
    if (!existsSync(join(out, 'exit-now'))) return;
    console.error('crash: the service exits by itself');
    process.exit(4);
  }, 20);
}
`;

/**
 * A command stage's command: asks $ARES1_SERVICE_URL/hello and appends $PORT and the answer to
 * `answers.txt` in the directory given, then waits until that file has the number of answers
 * given (one by default, so that Runs side by side all reach their services at the same time)
 * and exits with 0; with 1 when the service does not answer.
 */
const CLIENT_SCRIPT = `import { appendFileSync, readFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
const [out, wanted = '1'] = process.argv.slice(2);
const answers = join(out, 'answers.txt');
const count = () => readFileSync(answers, 'utf8').trim().split('\\n').length;
get(process.env.ARES1_SERVICE_URL + '/hello', { agent: false }, (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => { body += chunk; });
  res.on('end', () => {
    appendFileSync(answers, JSON.stringify({ port: process.env.PORT, status: res.statusCode, body }) + '\\n');
    const deadline = Date.now() + 15000;
    const wait = () => {
      if (count() >= Number(wanted)) process.exit(0);
      if (Date.now() > deadline) process.exit(2);
      setTimeout(wait, 20);
    };
    wait();
  });
}).on('error', (err) => {
  console.error('no answer from the service: ' + err.message);
  process.exit(1);
});
`;

/** Whether no process of the group `pgid` is left: kill(-pgid, 0) fails with ESRCH. */
const groupGone = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

/** The processes running now: a process by its pid, with when it started, as a record has it. */
const processesNow = async (): Promise<(pid: number) => RecordedProcess> => {
  const listed = await listProcesses();
  return (pid) => {
    const found = listed.find((p) => p.pid === pid);
    if (!found) throw new Error(`no process ${pid}`);
    return { pid, start: found.start };
  };
};

/** What SERVICE_SCRIPT records of itself as it starts. */
interface ServiceSeen {
  pgid: number;
  child: number | null;
  port: number;
  mode: string;
  url: string | null;
  githubToken: string | null;
  ghToken: string | null;
}
/** What CLIENT_SCRIPT records of the service's answer. */
interface AnswerSeen {
  port: string;
  status: number;
  body: string;
}
const jsonLines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    : [];

/** The service and client scripts in a directory of their own, where they record what they see. */
const serviceScripts = () => {
  const node = JSON.stringify(process.execPath);
  const dir = tmpDir('ares1-serve-e2e-');
  writeFile(join(dir, 'server.mjs'), SERVICE_SCRIPT);
  writeFile(join(dir, 'client.mjs'), CLIENT_SCRIPT);
  return {
    dir,
    startCommand: `exec ${node} ${JSON.stringify(join(dir, 'server.mjs'))} ${JSON.stringify(dir)}`,
    client: (wanted = 1) =>
      `${node} ${JSON.stringify(join(dir, 'client.mjs'))} ${JSON.stringify(dir)} ${wanted}`,
    services: () => jsonLines<ServiceSeen>(join(dir, 'services.txt')),
    answers: () => jsonLines<AnswerSeen>(join(dir, 'answers.txt')),
  };
};

/** Registers `command` as the start command of the harness's repo. */
const setServe = (
  command: string,
  opts: { readyPath?: string; readyTimeoutSeconds?: number } = {},
) =>
  (h as Harness).master.store.updateRepo((h as Harness).repo.id, {
    serve: {
      command,
      readyPath: opts.readyPath ?? '/',
      readyTimeoutSeconds: opts.readyTimeoutSeconds ?? 30,
    },
  });

/** The log of the service a stage round started. */
const serveLog = (runId: string, stageRunId: string) =>
  join((h as Harness).master.paths.logsDir, runId, `serve-${stageRunId}.log`);

describe('engine: command stages with a service (serve: true)', () => {
  const store = () => (h as Harness).master.store;
  const stagesOf = (runId: string) =>
    store()
      .listStageRuns(runId)
      .map((sr) => [sr.stageId, sr.status]);
  const stageRun = (runId: string, stageId: string, round = 1) =>
    store()
      .listStageRuns(runId)
      .find((sr) => sr.stageId === stageId && sr.round === round);
  const checksOf = (runId: string, stageId: string, round = 1) => {
    const id = stageRun(runId, stageId, round)?.id;
    return store()
      .listChecks(runId)
      .filter((c) => c.stageRunId === id);
  };
  const eventTypes = (runId: string) =>
    store()
      .listEvents(runId)
      .map((e) => e.type);
  const scripts = serviceScripts;

  /** TEST_WORKFLOW_YAML with an E2E command stage running `command` against the service. */
  const serveStage = (command: string) =>
    withCommandStage(
      `    serve: true\n    verify:\n      commands: [${JSON.stringify(command)}]\n`,
    );
  /** `commandOnFail` with the service: back to coding on failure, one rollback allowed. */
  const serveOnFail = (command: string) =>
    commandOnFail(command).replace('    kind: command\n', '    kind: command\n    serve: true\n');

  /** A coder writing feature.txt and the service's `mode.txt`, by round from 1. */
  const coderWithMode = (mode: (round: number) => string, onRound?: (round: number) => void) => {
    let round = 0;
    return ((ctx) => {
      round++;
      onRound?.(round);
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(join(ctx.input.workdir, 'mode.txt'), `${mode(round)}\n`);
      return done();
    }) as Script;
  };

  it('runs its commands once the service is ready, with its port, and stops the whole service after', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    const s = scripts();
    h = await harness({ workflow: serveStage(s.client()) });
    setServe(s.startCommand, { readyPath: '/health' });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'waiting_approval'],
    ]);

    const services = s.services();
    expect(services).toHaveLength(1);
    const service = services[0] as ServiceSeen;
    // Its own address, and no GitHub credentials, like the commands run on the agents' work.
    expect(service).toMatchObject({
      mode: 'ok',
      url: `http://127.0.0.1:${service.port}`,
      githubToken: null,
      ghToken: AGENT_GH_TOKEN,
    });
    // The command reached it through $ARES1_SERVICE_URL, and got the same $PORT.
    expect(s.answers()).toEqual([
      { port: String(service.port), status: 200, body: `hello from ${service.port}/hello` },
    ]);
    expect(checksOf(run.id, 'e2e').map((c) => [c.name, c.passed])).toEqual([[s.client(), true]]);
    const e2e = stageRun(run.id, 'e2e') as StageRun;
    const log = readFileSync(serveLog(run.id, e2e.id), 'utf8');
    expect(log).toContain(`$ ${s.startCommand}`);
    expect(log).toContain(`listening on ${service.port}`);
    // Polled at the ready path before the command's request.
    expect(log.indexOf('request /health')).toBeGreaterThan(-1);
    expect(log.indexOf('request /health')).toBeLessThan(log.indexOf('request /hello'));
    // Stopped before the stage passed, the process it started as well.
    expect(groupGone(service.pgid)).toBe(true);
    expect(eventTypes(run.id)).not.toContain('stage.no_service');
    // Its address recorded with the round once it answered, for the dashboard.
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type.startsWith('stage.service_'))
        .map((e) => [e.type, e.data]),
    ).toEqual([['stage.service_ready', { stageId: 'e2e', stageRunId: e2e.id, url: service.url }]]);
  });

  it('goes back to on_fail with the end of its output when the service exits, counted toward max_loops', async () => {
    const s = scripts();
    h = await harness({ workflow: serveOnFail(s.client()) });
    setServe(s.startCommand);
    h.scripts.coder = coderWithMode(() => 'exit');
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
    ]);
    const first = stageRun(run.id, 'e2e', 1) as StageRun;
    expect(first.failReason).toBe('check');
    const feedback = first.failFeedback as string;
    expect(feedback).toContain(
      `服务没有就绪：启动命令 \`${s.startCommand}\`（进程提前退出，退出码 1）。输出末尾：`,
    );
    expect(feedback).toContain('boom: the service cannot start');
    expect(checksOf(run.id, 'e2e', 1).map((c) => [c.name, c.passed, c.detail])).toEqual([
      [`启动服务：${s.startCommand}`, false, feedback],
    ]);
    expect(readFileSync(serveLog(run.id, first.id), 'utf8')).toContain(
      'boom: the service cannot start',
    );
    // The commands never ran without their service.
    expect(s.answers()).toEqual([]);
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type === 'stage.rollback')
        .map((e) => e.data),
    ).toEqual([{ from: 'e2e', to: 'implement' }]);
    const coder = h.fake.calls.filter((c) => c.model === 'coder');
    expect(coder).toHaveLength(2);
    expect(coder[1]?.prompt).toContain('「E2E」没有通过');
    expect(coder[1]?.prompt).toContain('服务没有就绪');
    expect(coder[1]?.prompt).toContain('boom: the service cannot start');
    expect(failed.error).toContain('超过回退上限 1');
    expect(failed.error).toContain('服务没有就绪');
    const services = s.services();
    expect(services.map((sv) => sv.mode)).toEqual(['exit', 'exit']);
    for (const service of services) expect(groupGone(service.pgid)).toBe(true);
    // Each round's start that did not answer, recorded with the round; none was ready.
    const second = stageRun(run.id, 'e2e', 2) as StageRun;
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type.startsWith('stage.service_'))
        .map((e) => [e.type, e.data]),
    ).toEqual(
      [first, second].map((sr) => [
        'stage.service_not_ready',
        { stageId: 'e2e', stageRunId: sr.id, reason: 'exited', exitCode: 1 },
      ]),
    );
  });

  it('fails the stage when the service is not ready in time, and passes once the coder fixes it', async () => {
    const s = scripts();
    h = await harness({ workflow: serveOnFail(s.client()) });
    setServe(s.startCommand, { readyTimeoutSeconds: 1 });
    // The fixed service gets more time: a loaded machine may take over a second to start node.
    h.scripts.coder = coderWithMode(
      (round) => (round === 1 ? 'never' : 'ok'),
      (round) => {
        if (round === 2) setServe(s.startCommand);
      },
    );
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'passed'],
    ]);
    const feedback = stageRun(run.id, 'e2e', 1)?.failFeedback as string;
    expect(feedback).toContain('服务没有就绪');
    expect(feedback).toContain('1 秒内没有就绪');
    expect(feedback).toContain('still starting');
    expect(h.fake.calls.filter((c) => c.model === 'coder')[1]?.prompt).toContain('服务没有就绪');
    const services = s.services();
    expect(services.map((sv) => sv.mode)).toEqual(['never', 'ok']);
    expect(s.answers().map((a) => a.port)).toEqual([String(services[1]?.port)]);
    // The service that never got ready went, its `sleep` too, and so did the fixed one.
    for (const service of services) expect(groupGone(service.pgid)).toBe(true);
  });

  it('goes back to on_fail when the Master cannot start the service, rather than ending the Run', async () => {
    const s = scripts();
    const t = await harness({ workflow: serveOnFail(s.client()) });
    h = t;
    setServe(s.startCommand);
    // The first round's log is a directory, which no line can be written to; the second's is not.
    let blocked = false;
    t.master.store.bus.on('event', (e) => {
      if (e.type !== 'stage.started' || e.data.stageId !== 'e2e' || blocked) return;
      blocked = true;
      mkdirSync(serveLog(e.runId as string, e.data.stageRunId as string), { recursive: true });
    });
    const run = t.run();
    await t.waitStatus(run.id, 'completed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'failed'],
      ['implement', 'passed'],
      ['docs', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'passed'],
    ]);
    const first = stageRun(run.id, 'e2e', 1) as StageRun;
    expect(first.failReason).toBe('check');
    expect(first.failFeedback).toContain(
      `服务没有就绪：启动命令 \`${s.startCommand}\`（Master 没能启动它：EISDIR`,
    );
    expect(checksOf(run.id, 'e2e', 1).map((c) => [c.name, c.passed])).toEqual([
      [`启动服务：${s.startCommand}`, false],
    ]);
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type === 'stage.service_not_ready')
        .map((e) => e.data),
    ).toEqual([{ stageId: 'e2e', stageRunId: first.id, reason: 'error', exitCode: null }]);
    expect(t.fake.calls.filter((c) => c.model === 'coder')[1]?.prompt).toContain(
      'Master 没能启动它',
    );
    // Only the second round's service started, and its command reached it.
    expect(s.services()).toHaveLength(1);
    expect(s.answers()).toHaveLength(1);
  });

  it.each(['pause', 'cancel', 'stop'] as const)(
    'leaves no process of the service after a %s while its commands run',
    async (how) => {
      const s = scripts();
      const t = await harness({ workflow: serveStage(`${s.client()} && sleep 30`) });
      h = t;
      setServe(s.startCommand);
      const run = t.run();
      await waitFor(() => s.answers().length === 1, 'the command to reach the service');
      const service = s.services()[0] as ServiceSeen;
      expect(groupGone(service.pgid)).toBe(false);
      if (how === 'pause') {
        expect((await t.master.engine.pause(run.id)).status).toBe('paused');
      } else if (how === 'cancel') {
        expect((await t.master.engine.cancel(run.id)).status).toBe('cancelled');
      } else {
        await t.close();
        h = undefined;
      }
      // Once it returns: nothing is left to wait for.
      expect(groupGone(service.pgid)).toBe(true);
    },
  );

  it('records its process group while it runs, which a sweep leaves to the Run executing', async () => {
    const s = scripts();
    const gate = tmpDir('ares1-gate-');
    const t = await harness({
      workflow: serveStage(`${s.client()} && while [ ! -f ${gate}/go ]; do sleep 0.02; done`),
    });
    h = t;
    setServe(s.startCommand);
    const run = t.run();
    await waitFor(() => s.answers().length === 1, 'the command to reach the service');
    const service = s.services()[0] as ServiceSeen;
    const e2e = stageRun(run.id, 'e2e') as StageRun;
    const path = serviceGroupRecordPath(t.master.paths.logsDir, run.id, e2e.id);
    const boot = await bootId();
    // The server, the group's leader once the shell exec'd it, and the sleep it started.
    const started = await processesNow();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      runId: run.id,
      stageRunId: e2e.id,
      pgid: service.pgid,
      command: s.startCommand,
      ...(boot ? { boot } : {}),
      processes: expect.arrayContaining([started(service.pgid), started(service.child as number)]),
    });

    expect(await t.master.engine.sweepLeftoverServiceGroups()).toEqual([]);
    expect(groupGone(service.pgid)).toBe(false);
    expect(existsSync(path)).toBe(true);

    writeFile(join(gate, 'go'), '');
    await t.waitStatus(run.id, 'waiting_approval');
    expect(groupGone(service.pgid)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(eventTypes(run.id)).not.toContain('service.leftover_killed');
  });

  it('ends the services a Master left running as the next one starts, recording each', async () => {
    const first = await harness();
    h = first;
    const run = first.run();
    await first.waitStatus(run.id, 'waiting_approval');
    const { home, repoDir } = first;
    const logsDir = first.master.paths.logsDir;
    const left: ServiceGroupRecord[] = [];
    try {
      // As a Master that crashed leaves them, the service of a Run still there and of one gone.
      for (const [runId, stageRunId] of [
        [run.id, 'stage-left000001'],
        ['run-gone000001', 'stage-left000002'],
      ] as const) {
        const child = spawn('/bin/sh', ['-c', 'exec sleep 60'], {
          detached: true,
          stdio: 'ignore',
        });
        const pgid = child.pid as number;
        const boot = await bootId();
        const record: ServiceGroupRecord = {
          runId,
          stageRunId,
          pgid,
          command: 'npm start',
          ...(boot ? { boot } : {}),
          processes: [(await processesNow())(pgid)],
        };
        writeFile(serviceGroupRecordPath(logsDir, runId, stageRunId), JSON.stringify(record));
        left.push(record);
      }
      await first.close();
      h = await harness({ home, repoDir });

      // Ended by the time the Master has started, before any Run executes again.
      for (const record of left) {
        expect(groupGone(record.pgid)).toBe(true);
        expect(existsSync(serviceGroupRecordPath(logsDir, record.runId, record.stageRunId))).toBe(
          false,
        );
      }
      const [ofRun, ofGone] = left.map(({ runId, stageRunId, pgid, command }) => ({
        runId,
        stageRunId,
        pgid,
        command,
      }));
      expect(
        store()
          .listEvents(run.id)
          .filter((e) => e.type === 'service.leftover_killed')
          .map((e) => e.data),
      ).toEqual([ofRun]);
      // Its Run no longer there: among the Master's events, naming it.
      expect(
        store()
          .listGlobalEventsOfType('service.leftover_killed')
          .map((e) => e.data),
      ).toEqual([ofGone]);
    } finally {
      for (const { pgid } of left) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // Gone already.
        }
      }
    }
  });

  it('gives Runs executing side by side services on ports of their own', async () => {
    const s = scripts();
    // Each command waits until both have reached their services: both are up at the same time.
    h = await harness({
      config: 'concurrency: { per_repo: 2 }\n',
      workflow: serveStage(s.client(2)),
    });
    setServe(s.startCommand);
    const a = h.run('第一个');
    const b = h.run('第二个');
    await h.waitStatus(a.id, 'waiting_approval', 30_000);
    await h.waitStatus(b.id, 'waiting_approval', 30_000);
    const services = s.services();
    expect(services).toHaveLength(2);
    const ports = services.map((sv) => sv.port);
    expect(ports[0]).not.toBe(ports[1]);
    // Each command reached its own Run's service.
    const answers = s.answers();
    expect(answers.map((x) => Number(x.port)).sort()).toEqual([...ports].sort());
    for (const answer of answers) {
      expect(answer).toEqual({
        port: answer.port,
        status: 200,
        body: `hello from ${answer.port}/hello`,
      });
    }
    for (const service of services) expect(groupGone(service.pgid)).toBe(true);
  });

  it('records stage.no_service and runs the commands without one when the repo has no start command', async () => {
    const out = tmpDir('ares1-serve-e2e-');
    h = await harness({
      workflow: serveStage(
        `echo "url=[$ARES1_SERVICE_URL]" > ${JSON.stringify(join(out, 'env.txt'))}`,
      ),
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const e2e = stageRun(run.id, 'e2e') as StageRun;
    expect(e2e.status).toBe('passed');
    expect(readFileSync(join(out, 'env.txt'), 'utf8')).toBe('url=[]\n');
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type === 'stage.no_service')
        .map((e) => e.data),
    ).toEqual([{ stageId: 'e2e', stageRunId: e2e.id }]);
    expect(existsSync(serveLog(run.id, e2e.id))).toBe(false);
    expect(eventTypes(run.id).filter((type) => type.startsWith('stage.service_'))).toEqual([]);
  });

  it('starts no service for a stage with nothing to run', async () => {
    const s = scripts();
    h = await harness({ workflow: withCommandStage('    serve: true\n'), verifyCommands: [] });
    setServe(s.startCommand);
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(stageRun(run.id, 'e2e')?.status).toBe('passed');
    expect(eventTypes(run.id)).toContain('stage.no_commands');
    expect(eventTypes(run.id)).not.toContain('stage.no_service');
    expect(s.services()).toEqual([]);
  });

  it('blocks on the environment when the start command is not found, and starts it again on a retry', async () => {
    const s = scripts();
    h = await harness({ workflow: serveStage(s.client()) });
    setServe('ares1-no-such-server --port "$PORT"');
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({ kind: 'environment', missing: 'ares1-no-such-server' });
    expect(blocked.blocked?.message).toContain(
      '运行环境里找不到 `ares1-no-such-server`：服务启动命令 `ares1-no-such-server --port "$PORT"`的退出码是 127',
    );
    // No rollback: the stage runs again once the Run goes on.
    expect(stageRun(run.id, 'e2e')?.status).toBe('executing');
    expect(eventTypes(run.id)).not.toContain('stage.rollback');
    expect(s.answers()).toEqual([]);

    setServe(s.startCommand);
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(stageRun(run.id, 'e2e')?.status).toBe('passed');
    expect(s.answers()).toHaveLength(1);
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
  });

  it('says so in English', async () => {
    setLang('en');
    try {
      const s = scripts();
      h = await harness({ workflow: serveOnFail(s.client()) });
      setServe(s.startCommand);
      h.scripts.coder = coderWithMode(() => 'exit');
      const run = h.run();
      await h.waitStatus(run.id, 'failed');
      const feedback = stageRun(run.id, 'e2e', 1)?.failFeedback as string;
      expect(feedback).toContain(
        `The service did not become ready: start command \`${s.startCommand}\` (it exited early with exit code 1). End of the output:`,
      );
      const [check] = checksOf(run.id, 'e2e', 1);
      expect(check?.name).toBe(`Start the service: ${s.startCommand}`);
      for (const text of [feedback, check?.name]) expect(text).not.toMatch(/[一-鿿]/);
    } finally {
      setLang('zh');
    }
  });
});

describe("engine: the repo's environment variables", () => {
  const store = () => (h as Harness).master.store;
  const stageRun = (runId: string, stageId: string, round = 1) =>
    store()
      .listStageRuns(runId)
      .find((sr) => sr.stageId === stageId && sr.round === round);
  const setEnv = (env: Record<string, string>) =>
    writeRepoEnv((h as Harness).master.paths, (h as Harness).repo.id, env);
  /** A value long enough to be masked, which no text of the Master has by chance. */
  const SECRET = 'sk-test-a1b2c3d4e5f6';
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs the Run's setup, verify, command stage and merge commands and its service with them", async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    const s = serviceScripts();
    const check = `sh -c 'test "$FOO" = bar'`;
    h = await harness({
      setupCommands: [check],
      verifyCommands: [check, 'grep -q ok feature.txt'],
      workflow: withCommandStage(
        `    serve: true\n    verify:\n      commands: [${JSON.stringify(check)}, ${JSON.stringify(s.client())}]\n`,
      ),
    });
    // Exits at once without FOO: the stage could not pass.
    setServe(`echo "service token=$TOKEN"; test "$FOO" = bar || exit 3; ${s.startCommand}`, {
      readyPath: '/health',
    });
    setEnv({ FOO: 'bar', TOKEN: SECRET });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const e2e = stageRun(run.id, 'e2e') as StageRun;
    const commandChecks = () =>
      store()
        .listChecks(run.id)
        .filter((c) => c.kind === 'command');
    expect(commandChecks().map((c) => [c.name, c.passed])).toEqual([
      [`准备：${check}`, true],
      [check, true],
      ['grep -q ok feature.txt', true],
      [check, true],
      [s.client(), true],
    ]);
    // The service got it too, and its isolation still: no GitHub credentials.
    expect(s.services()).toMatchObject([
      { mode: 'ok', githubToken: null, ghToken: AGENT_GH_TOKEN },
    ]);
    const log = readFileSync(serveLog(run.id, e2e.id), 'utf8');
    expect(log).toContain('service token=***\n');
    expect(log).not.toContain(SECRET);

    // The merge checks main's new commit with them as well.
    writeFile(join(h.repoDir, 'other.txt'), 'from main\n');
    git(h.repoDir, 'add', '-A');
    git(h.repoDir, 'commit', '-q', '-m', 'main moved');
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    const merge = stageRun(run.id, 'merge') as StageRun;
    expect(
      commandChecks()
        .filter((c) => c.stageRunId === merge.id)
        .map((c) => [c.name, c.passed]),
    ).toEqual([
      [check, true],
      ['grep -q ok feature.txt', true],
    ]);
    expect(readFileSync(join(h.repoDir, 'other.txt'), 'utf8')).toBe('from main\n');
  });

  it('gives them to the agents that work on or check the code, never those that only read it', async () => {
    vi.stubEnv('GH_TOKEN', 'gho_master');
    // A reserved name written into the file by hand, past validation: skipped, with a warning.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen: { model: string; readOnly: boolean; env: NodeJS.ProcessEnv }[] = [];
    const record: Script = (ctx) => {
      seen.push({
        model: ctx.input.model,
        readOnly: ctx.input.readOnly === true,
        env: { ...ctx.input.env },
      });
      return done();
    };
    h = await harness({
      agents: `${ASSESS_AGENTS_YAML}  acceptor:\n    cli: fake\n    model: acceptor\n`,
      workflow: `
id: dev
name: 测试流程
defaults:
  max_loops: 1
stages:
  - id: assess
    name: 需求评估
    kind: assess
    agent: assessor
  - id: implement
    name: 编码
    kind: agent
    agent: coder
    planning: llm
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
  - id: accept
    name: 验收
    kind: acceptance
    agent: acceptor
  - id: merge
    name: 合并
    kind: merge
`,
      scripts: {
        assessor: (ctx) => {
          record(ctx);
          return assessment('go');
        },
        coder: (ctx) => {
          record(ctx);
          if (ctx.input.readOnly) {
            return {
              finalMessage: `\`\`\`json\n${JSON.stringify({
                tasks: [
                  { title: 'a', instructions: '写 feature.txt' },
                  { title: 'b', instructions: '再看一遍 feature.txt' },
                ],
              })}\n\`\`\``,
            };
          }
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          writeFile(join(ctx.input.workdir, `step-${seen.length}.txt`), 'ok\n');
          return done();
        },
        reviewer: (ctx) => {
          record(ctx);
          // Read anew each time: the acceptance after this gets the new value.
          setEnv({ FOO: 'baz', TOKEN: SECRET });
          return review();
        },
        acceptor: (ctx) => {
          record(ctx);
          return acceptance();
        },
      },
    });
    setEnv({ FOO: 'bar' });
    writeFileSync(
      repoEnvFile(h.master.paths, h.repo.id),
      JSON.stringify({ FOO: 'bar', TOKEN: SECRET, GH_TOKEN: 'gho_repo', GIT_CONFIG_COUNT: '9' }),
    );
    const run = h.run();
    await h.waitStatus(run.id, 'completed');

    expect(seen.map((c) => [c.model, c.readOnly, c.env.FOO ?? null])).toEqual([
      ['assessor', true, null],
      ['coder', true, null],
      ['coder', false, 'bar'],
      ['coder', false, 'bar'],
      ['reviewer', false, 'bar'],
      ['acceptor', false, 'baz'],
    ]);
    for (const call of seen) {
      expect(call.env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      expect(call.env.GIT_CONFIG_COUNT).not.toBe('9');
      expect(call.env.TOKEN === SECRET).toBe(call.env.FOO !== undefined);
    }
    expect(warn).toHaveBeenCalled();
    for (const [message] of warn.mock.calls) {
      expect(String(message)).not.toContain(SECRET);
      expect(String(message)).not.toContain('gho_repo');
    }
    // The Master keeps its own.
    expect(process.env.GH_TOKEN).toBe('gho_master');
  });

  it("masks them, and the secret files' values, in what is kept of the agents' work", async () => {
    const FILE_SECRET = 'file-secret-9x8y7z';
    const live: string[] = [];
    h = await harness({
      scripts: {
        coder: (ctx) => {
          const emit = ctx.input.onEvent;
          emit?.({ type: 'message', text: `读到 TOKEN=${SECRET}` });
          emit?.({ type: 'tool', name: 'Bash', summary: `echo ${FILE_SECRET}` });
          // A value cut between two pieces of stderr.
          emit?.({ type: 'stderr', text: `warning: ${SECRET.slice(0, 6)}` });
          emit?.({ type: 'stderr', text: `${SECRET.slice(6)} leaked\n` });
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done(`用了 ${SECRET} 和 ${FILE_SECRET}`);
        },
        reviewer: () => review([{ severity: 'suggestion', description: `别打印 ${SECRET}` }]),
      },
    });
    h.master.engine.live.on('agent', (e) => live.push(JSON.stringify(e)));
    // MODE's value is also the status the coder reports: a word of the protocol, which stays.
    setEnv({ TOKEN: SECRET, MODE: 'done' });
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': `KEY=${FILE_SECRET}\n` });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');

    const attempts = store().listRunAttempts(run.id);
    const coder = attempts.find((a) => a.agentId === 'coder');
    expect(coder?.structured).toEqual({ status: 'done', summary: '用了 *** 和 ***' });
    expect(coder?.finalMessage).toContain('用了 *** 和 ***');
    const artifacts = store()
      .listArtifacts(run.id)
      .map((a) => readFileSync(a.path, 'utf8'))
      .join('\n');
    const kept = [
      JSON.stringify(attempts),
      JSON.stringify(store().listEvents(run.id)),
      artifacts,
      ...attempts.flatMap((a) => [
        readFileSync(a.logPath, 'utf8'),
        readFileSync(attemptEventsPath(a.logPath), 'utf8'),
      ]),
      live.join('\n'),
      git(h.repoDir, 'log', '--format=%B', store().getRun(run.id).branch as string),
    ].join('\n');
    expect(kept).not.toContain(SECRET);
    expect(kept).not.toContain(FILE_SECRET);
    const events = readFileSync(attemptEventsPath(coder?.logPath as string), 'utf8');
    expect(events).toContain('读到 TOKEN=***');
    expect(events).toContain('echo ***');
    const stderr = events
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).event)
      .filter((e) => e.type === 'stderr')
      .map((e) => e.text)
      .join('');
    expect(stderr).toBe('warning: *** leaked\n');
    // The review's suggestion, kept for the iteration's closing step.
    expect(artifacts).toContain('别打印 ***');
  });

  it('names the variables and secret files in the prompts of the agents that get them, never a value', async () => {
    h = await harness({
      agents: `${ASSESS_AGENTS_YAML}  acceptor:\n    cli: fake\n    model: acceptor\n`,
      workflow: `
id: dev
name: 测试流程
defaults:
  max_loops: 1
stages:
  - id: assess
    name: 需求评估
    kind: assess
    agent: assessor
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
  - id: accept
    name: 验收
    kind: acceptance
    agent: acceptor
  - id: merge
    name: 合并
    kind: merge
`,
      scripts: {
        assessor: () => assessment('go'),
        coder: (ctx) => {
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done();
        },
        reviewer: () => review(),
        acceptor: () => acceptance(),
      },
    });
    // A registered file the repo commits itself is its own, no secret file of the Run's.
    writeFile(join(h.repoDir, 'committed.json'), '{}\n');
    git(h.repoDir, 'add', '-A');
    git(h.repoDir, 'commit', '-q', '-m', 'committed.json');
    setEnv({ FOO: 'secret-value' });
    saveRepoFiles(h.master.paths, h.repo.id, {
      '.env': 'BAR=file-secret-value\n',
      'committed.json': '{"key":"committed-secret-value"}\n',
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = h.run();
    await h.waitStatus(run.id, 'completed');

    const prompts = new Map(
      store()
        .listRunAttempts(run.id)
        .map((a) => [a.model, a.prompt]),
    );
    expect([...prompts.keys()]).toEqual(['assessor', 'coder', 'reviewer', 'acceptor']);
    for (const model of ['coder', 'reviewer', 'acceptor']) {
      const prompt = prompts.get(model) as string;
      expect(prompt, model).toContain('## 仓库的环境变量和私密文件');
      expect(prompt, model).toContain('- 环境变量（已经在你的环境里，按名字读取）：`FOO`\n');
      expect(prompt, model).toContain(
        '- 私密文件（已经写在工作目录里，路径相对仓库根目录）：`.env`\n',
      );
      expect(prompt, model).not.toContain('committed.json');
    }
    // The assessment only reads the code, without the variables: not told of them.
    expect(prompts.get('assessor')).not.toContain('仓库的环境变量和私密文件');
    for (const [model, prompt] of prompts) {
      for (const value of ['secret-value', 'file-secret-value', 'committed-secret-value']) {
        expect(prompt, String(model)).not.toContain(value);
      }
    }
  });

  for (const lang of ['zh', 'en'] as const) {
    it(`masks a value a failing command printed wherever its output is kept (${lang})`, async () => {
      setLang(lang);
      try {
        const out = tmpDir('ares1-masked-');
        // Each fails once, printing the value, and passes the next time.
        const once = (name: string, then: string) =>
          `if [ -f ${out}/${name} ]; then ${then}; else touch ${out}/${name}; echo "token=$TOKEN"; exit 1; fi`;
        const verify = once('verify', 'grep -q ok feature.txt');
        const e2eCommand = once('e2e', 'true');
        h = await harness({
          verifyCommands: [verify],
          workflow: withCommandStage(
            `    on_fail: implement\n    verify:\n      commands: [${JSON.stringify(e2eCommand)}]\n`,
          ),
        });
        setEnv({ TOKEN: SECRET });
        const run = h.run();
        await h.waitStatus(run.id, 'waiting_approval');

        // The checks that failed, and what went back to the coder.
        const failed = store()
          .listChecks(run.id)
          .filter((c) => !c.passed);
        expect(failed.map((c) => c.name)).toEqual([verify, e2eCommand]);
        for (const c of failed) {
          expect(c.detail).toContain('token=***');
          expect(c.detail).not.toContain(SECRET);
        }
        const feedback = stageRun(run.id, 'e2e')?.failFeedback as string;
        expect(feedback).toContain('token=***');
        const rework = store()
          .listEvents(run.id)
          .find((e) => e.type === 'task.rework');
        expect(rework?.data.feedback).toContain('token=***');
        const coderPrompts = h.fake.calls.filter((c) => c.model === 'coder').map((c) => c.prompt);
        expect(coderPrompts.filter((p) => p.includes('token=***'))).toHaveLength(2);
        if (lang === 'en') {
          for (const text of [feedback, rework?.data.feedback]) {
            expect(text).not.toMatch(/[一-鿿]/);
          }
        }

        // Nowhere in the store: events, checks, stages, attempts, the database's files as well.
        expect(JSON.stringify(store().listEvents(run.id))).not.toContain(SECRET);
        expect(JSON.stringify(store().listChecks(run.id))).not.toContain(SECRET);
        expect(JSON.stringify(store().listStageRuns(run.id))).not.toContain(SECRET);
        expect(JSON.stringify(store().listRunAttempts(run.id))).not.toContain(SECRET);
        for (const file of [h.master.paths.dbFile, `${h.master.paths.dbFile}-wal`]) {
          if (existsSync(file)) expect(readFileSync(file).includes(SECRET)).toBe(false);
        }
        // Nor in the logs of the commands.
        const logs = readdirSync(join(h.master.paths.logsDir, run.id)).filter((f) =>
          f.endsWith('.log'),
        );
        expect(logs.some((f) => f.endsWith('.verify.log'))).toBe(true);
        expect(logs.some((f) => f.startsWith('command-'))).toBe(true);
        for (const f of logs) {
          expect(readFileSync(join(h.master.paths.logsDir, run.id, f), 'utf8')).not.toContain(
            SECRET,
          );
        }
        const e2eLog = readFileSync(
          join(h.master.paths.logsDir, run.id, `command-${stageRun(run.id, 'e2e')?.id}.log`),
          'utf8',
        );
        expect(e2eLog).toContain('token=***');
      } finally {
        setLang('zh');
      }
    });
  }

  it("masks what the repo's secret files hold in a failing command's output", async () => {
    const out = tmpDir('ares1-masked-files-');
    const fileValue = 'sk-file-9f8e7d6c5b4a';
    const content = `# local settings\nexport API_KEY="${fileValue}"\n`;
    // Prints the file's value and its whole content, without either in the command itself,
    // which the check is named by: fails once, passes the next time.
    const verify = `if [ -f ${out}/verify ]; then grep -q ok feature.txt; else touch ${out}/verify; echo "key=sk-fi""le-9f8e7d6c5b4a"; printf '# local settings\\nexport API_KEY="%s"\\n' "sk-fi""le-9f8e7d6c5b4a"; exit 1; fi`;
    h = await harness({ verifyCommands: [verify] });
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': content });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const [failed] = store()
      .listChecks(run.id)
      .filter((c) => !c.passed);
    expect(failed?.detail).toContain('key=***');
    expect(JSON.stringify(store().listChecks(run.id))).not.toContain(fileValue);
    expect(JSON.stringify(store().listEvents(run.id))).not.toContain(fileValue);
    const logs = readdirSync(join(h.master.paths.logsDir, run.id)).filter((f) =>
      f.endsWith('.verify.log'),
    );
    expect(logs.length).toBeGreaterThan(0);
    for (const f of logs) {
      const log = readFileSync(join(h.master.paths.logsDir, run.id, f), 'utf8');
      expect(log).not.toContain(fileValue);
      expect(log).not.toContain(content);
    }
  });
});

describe("engine: the repo's secret files", () => {
  const store = () => (h as Harness).master.store;
  const eventTypes = (runId: string) =>
    store()
      .listEvents(runId)
      .map((e) => e.type);
  /** Values long enough to be masked, which no text of the Master has by chance. */
  const SECRET = 'sk-file-0a1b2c3d4e5f6a7b';
  const CHANGED = 'sk-file-9z8y7x6w5v4u3t2s';
  const ENV = `TOKEN=${SECRET}\n`;
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("are in the Run's worktree for its commands and agents, stay out of its commits and come back after a reset", async () => {
    const out = tmpDir('ares1-secret-files-');
    // The test repo ignores nothing: git sees .env as any other new file.
    // Fails the first time, printing the file and its value; passes the next time with the file
    // still there.
    const verify = `if [ -f ${out}/once ]; then grep -q TOKEN= .env && grep -q ok feature.txt; else touch ${out}/once; cat .env; echo "value: $(cut -d= -f2 .env)"; exit 1; fi`;
    const seen: string[] = [];
    h = await harness({
      workflow: WAIT_WHEN_EXHAUSTED,
      setupCommands: ['grep -q TOKEN= .env'],
      verifyCommands: [verify],
    });
    h.scripts.coder = (ctx) => {
      seen.push(readFileSync(join(ctx.input.workdir, '.env'), 'utf8'));
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      // Staged by the agent itself: kept out of the commit all the same.
      git(ctx.input.workdir, 'add', '.env', 'feature.txt');
      return done();
    };
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': ENV });
    // No rework: the failed check rolls the task back to its base commit and waits for a human.
    const run = h.run(undefined, { stages: { implement: { escalate: { max_retries: 0 } } } });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('task_failed');
    const worktree = blocked.worktreePath as string;
    // The agent's work is gone with the reset, the file is back as registered, untracked.
    expect(existsSync(join(worktree, 'feature.txt'))).toBe(false);
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe(ENV);
    expect(statSync(join(worktree, '.env')).mode & 0o777).toBe(0o600);
    expect(git(worktree, 'status', '--porcelain')).toBe('?? .env');
    // The check that printed it keeps it masked.
    const [failed] = store()
      .listChecks(run.id)
      .filter((c) => !c.passed);
    expect(failed?.name).toBe(verify);
    expect(failed?.detail).toContain('value: ***');
    expect(JSON.stringify(store().listChecks(run.id))).not.toContain(SECRET);
    const verifyLogs = readdirSync(join(h.master.paths.logsDir, run.id)).filter((f) =>
      f.endsWith('.verify.log'),
    );
    expect(verifyLogs.length).toBeGreaterThan(0);
    for (const f of verifyLogs) {
      expect(readFileSync(join(h.master.paths.logsDir, run.id, f), 'utf8')).not.toContain(SECRET);
    }

    // Changed while the Run waits: it goes on with what is registered now.
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': `TOKEN=${CHANGED}\n` });
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(seen).toEqual([ENV, `TOKEN=${CHANGED}\n`]);
    expect(
      store()
        .listChecks(run.id)
        .filter((c) => c.kind === 'command')
        .map((c) => [c.name, c.passed]),
    ).toEqual([
      ['准备：grep -q TOKEN= .env', true],
      [verify, false],
      [verify, true],
    ]);
    // No commit of the Run's branch has it, and the review found nothing of its own to discard.
    const current = store().getRun(run.id);
    const committed = git(
      h.repoDir,
      'log',
      '--name-only',
      '--format=',
      `${current.baseCommit}..${current.branch}`,
    ).split('\n');
    expect(committed).toContain('feature.txt');
    expect(committed).not.toContain('.env');
    expect(eventTypes(run.id)).not.toContain('review.changes_discarded');
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe(`TOKEN=${CHANGED}\n`);

    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    const onMain = git(h.repoDir, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    expect(onMain).toContain('feature.txt');
    expect(onMain).not.toContain('.env');
    expect(existsSync(join(h.repoDir, '.env'))).toBe(false);
  });

  it('get out of the way of a merge that brings the same file in, which is then left as committed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = tmpDir('ares1-secret-files-');
    // Records what the checks find there each time.
    h = await harness({
      verifyCommands: [`cat .env >> ${out}/seen`, 'grep -q ok feature.txt'],
    });
    saveRepoFiles(h.master.paths, h.repo.id, { '.env': ENV });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const worktree = store().getRun(run.id).worktreePath as string;
    // The target branch commits a file at the same path after it was registered.
    writeFile(join(h.repoDir, '.env'), 'TOKEN=committed\n');
    git(h.repoDir, 'add', '.env');
    git(h.repoDir, 'commit', '-q', '-m', 'commit .env');
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    // Merged without a conflict and checked again, with the committed file.
    expect(eventTypes(run.id)).toContain('merge.synced');
    expect(readFileSync(join(out, 'seen'), 'utf8')).toBe(`${ENV}TOKEN=committed\n`);
    expect(git(h.repoDir, 'show', 'main:.env')).toBe('TOKEN=committed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    // Not written over it, which the Master's log says by the path only.
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings.some((w) => w.includes('.env') && w.includes(worktree))).toBe(true);
    expect(warnings.join('\n')).not.toContain(SECRET);
  });
});

describe("engine: what goes out about a Run of an issue masks its repo's variables", () => {
  const WORKFLOW = `
id: dev
name: Dev
defaults:
  escalate:
    max_retries: 0
    on_agent_error: retry
stages:
  - id: implement
    name: Coding
    kind: agent
    agent: coder
  - id: merge
    name: Merge
    kind: merge
`;
  /** A value long enough to be masked, which no text of the Master has by chance. */
  const SECRET = 'sk-issue-0a9b8c7d6e5f';
  afterEach(() => setLang('zh'));

  for (const lang of ['zh', 'en'] as const) {
    it(`leaves the values out of the comments, the events and the webhook of failed Runs (${lang})`, async () => {
      const gh = new FakeGitHub();
      const sent: string[] = [];
      h = await harness({
        config: `${lang === 'en' ? 'language: en\n' : ''}github:\n  repos:\n    demo:\n      template: dev\nnotify:\n  webhook:\n    url: https://hooks.example.com/hook\n`,
        github: gh,
        workflow: WORKFLOW,
        verifyCommands: ['echo "token=$TOKEN"; exit 1'],
        master: {
          fetch: async (_url, init) => {
            sent.push(String(init.body));
            return new Response('ok');
          },
        },
      });
      const { issues, store, webhook } = h.master;
      writeRepoEnv(h.master.paths, h.repo.id, { TOKEN: SECRET });
      h.scripts.coder = (ctx) => {
        // The agent of #2 fails with an error that quotes the value.
        if (ctx.input.prompt.includes('other.txt')) {
          return { status: 'failed', error: `connect failed: TOKEN=${SECRET}` };
        }
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done('wrote feature.txt');
      };
      // #1: its check prints the value and fails; its title, the first line of the Run's goal
      // that the notifications quote, has the value too.
      gh.add({
        title: `Fix the login with ${SECRET}`,
        body: 'Write feature.txt',
        labels: [LABELS.ready],
      });
      gh.add({ title: 'Another one', body: 'Write other.txt', labels: [LABELS.ready] });
      await issues.poll();
      const runOf = (n: number) => {
        const run = store.listRuns().find((r) => r.issue?.number === n);
        if (!run) throw new Error(`no Run for #${n}`);
        return run;
      };
      const [first, second] = [runOf(1), runOf(2)];
      await h.waitStatus(first.id, 'failed');
      await h.waitStatus(second.id, 'failed');
      await issues.sync();
      await webhook.idle();

      const failedComment = (n: number) => gh.get(n).comments.at(-1) ?? '';
      expect(failedComment(1)).toContain('token=***');
      expect(failedComment(2)).toContain('TOKEN=***');
      for (const n of [1, 2]) {
        expect(gh.get(n).comments.length).toBeGreaterThan(1);
        for (const comment of gh.get(n).comments) expect(comment).not.toContain(SECRET);
      }
      if (lang === 'en') {
        for (const n of [1, 2]) expect(failedComment(n)).not.toMatch(/\p{Script=Han}/u);
      }
      // The check's output and the agent's error are masked before they are kept.
      expect(JSON.stringify(store.listEvents(first.id))).not.toContain(SECRET);
      expect(JSON.stringify(store.listEvents(second.id))).not.toContain(SECRET);
      expect(store.getRun(second.id).error).toContain('TOKEN=***');
      expect(store.getRun(second.id).error).not.toContain(SECRET);

      const notices = sent.map(
        (body) => JSON.parse(body) as { kind: string; runId: string; body: string },
      );
      expect(
        notices
          .filter((n) => n.kind === 'failed')
          .map((n) => n.runId)
          .sort(),
      ).toEqual([first.id, second.id].sort());
      expect(notices.find((n) => n.runId === first.id)?.body).toBe('#1 Fix the login with ***');
      for (const body of sent) expect(body).not.toContain(SECRET);
    });
  }
});

describe("engine: the merge tries the repo's templates the Run changed", () => {
  const store = () => (h as Harness).master.store;
  const stagesOf = (runId: string) =>
    store()
      .listStageRuns(runId)
      .map((sr) => [sr.stageId, sr.status]);
  const failedMerge = (runId: string) =>
    store()
      .listStageRuns(runId)
      .find((sr) => sr.stageId === 'merge' && sr.status === 'failed');
  /** Merges without approval, so a Run goes from coding to merging on its own. */
  const noGate = { stages: { merge: { gate: false } } };
  /** A template of the harness's fake agents; `agent` names its coding agent. */
  const template = (agent = 'coder') => `id: x
name: Repo flow
stages:
  - id: implement
    name: Code
    kind: agent
    agent: ${agent}
  - id: merge
    name: Merge
    kind: merge
`;
  const workflowPath = (dir: string, file = 'x.yaml') => join(dir, '.ares1', 'workflows', file);
  /** Commit `content` as `.ares1/workflows/<file>` on the target branch. */
  const commitWorkflow = (file: string, content: string) => {
    const repoDir = (h as Harness).repoDir;
    writeFile(workflowPath(repoDir, file), content);
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', `workflow ${file}`);
  };
  const mainHead = () => git((h as Harness).repoDir, 'rev-parse', 'main');

  it('does not merge templates that fail to load; the coder fixes them and the Run merges', async () => {
    h = await harness();
    commitWorkflow('x.yaml', template());
    const repoDir = h.repoDir;
    const before = mainHead();
    let round = 0;
    let mainAtRework = '';
    h.scripts.coder = (ctx) => {
      round++;
      const dir = ctx.input.workdir;
      writeFile(join(dir, 'feature.txt'), 'ok\n');
      if (round === 1) {
        // An agent that does not exist, and a file that is not YAML.
        writeFile(workflowPath(dir), template('ghost'));
        writeFile(workflowPath(dir, 'broken.yaml'), 'id: [broken\n');
      } else {
        mainAtRework = mainHead();
        writeFile(workflowPath(dir), template('coder2'));
        rmSync(workflowPath(dir, 'broken.yaml'));
      }
      return done();
    };
    const run = h.run('改流程模板', noGate);
    await h.waitStatus(run.id, 'completed');

    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'passed'],
    ]);
    // Nothing reached main while the templates were broken.
    expect(mainAtRework).toBe(before);
    const failed = failedMerge(run.id);
    expect(failed?.failReason).toBe('check');
    const feedback = failed?.failFeedback ?? '';
    expect(feedback).toContain('流程模板加载失败');
    expect(feedback).toContain('- .ares1/workflows/x.yaml: ');
    expect(feedback).toContain('Agent ghost 不存在或未启用');
    expect(feedback).toContain('- .ares1/workflows/broken.yaml: ');
    expect(feedback).toContain('不是合法的 YAML');
    const checks = store()
      .listChecks(run.id)
      .filter((c) => c.stageRunId === failed?.id);
    expect(checks.map((c) => [c.kind, c.passed])).toEqual([['merge', false]]);
    expect(checks[0]?.detail).toContain('Agent ghost 不存在或未启用');
    const stageFailed = store()
      .listEvents(run.id)
      .find((e) => e.type === 'stage.failed');
    expect(stageFailed?.data).toEqual({
      stageId: 'merge',
      reason: 'check',
      templates: ['.ares1/workflows/broken.yaml', '.ares1/workflows/x.yaml'],
    });
    const rollback = store()
      .listEvents(run.id)
      .find((e) => e.type === 'stage.rollback');
    expect(rollback?.data).toEqual({ from: 'merge', to: 'implement' });
    // The coder got the load errors back as feedback.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer', 'coder', 'reviewer']);
    const prompt = h.fake.calls[2]?.prompt ?? '';
    expect(prompt).toContain('「合并」没有通过');
    expect(prompt).toContain('.ares1/workflows/x.yaml');
    expect(prompt).toContain('Agent ghost 不存在或未启用');
    // The fixed templates were merged.
    expect(readFileSync(workflowPath(repoDir), 'utf8')).toBe(template('coder2'));
    expect(existsSync(workflowPath(repoDir, 'broken.yaml'))).toBe(false);
  });

  it('keeps a merge of the target branch made just before, which the fix builds on', async () => {
    h = await harness();
    const repoDir = h.repoDir;
    let round = 0;
    h.scripts.coder = (ctx) => {
      round++;
      const dir = ctx.input.workdir;
      writeFile(join(dir, 'feature.txt'), 'ok\n');
      writeFile(workflowPath(dir), template(round === 1 ? 'ghost' : 'coder'));
      return done();
    };
    // Waits for approval before the merge, so that main moves in between.
    const run = h.run('加流程模板');
    await h.waitStatus(run.id, 'waiting_approval');
    writeFile(join(repoDir, 'other.txt'), 'from main\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', 'main moved');
    const moved = mainHead();
    h.master.engine.approve(run.id);
    // Back at the gate after the rework.
    await waitFor(
      () => store().listStageRuns(run.id).length === 6,
      'the Run to get back to the merge gate',
    );
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'waiting_approval'],
    ]);
    expect(mainHead()).toBe(moved);
    // The rework was done on top of main's latest code, which was not merged again.
    const worktree = waiting.worktreePath as string;
    expect(readFileSync(join(worktree, 'other.txt'), 'utf8')).toBe('from main\n');
    expect(git(worktree, 'merge-base', '--is-ancestor', moved, 'HEAD')).toBe('');
    expect(waiting.headCommit).toBe(git(worktree, 'rev-parse', 'HEAD'));
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type === 'merge.synced'),
    ).toHaveLength(1);
    expect(readFileSync(workflowPath(repoDir), 'utf8')).toBe(template());
    expect(readFileSync(join(repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
  });

  it('counts toward max_loops like failed checks', async () => {
    h = await harness();
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(workflowPath(ctx.input.workdir), template('ghost'));
      return done();
    };
    const before = mainHead();
    const run = h.run('改坏流程模板', { ...noGate, max_loops: 1 });
    const failed = await h.waitStatus(run.id, 'failed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'failed'],
    ]);
    expect(failed.error).toContain('超过回退上限 1');
    expect(failed.error).toContain('Agent ghost 不存在或未启用');
    expect(mainHead()).toBe(before);
  });

  it('does not try them when the Run leaves .ares1/workflows/ alone', async () => {
    h = await harness();
    // Broken on main already: tried, it would keep the Run from merging.
    commitWorkflow('broken.yaml', 'id: [broken\n');
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    // main moves meanwhile, with templates of its own: the merge brings them in and goes on.
    commitWorkflow('other.yaml', template('ghost'));
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(
      store()
        .listEvents(run.id)
        .some((e) => e.type === 'merge.synced'),
    ).toBe(true);
    // The checks run again on main's latest code, and nothing else is checked.
    expect(
      store()
        .listChecks(run.id)
        .map((c) => [c.kind, c.passed]),
    ).toEqual([
      ['result', true],
      ['command', true],
      ['review', true],
      ['command', true],
      ['merge', true],
    ]);
    expect(readFileSync(join(h.repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('words the feedback in English', async () => {
      setLang('en');
      h = await harness();
      let round = 0;
      h.scripts.coder = (ctx) => {
        round++;
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        writeFile(workflowPath(ctx.input.workdir), template(round === 1 ? 'ghost' : 'coder'));
        return done();
      };
      const run = h.run('Add a workflow', noGate);
      await h.waitStatus(run.id, 'completed');
      const failed = failedMerge(run.id);
      const feedback = failed?.failFeedback ?? '';
      expect(feedback).toContain("on the Run's branch fail to load");
      expect(feedback).toContain(
        '- .ares1/workflows/x.yaml: Stage implement: agent ghost does not exist or is disabled',
      );
      const check = store()
        .listChecks(run.id)
        .find((c) => c.stageRunId === failed?.id);
      expect(check?.name).toBe('Workflow templates (.ares1/workflows/)');
      expect(`${feedback}${check?.name}${check?.detail}`).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('engine: a reviewer does not change the work', () => {
  const store = () => (h as Harness).master.store;
  const discardedOf = (runId: string) =>
    store()
      .listEvents(runId)
      .filter((e) => e.type === 'review.changes_discarded')
      .map((e) => e.data);
  const reviewAttempt = (runId: string) =>
    store()
      .listRunAttempts(runId)
      .find((a) => a.agentId === 'reviewer')?.id;
  /** The worktree is on the Run's branch at the commit the coder made, with nothing else. */
  const expectCoderWork = (waiting: Run) => {
    const worktree = waiting.worktreePath as string;
    expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(waiting.branch);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(waiting.headCommit);
    expect(git(worktree, 'log', '--format=%s', `${waiting.baseCommit}..HEAD`)).toBe(
      '编码: 添加 feature.txt',
    );
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('ok\n');
  };
  const approveAndMerge = async (runId: string) => {
    h?.master.engine.approve(runId);
    await h?.waitStatus(runId, 'completed');
    const repoDir = (h as Harness).repoDir;
    expect(git(repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(repoDir, 'ls-tree', '--name-only', 'main').split('\n')).toEqual([
      'README.md',
      'feature.txt',
    ]);
    return git(repoDir, 'log', '--format=%H', 'main').split('\n');
  };

  it('drops a commit the reviewer made, which is then not merged', async () => {
    h = await harness();
    let commit = '';
    h.scripts.reviewer = (ctx) => {
      const wd = ctx.input.workdir;
      writeFile(join(wd, 'feature.txt'), 'changed by the reviewer\n');
      writeFile(join(wd, 'reviewer.txt'), 'unreviewed\n');
      git(wd, 'add', '-A');
      git(wd, 'commit', '-q', '-m', 'reviewer');
      commit = git(wd, 'rev-parse', 'HEAD');
      return review();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expectCoderWork(waiting);
    expect(discardedOf(run.id)).toEqual([
      {
        attemptId: reviewAttempt(run.id),
        fromHead: waiting.headCommit,
        toHead: commit,
        discardedCommits: [commit],
        uncommitted: false,
      },
    ]);
    expect(await approveAndMerge(run.id)).not.toContain(commit);
  });

  it('drops what the reviewer left uncommitted', async () => {
    h = await harness();
    h.scripts.reviewer = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'changed by the reviewer\n');
      writeFile(join(ctx.input.workdir, 'reviewer.txt'), 'unreviewed\n');
      return review();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expectCoderWork(waiting);
    expect(discardedOf(run.id)).toEqual([
      {
        attemptId: reviewAttempt(run.id),
        fromHead: waiting.headCommit,
        toHead: waiting.headCommit,
        discardedCommits: [],
        uncommitted: true,
      },
    ]);
    await approveAndMerge(run.id);
  });

  it("switches back to the Run's branch when the reviewer checked out another one", async () => {
    h = await harness();
    let onRunBranch = '';
    let onOtherBranch = '';
    h.scripts.reviewer = (ctx) => {
      const wd = ctx.input.workdir;
      writeFile(join(wd, 'reviewer.txt'), 'unreviewed\n');
      git(wd, 'add', '-A');
      git(wd, 'commit', '-q', '-m', 'reviewer on the Run branch');
      onRunBranch = git(wd, 'rev-parse', 'HEAD');
      git(wd, 'checkout', '-q', '-b', 'reviewer-branch');
      writeFile(join(wd, 'other.txt'), 'elsewhere\n');
      git(wd, 'add', '-A');
      git(wd, 'commit', '-q', '-m', 'reviewer on another branch');
      onOtherBranch = git(wd, 'rev-parse', 'HEAD');
      writeFile(join(wd, 'left.txt'), 'uncommitted\n');
      return review();
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expectCoderWork(waiting);
    expect(discardedOf(run.id)).toEqual([
      {
        attemptId: reviewAttempt(run.id),
        fromHead: waiting.headCommit,
        toHead: onRunBranch,
        discardedCommits: [onRunBranch],
        uncommitted: true,
        checkedOut: 'reviewer-branch',
      },
    ]);
    // What the reviewer committed on its own branch stays there, never merged.
    expect(git(h.repoDir, 'rev-parse', 'reviewer-branch')).toBe(onOtherBranch);
    const merged = await approveAndMerge(run.id);
    expect(merged).not.toContain(onRunBranch);
    expect(merged).not.toContain(onOtherBranch);
  });

  it('goes back to the Run branch from a detached HEAD, also when the review failed', async () => {
    h = await harness();
    let calls = 0;
    h.scripts.reviewer = (ctx) => {
      calls++;
      if (calls > 1) return review();
      const wd = ctx.input.workdir;
      writeFile(join(wd, 'reviewer.txt'), 'unreviewed\n');
      git(wd, 'add', '-A');
      git(wd, 'commit', '-q', '-m', 'reviewer');
      git(wd, 'checkout', '-q', '--detach', 'HEAD~1');
      return { status: 'failed', error: 'crashed' };
    };
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expectCoderWork(waiting);
    const discarded = discardedOf(run.id);
    expect(discarded).toHaveLength(1);
    expect(discarded[0]).toMatchObject({
      fromHead: waiting.headCommit,
      uncommitted: false,
      checkedOut: null,
    });
    expect(discarded[0]?.discardedCommits).toEqual([discarded[0]?.toHead]);
    expect(calls).toBe(2);
    await approveAndMerge(run.id);
  });

  describe('stopped in the middle of the review', () => {
    /** What the first reviewer committed on the Run's branch. */
    let committed = '';
    /**
     * The first reviewer commits on the Run's branch, then works on until it is stopped (or for
     * good, when its Master "crashes"); a later one passes, recording the commit it reviewed.
     */
    const reviewers = (h1: Harness) => {
      committed = '';
      const reviewed: string[] = [];
      h1.scripts.reviewer = async (ctx) => {
        const wd = ctx.input.workdir;
        writeFile(join(wd, 'feature.txt'), 'changed by the reviewer\n');
        writeFile(join(wd, 'reviewer.txt'), 'unreviewed\n');
        git(wd, 'add', '-A');
        git(wd, 'commit', '-q', '-m', 'reviewer');
        committed = git(wd, 'rev-parse', 'HEAD');
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        return review();
      };
      return {
        reviewed,
        /** Installs the later reviewer on the Master that goes on with the Run. */
        next: (h2: Harness) => {
          h2.scripts.reviewer = (ctx) => {
            reviewed.push(git(ctx.input.workdir, 'rev-parse', 'HEAD'));
            return review();
          };
        },
      };
    };
    /** Starts a Run and waits until its reviewer has committed; returns the coder's commit. */
    const startReview = async (h1: Harness) => {
      const run = h1.run();
      await waitFor(() => committed !== '', 'the reviewer to commit');
      return { run, coded: h1.master.store.getRun(run.id).headCommit as string };
    };
    /** The review went back to the coder's commit, dropping the reviewer's. */
    const expectDropped = (runId: string, coded: string, extra: object = {}) => {
      expect(discardedOf(runId)).toEqual([
        {
          attemptId: reviewAttempt(runId),
          fromHead: coded,
          toHead: committed,
          discardedCommits: [committed],
          uncommitted: false,
          ...extra,
        },
      ]);
    };
    /**
     * The first reviewer, after its commit on the Run's branch, also checks out another branch
     * and commits there. Returns that commit, once made.
     */
    const switchesBranch = (h1: Harness, opts: { uncommitted?: boolean } = {}) => {
      const reviewer = h1.scripts.reviewer as Script;
      let commit = '';
      h1.scripts.reviewer = (ctx) => {
        const working = reviewer(ctx);
        const wd = ctx.input.workdir;
        git(wd, 'checkout', '-q', '-b', 'reviewer-branch');
        writeFile(join(wd, 'other.txt'), 'elsewhere\n');
        git(wd, 'add', '-A');
        git(wd, 'commit', '-q', '-m', 'reviewer on another branch');
        commit = git(wd, 'rev-parse', 'HEAD');
        if (opts.uncommitted) writeFile(join(wd, 'left.txt'), 'uncommitted\n');
        return working;
      };
      return () => commit;
    };
    /**
     * A git lock left in the worktree, as by a git process that died: nothing can be checked out
     * there until it goes. Returns its path.
     */
    const lockWorktree = (worktree: string) => {
      const lock = join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'index.lock');
      writeFile(lock, '');
      return lock;
    };
    const deferredOf = (runId: string) =>
      store()
        .listEvents(runId)
        .filter((e) => e.type === 'review.discard_deferred')
        .map((e) => e.data);
    const reviewTask = (runId: string) =>
      store()
        .listRunAttempts(runId)
        .find((a) => a.agentId === 'reviewer')?.taskId;

    it('drops the commit the reviewer made when the Master restarts', async () => {
      const first = await harness();
      const { reviewed, next } = reviewers(first);
      const { run, coded } = await startReview(first);
      // An upgrade restarts the Master like this.
      await first.close();

      h = await harness({ home: first.home, repoDir: first.repoDir });
      next(h);
      expectDropped(run.id, coded);
      const waiting = await h.waitStatus(run.id, 'waiting_approval');
      expect(waiting.headCommit).toBe(coded);
      expectCoderWork(waiting);
      // The review done again saw the coder's work only.
      expect(reviewed).toEqual([coded]);
      expect(await approveAndMerge(run.id)).not.toContain(committed);
    });

    it('drops it after a crash, also when the reviewer checked out another branch', async () => {
      const first = await harness();
      const { reviewed, next } = reviewers(first);
      const otherCommit = switchesBranch(first, { uncommitted: true });
      const { run, coded } = await startReview(first);
      await waitFor(() => otherCommit() !== '', 'the reviewer to switch branches');
      const onOtherBranch = otherCommit();
      // A crash: the database still says "running" when the next Master opens it.
      expect(first.master.store.getRun(run.id).status).toBe('running');

      h = await harness({ home: first.home, repoDir: first.repoDir });
      next(h);
      expectDropped(run.id, coded, { uncommitted: true, checkedOut: 'reviewer-branch' });
      const waiting = await h.waitStatus(run.id, 'waiting_approval');
      expectCoderWork(waiting);
      expect(reviewed).toEqual([coded]);
      expect(git(h.repoDir, 'rev-parse', 'reviewer-branch')).toBe(onOtherBranch);
      expect(deferredOf(run.id)).toEqual([]);
      const merged = await approveAndMerge(run.id);
      expect(merged).not.toContain(committed);
      expect(merged).not.toContain(onOtherBranch);
      // The "crashed" first Master is left as is; its hanging fake reviewer never resolves.
    });

    it('puts it back before checking the worktree when that failed as the Master stopped', async () => {
      const first = await harness();
      const { reviewed, next } = reviewers(first);
      const otherCommit = switchesBranch(first);
      const { run, coded } = await startReview(first);
      await waitFor(() => otherCommit() !== '', 'the reviewer to switch branches');
      const onOtherBranch = otherCommit();
      const worktree = first.master.store.getRun(run.id).worktreePath as string;
      const lock = lockWorktree(worktree);
      // An upgrade stops the Master; switching back to the Run's branch fails meanwhile.
      await first.close();
      expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('reviewer-branch');
      rmSync(lock);

      h = await harness({ home: first.home, repoDir: first.repoDir });
      next(h);
      const waiting = await h.waitStatus(run.id, 'waiting_approval');
      expect(waiting.error).toBeNull();
      // The failure was recorded, and the Run put the worktree back before checking it, instead
      // of failing because it was not on the Run's branch.
      const deferred = deferredOf(run.id);
      expect(deferred).toEqual([
        { taskId: reviewTask(run.id), baseCommit: coded, error: expect.any(String) },
      ]);
      expect(deferred[0]?.error).toContain('index.lock');
      const types = store()
        .listEvents(run.id)
        .map((e) => e.type)
        .filter((type) => type.startsWith('review.'));
      expect(types).toEqual(['review.discard_deferred', 'review.changes_discarded']);
      expectDropped(run.id, coded, { checkedOut: 'reviewer-branch' });
      expectCoderWork(waiting);
      // The review ran again on the coder's work only.
      expect(reviewed).toEqual([coded]);
      expect(git(h.repoDir, 'rev-parse', 'reviewer-branch')).toBe(onOtherBranch);
      const merged = await approveAndMerge(run.id);
      expect(merged).not.toContain(committed);
      expect(merged).not.toContain(onOtherBranch);
    });

    it('ends the Run with the reason when the worktree cannot be put back then either', async () => {
      h = await harness();
      const { reviewed, next } = reviewers(h);
      const otherCommit = switchesBranch(h);
      const { run, coded } = await startReview(h);
      await waitFor(() => otherCommit() !== '', 'the reviewer to switch branches');
      next(h);
      const worktree = store().getRun(run.id).worktreePath as string;
      lockWorktree(worktree);
      const paused = await h.master.engine.pause(run.id);
      expect(paused.status).toBe('paused');
      const [deferred] = deferredOf(run.id);
      expect(deferred).toMatchObject({ taskId: reviewTask(run.id), baseCommit: coded });
      const error = deferred?.error as string;
      expect(error).toContain('index.lock');

      // The lock is still there when the Run goes on.
      h.master.engine.resume(run.id);
      const failed = await h.waitStatus(run.id, 'failed');
      expect(failed.error).toBe(
        `没能把工作目录放回 Run 的分支 ${failed.branch} 上评审开始时的提交：${error}\n` +
          `工作目录当前不在 Run 的分支 ${failed.branch} 上（现在是 reviewer-branch）\n` +
          'Run 结束，工作目录和分支已保留。',
      );
      expect(discardedOf(run.id)).toEqual([]);
      expect(reviewed).toEqual([]);
      expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('reviewer-branch');
    });

    it('drops it when the Run is paused, and the review starts again on resume', async () => {
      h = await harness();
      const { reviewed, next } = reviewers(h);
      const { run, coded } = await startReview(h);
      next(h);
      const paused = await h.master.engine.pause(run.id);
      expect(paused.status).toBe('paused');
      // Already while paused, the branch holds the coder's work only.
      const worktree = paused.worktreePath as string;
      expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(paused.branch);
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(coded);
      expect(git(worktree, 'status', '--porcelain')).toBe('');
      expectDropped(run.id, coded);

      h.master.engine.resume(run.id);
      const waiting = await h.waitStatus(run.id, 'waiting_approval');
      expectCoderWork(waiting);
      expect(reviewed).toEqual([coded]);
      expect(await approveAndMerge(run.id)).not.toContain(committed);
    });

    it('drops it before the review runs again when the worktree was gone meanwhile', async () => {
      const first = await harness();
      const { reviewed, next } = reviewers(first);
      const { run, coded } = await startReview(first);
      // A crash, and the worktree deleted before the next Master starts: nothing could be put back
      // then, and the worktree comes back from the branch with the reviewer's commit.
      const worktree = first.master.store.getRun(run.id).worktreePath as string;
      rmSync(worktree, { recursive: true, force: true });

      h = await harness({ home: first.home, repoDir: first.repoDir });
      next(h);
      const waiting = await h.waitStatus(run.id, 'waiting_approval');
      const types = store()
        .listEvents(run.id)
        .map((e) => e.type);
      expect(types.filter((type) => type === 'run.workspace_restored')).toHaveLength(1);
      expect(deferredOf(run.id)).toEqual([
        { taskId: reviewTask(run.id), baseCommit: coded, error: `工作目录 ${worktree} 不存在了` },
      ]);
      expectDropped(run.id, coded);
      expectCoderWork(waiting);
      expect(reviewed).toEqual([coded]);
      expect(await approveAndMerge(run.id)).not.toContain(committed);
    });
  });

  it('keeps the accepted work when a review that committed fails for good', async () => {
    h = await harness({ workflow: WAIT_WHEN_EXHAUSTED });
    const commits: string[] = [];
    h.scripts.reviewer = (ctx) => {
      const wd = ctx.input.workdir;
      writeFile(join(wd, 'reviewer.txt'), `unreviewed ${commits.length}\n`);
      git(wd, 'add', '-A');
      git(wd, 'commit', '-q', '-m', 'reviewer');
      commits.push(git(wd, 'rev-parse', 'HEAD'));
      return { finalMessage: '看起来没问题' };
    };
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('task_failed');
    // The first try and both reworks, each dropped; the Run stays on the coder's commit.
    expect(commits).toHaveLength(3);
    expect(discardedOf(run.id).flatMap((d) => d.discardedCommits as string[])).toEqual(commits);
    expectCoderWork(blocked);

    h.scripts.reviewer = () => review();
    await h.master.engine.retry(run.id);
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(waiting.headCommit).toBe(blocked.headCommit);
    expectCoderWork(waiting);
    const merged = await approveAndMerge(run.id);
    for (const commit of commits) expect(merged).not.toContain(commit);
  });
});

/** TEST_AGENTS_YAML plus `acceptor`, the agent of acceptance stages. */
const ACCEPT_AGENTS_YAML = `${TEST_AGENTS_YAML}
  acceptor:
    cli: fake
    model: acceptor
`;

/**
 * Coding → review → acceptance (going back to coding by default) → merge without approval, with
 * one rollback allowed. `accept` is more YAML for the acceptance stage.
 */
const acceptWorkflow = (accept = '') => `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 2
    on_agent_error: switch_agent
  max_loops: 1
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
    on_fail: implement
  - id: accept
    name: 验收
    kind: acceptance
    agent: acceptor
    instructions: 打开 feature.txt 核对内容
${accept}  - id: merge
    name: 合并
    kind: merge
`;

describe('engine: acceptance stages', () => {
  const store = () => (h as Harness).master.store;
  const stagesOf = (runId: string) =>
    store()
      .listStageRuns(runId)
      .map((sr) => [sr.stageId, sr.status]);
  const stageRun = (runId: string, stageId: string, round = 1) =>
    store()
      .listStageRuns(runId)
      .find((sr) => sr.stageId === stageId && sr.round === round);
  const acceptorCalls = () => (h as Harness).fake.calls.filter((c) => c.model === 'acceptor');
  const coderCalls = () => (h as Harness).fake.calls.filter((c) => c.model === 'coder');
  const acceptAttempts = (runId: string) =>
    store()
      .listRunAttempts(runId)
      .filter((a) => a.agentId === 'acceptor');
  const discardedOf = (runId: string) =>
    store()
      .listEvents(runId)
      .filter((e) => e.type === 'acceptance.changes_discarded')
      .map((e) => e.data);
  const acceptHarness = (opts: HarnessOptions = {}) =>
    harness({
      agents: ACCEPT_AGENTS_YAML,
      workflow: acceptWorkflow(),
      ...opts,
      scripts: {
        coder: (ctx) => {
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done('写了 feature.txt');
        },
        reviewer: () => review(),
        acceptor: () => acceptance(),
        ...opts.scripts,
      },
    });
  const broken = {
    criterion: '页面显示 ok',
    result: 'fail' as const,
    evidence: 'curl http://localhost/ 返回 500\n响应体：Internal Server Error',
  };

  it('checks the work with its own permission, saves its result, then goes on to merge', async () => {
    h = await acceptHarness();
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');

    // Not read-only: checking means running commands.
    const [call] = acceptorCalls();
    expect(acceptorCalls()).toHaveLength(1);
    expect(call?.readOnly).toBeFalsy();
    expect(call?.permission).toBe('full');
    const prompt = call?.prompt ?? '';
    expect(prompt).toContain('你是战神一号调度的验收 Agent');
    expect(prompt).toContain('添加 feature.txt');
    expect(prompt).toContain('打开 feature.txt 核对内容');
    expect(prompt).toContain(`git diff ${completed.baseCommit}...HEAD`);
    expect(prompt).toMatch(/feature\.txt \| 1 \+/);
    expect(prompt).toContain('这个阶段没有启动服务');
    expect(prompt).not.toContain('上一轮验收的结果');

    // The result as data, and as a check.
    const accept = stageRun(run.id, 'accept');
    const artifacts = store()
      .listArtifacts(run.id)
      .filter((a) => a.name === 'acceptance');
    expect(artifacts.map((a) => [a.kind, a.stageRunId])).toEqual([['acceptance', accept?.id]]);
    expect(artifacts[0]?.path.endsWith('.json')).toBe(true);
    expect(JSON.parse(readFileSync(artifacts[0]?.path as string, 'utf8'))).toEqual({
      verdict: 'pass',
      checks: [
        {
          criterion: 'feature.txt 的内容是 ok',
          result: 'pass',
          evidence: '运行 cat feature.txt，输出 ok',
        },
      ],
      summary: '验收通过',
    });
    const checks = store().listChecks(run.id);
    expect(checks.map((c) => [c.kind, c.passed])).toEqual([
      ['result', true],
      ['command', true],
      ['review', true],
      ['acceptance', true],
      ['merge', true],
    ]);
    const check = checks.find((c) => c.kind === 'acceptance');
    expect(check?.name).toBe('验收');
    expect(check?.stageRunId).toBe(accept?.id);
    expect(check?.attemptId).toBe(acceptAttempts(run.id)[0]?.id);
    expect(check?.detail).toBe(
      '验收结论：通过\n验收通过\n\n1. [通过] feature.txt 的内容是 ok\n   证据：运行 cat feature.txt，输出 ok',
    );
    expect(acceptAttempts(run.id).map((a) => a.outcome)).toEqual(['passed']);
    expect(discardedOf(run.id)).toEqual([]);
  });

  it('with a gate, waits for an approval once it passes', async () => {
    h = await acceptHarness({ workflow: acceptWorkflow('    gate: true\n') });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const current = store().getStageRun(store().getRun(run.id).currentStageRunId as string);
    expect([current.stageId, current.status]).toEqual(['accept', 'waiting_approval']);
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
  });

  it('goes back to coding with the failed criteria and their evidence', async () => {
    let round = 0;
    h = await acceptHarness({
      scripts: {
        coder: (ctx) => {
          round++;
          writeFile(join(ctx.input.workdir, 'feature.txt'), round === 1 ? 'ok\n' : 'ok fixed\n');
          return done();
        },
        acceptor: (ctx) => {
          const fixed = readFileSync(join(ctx.input.workdir, 'feature.txt'), 'utf8').includes(
            'fixed',
          );
          return acceptance([
            { criterion: '有 feature.txt', result: 'pass', evidence: 'ls 看到 feature.txt' },
            fixed ? { ...broken, result: 'pass', evidence: 'curl 返回 200，显示 ok' } : broken,
            { criterion: '支付成功', result: 'skipped', evidence: '要用真实付款，没法在这里核对' },
          ]);
        },
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok fixed');

    const failed = stageRun(run.id, 'accept', 1);
    expect(failed?.failReason).toBe('acceptance');
    const failures =
      '验收结论：验收没有通过\n\n以下验收条目没有通过：\n\n1. 页面显示 ok\n   证据：curl http://localhost/ 返回 500\n   响应体：Internal Server Error';
    expect(failed?.failFeedback).toBe(failures);
    const events = store().listEvents(run.id);
    expect(events.filter((e) => e.type === 'stage.failed').map((e) => e.data)).toEqual([
      { stageId: 'accept', reason: 'acceptance' },
    ]);
    // Back to the nearest earlier agent stage: the review in between is no agent stage.
    expect(events.filter((e) => e.type === 'stage.rollback').map((e) => e.data)).toEqual([
      { from: 'accept', to: 'implement' },
    ]);
    // The check of the failed round records the whole result, the stage only what failed.
    const firstCheck = store()
      .listChecks(run.id)
      .find((c) => c.stageRunId === failed?.id);
    expect(firstCheck?.kind).toBe('acceptance');
    expect(firstCheck?.passed).toBe(false);
    expect(firstCheck?.detail).toContain('2. [没通过] 页面显示 ok');
    expect(firstCheck?.detail).toContain('3. [没有核对] 支付成功');

    // The coder got only what failed, with the evidence.
    const coderPrompt = coderCalls()[1]?.prompt ?? '';
    expect(coderPrompt).toContain(`「验收」没有通过：\n${failures}`);
    expect(coderPrompt).not.toContain('支付成功');
    // The next acceptance saw the previous result, to check again what failed.
    const prompts = acceptorCalls().map((c) => c.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('## 上一轮验收的结果（第 1 轮）');
    expect(prompts[1]).toContain('2. [没通过] 页面显示 ok');
    expect(prompts[1]).toContain('   证据：curl http://localhost/ 返回 500');
  });

  it('counts toward max_loops, and ends the Run once past them (on_exhausted: fail)', async () => {
    h = await acceptHarness({ scripts: { acceptor: () => acceptance([broken]) } });
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'failed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'failed'],
    ]);
    expect(coderCalls()).toHaveLength(2);
    expect(failed.blocked).toBeNull();
    expect(failed.error).toContain(
      '阶段「编码」已执行 2 轮，超过回退上限 1，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次「验收」没有通过：\n验收结论：验收没有通过',
    );
    expect(failed.error).toContain('证据：curl http://localhost/ 返回 500');
    expect(git(h.repoDir, 'ls-tree', '--name-only', 'main')).not.toContain('feature.txt');
  });

  it('with on_exhausted: human, waits at max_loops', async () => {
    h = await acceptHarness({
      workflow: acceptWorkflow().replace(
        '    on_agent_error: switch_agent\n',
        '    on_agent_error: switch_agent\n    on_exhausted: human\n',
      ),
      scripts: { acceptor: () => acceptance([broken]) },
    });
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('max_loops');
    expect(blocked.blocked?.message).toContain('阶段 implement 已执行 2 轮，超过回退上限 1');
    expect(blocked.blocked?.message).toContain('页面显示 ok');
  });

  it('drops what its agent changed and committed, whether it finished or not', async () => {
    const commits: string[] = [];
    h = await acceptHarness({
      scripts: {
        acceptor: (ctx) => {
          const wd = ctx.input.workdir;
          writeFile(join(wd, 'feature.txt'), 'changed by the acceptance\n');
          writeFile(join(wd, 'accept.txt'), `report ${commits.length}\n`);
          git(wd, 'add', '-A');
          git(wd, 'commit', '-q', '-m', 'acceptor');
          commits.push(git(wd, 'rev-parse', 'HEAD'));
          writeFile(join(wd, 'left.txt'), 'uncommitted\n');
          // The first one crashes; the retry passes.
          return commits.length === 1 ? { status: 'failed', error: 'crashed' } : acceptance();
        },
      },
    });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(acceptorCalls()).toHaveLength(2);
    expect(acceptAttempts(run.id).map((a) => [a.status, a.outcome])).toEqual([
      ['failed', 'agent_error'],
      ['completed', 'passed'],
    ]);
    const coded = completed.headCommit as string;
    const attempts = acceptAttempts(run.id);
    expect(discardedOf(run.id)).toEqual(
      commits.map((commit, i) => ({
        attemptId: attempts[i]?.id,
        fromHead: coded,
        toHead: commit,
        discardedCommits: [commit],
        uncommitted: true,
      })),
    );
    // Both started on the coder's work, and none of theirs was merged.
    for (const commit of commits) expect(git(h.repoDir, 'rev-parse', `${commit}^`)).toBe(coded);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(h.repoDir, 'ls-tree', '--name-only', 'main').split('\n')).toEqual([
      'README.md',
      'feature.txt',
    ]);
    const merged = git(h.repoDir, 'log', '--format=%H', 'main').split('\n');
    for (const commit of commits) expect(merged).not.toContain(commit);
  });

  it('drops what its agent committed when the Master restarts halfway, then accepts again', async () => {
    let committed = '';
    const first = await acceptHarness({
      scripts: {
        acceptor: async (ctx) => {
          const wd = ctx.input.workdir;
          writeFile(join(wd, 'accept.txt'), 'report\n');
          git(wd, 'add', '-A');
          git(wd, 'commit', '-q', '-m', 'acceptor');
          committed = git(wd, 'rev-parse', 'HEAD');
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
          return acceptance();
        },
      },
    });
    const run = first.run();
    await waitFor(() => committed !== '', 'the acceptance agent to commit');
    const coded = first.master.store.getRun(run.id).headCommit as string;
    const stopped = first.master.store
      .listRunAttempts(run.id)
      .find((a) => a.agentId === 'acceptor')?.id;
    // An upgrade restarts the Master like this.
    await first.close();

    const seen: string[] = [];
    h = await acceptHarness({
      home: first.home,
      repoDir: first.repoDir,
      scripts: {
        acceptor: (ctx) => {
          seen.push(git(ctx.input.workdir, 'rev-parse', 'HEAD'));
          return acceptance();
        },
      },
    });
    expect(discardedOf(run.id)).toEqual([
      {
        attemptId: stopped,
        fromHead: coded,
        toHead: committed,
        discardedCommits: [committed],
        uncommitted: false,
      },
    ]);
    await h.waitStatus(run.id, 'completed');
    // The acceptance done again saw the coder's work only.
    expect(seen).toEqual([coded]);
    const merged = git(h.repoDir, 'log', '--format=%H', 'main').split('\n');
    expect(merged).toContain(coded);
    expect(merged).not.toContain(committed);
  });

  it('reworks an output that breaks the contract, telling the agent what was wrong', async () => {
    let calls = 0;
    h = await acceptHarness({
      scripts: {
        acceptor: () => {
          calls++;
          // A pass with a failed criterion: the verdict has to agree with the checks.
          return calls === 1 ? acceptance([broken], { verdict: 'pass' }) : acceptance();
        },
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(acceptAttempts(run.id).map((a) => a.outcome)).toEqual(['rework', 'passed']);
    expect(stagesOf(run.id)).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['accept', 'passed'],
      ['merge', 'passed'],
    ]);
    const [firstPrompt, secondPrompt] = acceptorCalls().map((c) => c.prompt);
    expect(firstPrompt).not.toContain('## 上一次验收没有完成');
    expect(secondPrompt).toContain('## 上一次验收没有完成');
    expect(secondPrompt).toContain('有 result 为 fail 的条目时 verdict 要为 fail');
    expect(secondPrompt).toContain('请按「输出格式」的要求，在最后一条回复中给出 JSON 结果');
    // Nothing was saved for the output that was reworked.
    expect(
      store()
        .listChecks(run.id)
        .filter((c) => c.kind === 'acceptance')
        .map((c) => c.passed),
    ).toEqual([true]);
    expect(
      store()
        .listArtifacts(run.id)
        .filter((a) => a.name === 'acceptance'),
    ).toHaveLength(1);
  });

  describe('with serve: true', () => {
    const servingWorkflow = () => acceptWorkflow('    serve: true\n');
    const eventsOf = (runId: string, type: string) =>
      store()
        .listEvents(runId)
        .filter((e) => e.type === type)
        .map((e) => e.data);
    /** GET `url` on a connection of its own: the status and the body. */
    const httpGet = (url: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        get(url, { agent: false }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        }).on('error', reject);
      });

    it('hands its agent the service it started, and stops the service once the agent is done', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
      const s = serviceScripts();
      let answer: { status: number; body: string } | null = null;
      // Whether the service was still up as the agent finished, and gone once the stage ended.
      let upWhileChecking = false;
      h = await acceptHarness({
        workflow: servingWorkflow(),
        scripts: {
          acceptor: async (ctx) => {
            answer = await httpGet(`${ctx.input.env?.ARES1_SERVICE_URL}/hello`);
            const service = s.services()[0];
            upWhileChecking = service !== undefined && !groupGone(service.pgid);
            return acceptance();
          },
        },
      });
      setServe(s.startCommand, { readyPath: '/health' });
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(stagesOf(run.id)).toEqual([
        ['implement', 'passed'],
        ['review', 'passed'],
        ['accept', 'passed'],
        ['merge', 'passed'],
      ]);

      const services = s.services();
      expect(services).toHaveLength(1);
      const service = services[0] as ServiceSeen;
      expect(service).toMatchObject({ mode: 'ok', url: `http://127.0.0.1:${service.port}` });
      const url = `http://127.0.0.1:${service.port}`;
      // The service's address and port, over the agents' own environment without credentials.
      const [call] = acceptorCalls();
      expect(acceptorCalls()).toHaveLength(1);
      expect(call?.env?.ARES1_SERVICE_URL).toBe(url);
      expect(call?.env?.PORT).toBe(String(service.port));
      expect(call?.env?.GITHUB_TOKEN).toBeUndefined();
      expect(call?.env?.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      expect(answer).toEqual({ status: 200, body: `hello from ${service.port}/hello` });
      expect(upWhileChecking).toBe(true);
      // The address in its prompt too.
      expect(call?.prompt).toContain(
        `地址是 ${url}（环境变量 ARES1_SERVICE_URL 也是这个地址；环境变量 PORT 是它监听的端口 ${service.port}，`,
      );
      expect(call?.prompt).not.toContain('这个阶段没有启动服务');
      // Started for the acceptance round, logged as a command stage's service is.
      const accept = stageRun(run.id, 'accept') as StageRun;
      const log = readFileSync(serveLog(run.id, accept.id), 'utf8');
      expect(log).toContain(`$ ${s.startCommand}`);
      expect(log.indexOf('request /health')).toBeGreaterThan(-1);
      expect(log.indexOf('request /health')).toBeLessThan(log.indexOf('request /hello'));
      // Stopped once the stage ended, the process it started as well.
      expect(groupGone(service.pgid)).toBe(true);
      expect(eventsOf(run.id, 'stage.no_service')).toEqual([]);
      expect(eventsOf(run.id, 'stage.service_ready')).toEqual([
        { stageId: 'accept', stageRunId: accept.id, url },
      ]);
      // Not a coding agent's environment: the other agents ran without the service.
      for (const other of h.fake.calls.filter((c) => c.model !== 'acceptor')) {
        expect(other.env?.ARES1_SERVICE_URL).toBeUndefined();
      }
    });

    it('goes back to coding with the end of its output when the service does not start, without running its agent', async () => {
      const s = serviceScripts();
      let round = 0;
      h = await acceptHarness({
        workflow: servingWorkflow(),
        scripts: {
          coder: (ctx) => {
            round++;
            writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
            writeFile(join(ctx.input.workdir, 'mode.txt'), round === 1 ? 'exit\n' : 'ok\n');
            return done('写了 feature.txt');
          },
        },
      });
      setServe(s.startCommand);
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(stagesOf(run.id)).toEqual([
        ['implement', 'passed'],
        ['review', 'passed'],
        ['accept', 'failed'],
        ['implement', 'passed'],
        ['review', 'passed'],
        ['accept', 'passed'],
        ['merge', 'passed'],
      ]);
      const first = stageRun(run.id, 'accept') as StageRun;
      expect(first.failReason).toBe('check');
      const feedback = first.failFeedback as string;
      expect(feedback).toContain(
        `服务没有就绪：启动命令 \`${s.startCommand}\`（进程提前退出，退出码 1）。输出末尾：`,
      );
      expect(feedback).toContain('boom: the service cannot start');
      expect(
        store()
          .listChecks(run.id)
          .filter((c) => c.stageRunId === first.id)
          .map((c) => [c.kind, c.name, c.passed, c.detail]),
      ).toEqual([['command', `启动服务：${s.startCommand}`, false, feedback]]);
      // The agent of the first round never ran, and its task will not.
      const [firstTask] = store().listTasks(first.id);
      expect(firstTask?.status).toBe('cancelled');
      expect(store().listAttempts(firstTask?.id as string)).toEqual([]);
      expect(acceptorCalls()).toHaveLength(1);
      expect(eventsOf(run.id, 'stage.rollback')).toEqual([{ from: 'accept', to: 'implement' }]);
      // The coder got why, with the service's output.
      const second = coderCalls()[1]?.prompt ?? '';
      expect(second).toContain('「验收」没有通过');
      expect(second).toContain('服务没有就绪');
      expect(second).toContain('boom: the service cannot start');
      const services = s.services();
      expect(services.map((sv) => sv.mode)).toEqual(['exit', 'ok']);
      for (const service of services) expect(groupGone(service.pgid)).toBe(true);
      // The first round's service did not answer, the second's did.
      const again = stageRun(run.id, 'accept', 2) as StageRun;
      expect(eventsOf(run.id, 'stage.service_not_ready')).toEqual([
        { stageId: 'accept', stageRunId: first.id, reason: 'exited', exitCode: 1 },
      ]);
      expect(eventsOf(run.id, 'stage.service_ready')).toEqual([
        { stageId: 'accept', stageRunId: again.id, url: services[1]?.url },
      ]);
    });

    it('stops the service and puts the work back when paused while its agent checks', async () => {
      const s = serviceScripts();
      let checking = false;
      h = await acceptHarness({
        workflow: servingWorkflow(),
        scripts: {
          acceptor: (ctx) => {
            writeFile(join(ctx.input.workdir, 'scratch.txt'), 'left by the acceptance\n');
            checking = true;
            // Until it is stopped.
            return new Promise<FakeOutcome>((resolve) => {
              ctx.signal.addEventListener('abort', () => resolve(acceptance()), { once: true });
            });
          },
        },
      });
      setServe(s.startCommand);
      const run = h.run();
      await waitFor(() => checking, 'the acceptance agent to start checking');
      const service = s.services()[0] as ServiceSeen;
      expect(groupGone(service.pgid)).toBe(false);
      expect((await h.master.engine.pause(run.id)).status).toBe('paused');
      // Once it returns: nothing of the service is left, nor what the agent wrote.
      expect(groupGone(service.pgid)).toBe(true);
      const workdir = store().getRun(run.id).worktreePath as string;
      expect(existsSync(join(workdir, 'scratch.txt'))).toBe(false);
      expect(discardedOf(run.id)).toEqual([expect.objectContaining({ uncommitted: true })]);
    });

    it('records stage.no_service and checks without a service when the repo has no start command', async () => {
      h = await acceptHarness({ workflow: servingWorkflow() });
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(stageRun(run.id, 'accept')?.status).toBe('passed');
      expect(eventsOf(run.id, 'stage.no_service')).toEqual([
        { stageId: 'accept', stageRunId: stageRun(run.id, 'accept')?.id },
      ]);
      expect(eventsOf(run.id, 'stage.service_ready')).toEqual([]);
      const [call] = acceptorCalls();
      expect(acceptorCalls()).toHaveLength(1);
      expect(call?.env?.ARES1_SERVICE_URL).toBeUndefined();
      expect(call?.env?.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      // Why, so that the agent does not take it for a service the Master failed to start.
      expect(call?.prompt).toContain('但仓库没有登记服务启动命令，所以 Master 没有启动服务');
      expect(call?.prompt).toContain('请运行项目自己的命令去核对');
      const accept = stageRun(run.id, 'accept') as StageRun;
      expect(existsSync(serveLog(run.id, accept.id))).toBe(false);
    });
  });
});

describe('engine: the default self-dev template', () => {
  const store = () => (h as Harness).master.store;
  /** The default template's agents, as fakes: claude-reviewer assesses, reviews and accepts. */
  const SELF_DEV_AGENTS_YAML = `
agents:
  claude-coder:
    cli: fake
    model: coder
  claude-reviewer:
    cli: fake
    model: reviewer
`;
  /** claude-reviewer's answer in each stage it does, told apart by the output asked of it. */
  const reviewer: Script = (ctx) => {
    if (ctx.input.outputSchema === ASSESS_REPORT_JSON_SCHEMA)
      return assessment('go', { size: 'S' });
    if (ctx.input.outputSchema === ACCEPTANCE_REPORT_JSON_SCHEMA) return acceptance();
    return review();
  };
  const selfDevHarness = (workflow: string) =>
    harness({
      agents: SELF_DEV_AGENTS_YAML,
      workflow,
      scripts: {
        coder: (ctx) => {
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done('写了 feature.txt');
        },
        reviewer,
      },
    });
  /** Runs `goal` with the self-dev template until it merges, approving the merge. */
  const runToMerge = async () => {
    const harnessed = h as Harness;
    const run = harnessed.master.engine.createRun({
      repo: 'demo',
      template: 'self-dev',
      goal: '添加 feature.txt',
    });
    await harnessed.waitStatus(run.id, 'waiting_approval');
    harnessed.master.engine.approve(run.id);
    await harnessed.waitStatus(run.id, 'completed');
    expect(git(harnessed.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    return run;
  };
  const stagesOf = (runId: string) =>
    store()
      .listStageRuns(runId)
      .map((sr) => [sr.stageId, sr.status]);
  const acceptorCalls = () =>
    (h as Harness).fake.calls.filter((c) => c.outputSchema === ACCEPTANCE_REPORT_JSON_SCHEMA);

  it('accepts without a service in a repo that registers no start command, then merges', async () => {
    h = await selfDevHarness(defaultSelfDevYaml());
    expect(h.repo.serve).toBeNull();
    const run = await runToMerge();
    expect(stagesOf(run.id)).toEqual([
      ['assess', 'passed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'passed'],
    ]);
    const e2e = store()
      .listStageRuns(run.id)
      .find((sr) => sr.stageId === 'e2e') as StageRun;
    expect(
      store()
        .listEvents(run.id)
        .filter((e) => e.type === 'stage.no_service')
        .map((e) => e.data),
    ).toEqual([{ stageId: 'e2e', stageRunId: e2e.id }]);
    // The acceptance agent checked with the project's own commands, with permission to run them.
    const [call] = acceptorCalls();
    expect(acceptorCalls()).toHaveLength(1);
    expect(call?.model).toBe('reviewer');
    expect(call?.readOnly).toBeFalsy();
    expect(call?.env?.ARES1_SERVICE_URL).toBeUndefined();
    expect(call?.prompt).toContain('但仓库没有登记服务启动命令，所以 Master 没有启动服务');
    // It had the assessment to check by.
    expect(call?.prompt).toContain('评估结论：go');
    expect(
      store()
        .listChecks(run.id)
        .filter((c) => c.stageRunId === e2e.id)
        .map((c) => [c.kind, c.passed]),
    ).toEqual([['acceptance', true]]);
  });

  it('with only its two agents, of one CLI, codes out of quota with the other, then waits in place', async () => {
    const limited = (): FakeOutcome => ({
      status: 'failed',
      error: '额度用尽或被限流',
      errorKind: 'rate_limited',
    });
    h = await harness({
      agents: SELF_DEV_AGENTS_YAML,
      workflow: defaultSelfDevYaml(),
      scripts: {
        coder: limited,
        // The same account's quota: claude-reviewer has none left to code with either.
        reviewer: (ctx) =>
          ctx.input.outputSchema === TASK_REPORT_JSON_SCHEMA ? limited() : reviewer(ctx),
      },
      // A wait long enough that nothing tries again during the test.
      master: { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 0 } },
    });
    const run = h.master.engine.createRun({
      repo: 'demo',
      template: 'self-dev',
      goal: '添加 feature.txt',
    });
    const eventData = (type: string) =>
      store()
        .listEvents(run.id)
        .filter((e) => e.type === type)
        .map((e) => e.data);
    await waitFor(() => eventData('task.rate_limited').length === 1, 'the wait');
    const waiting = await h.waitStatus(run.id, 'queued');
    // Assessed, then coding hit claude-coder's limit and went on with claude-reviewer, the only
    // other agent, which hit its limit too.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['reviewer', 'coder', 'reviewer']);
    expect(eventData('task.agent_switched').map((d) => [d.from, d.to, d.reason])).toEqual([
      ['claude-coder', 'claude-reviewer', 'rate_limited'],
    ]);
    // Nobody is left to switch to: the Run waits in place, neither failed nor waiting for a human.
    expect(eventData('task.rate_limited')).toMatchObject([{ agentId: 'claude-reviewer' }]);
    expect(h.master.engine.rateLimited(waiting)).toMatchObject({
      kind: 'rate_limited',
      agentId: 'claude-reviewer',
    });
    expect(waiting.error).toBeNull();
    expect(eventData('run.blocked')).toEqual([]);
    const task = store().listRunTasks(run.id).at(-1) as Task;
    expect([task.agentId, task.retries]).toEqual(['claude-reviewer', 0]);
  });

  it('still runs an old one from a data directory, whose E2E stage is a placeholder', async () => {
    // Templates already installed are not updated: such a one says what the default used to.
    const old = defaultSelfDevYaml().replace(
      /^ {2}- id: e2e\n[\s\S]*?\n\n(?= {2}- id: merge)/m,
      '  - id: e2e\n    name: E2E\n    kind: placeholder          # 占位：暂未实现，执行到这一步直接通过\n    instructions: |\n      端到端测试（暂未实现）\n\n',
    );
    expect(old).not.toBe(defaultSelfDevYaml());
    expect(old).not.toContain('kind: acceptance');
    h = await selfDevHarness(old);
    const run = await runToMerge();
    expect(stagesOf(run.id)).toEqual([
      ['assess', 'passed'],
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(acceptorCalls()).toEqual([]);
    expect(
      store()
        .listEvents(run.id)
        .map((e) => e.type),
    ).not.toContain('stage.no_service');
  });
});

describe('engine: a target branch broken by itself', () => {
  /** Fails while the worktree has a file `broken`, printing what it holds. */
  const CHECK = 'test ! -f broken || { cat broken; false; }';

  /** A harness whose Runs' failed commands are rechecked on their base commit. */
  const rechecking = (opts: HarnessOptions = {}) =>
    harness({ ...opts, master: { recheckBaseline: true, ...opts.master } });

  /** Commits `content` as `file` on main, as another Run's work would land, and returns it. */
  const commitOnMain = (repoDir: string, file: string, content: string) => {
    writeFile(join(repoDir, file), content);
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', `main changes ${file}`);
    return git(repoDir, 'rev-parse', 'HEAD');
  };

  /**
   * A coder that writes feature.txt, with `broken` too in its first attempt in a worktree when
   * `breaks`, and that removes `broken` from its second attempt in a worktree on: the rework
   * passes.
   */
  const fixingCoder = (breaks: boolean): Script => {
    const calls = new Map<string, number>();
    return (ctx) => {
      const { workdir } = ctx.input;
      const n = (calls.get(workdir) ?? 0) + 1;
      calls.set(workdir, n);
      writeFile(join(workdir, 'feature.txt'), 'ok\n');
      if (n === 1 && breaks) writeFile(join(workdir, 'broken'), 'the agent broke it\n');
      if (n > 1) rmSync(join(workdir, 'broken'), { force: true });
      return done();
    };
  };

  const brokenEvents = (t: Harness) => t.master.store.listEventsOfType('repo.target_broken', '');
  const fixedEvents = (t: Harness) => t.master.store.listEventsOfType('repo.target_fixed', '');
  /** The Run's `run.waiting_target` events. */
  const targetWaits = (t: Harness, run: Run) =>
    t.master.store.listEvents(run.id).filter((e) => e.type === TARGET_WAIT_EVENT);
  /**
   * The Run, queued while main is broken, waits for it to be fixed; a human lets it through all
   * the same by pausing and resuming it, and it is tried once.
   */
  const letThrough = async (t: Harness, run: Run) => {
    await waitFor(() => targetWaits(t, run).length > 0, 'the Run to wait for main to be fixed');
    await t.master.engine.pause(run.id);
    t.master.engine.resume(run.id);
  };
  /** Commits main without `broken`, as a human fixing it would, and returns the commit. */
  const fixMain = (repoDir: string) => {
    git(repoDir, 'rm', '-q', 'broken');
    git(repoDir, 'commit', '-q', '-m', 'fix main');
    return git(repoDir, 'rev-parse', 'HEAD');
  };
  const health = (t: Harness) =>
    targetBranchHealth(
      TARGET_HEALTH_EVENTS.flatMap((type) => t.master.store.listEventsOfType(type, '')),
      'demo',
    );
  /** The outcomes of the Run's coding attempts. */
  const outcomes = (t: Harness, run: Run) =>
    t.master.store
      .listRunAttempts(run.id)
      .filter((a) => a.agentId === 'coder')
      .map((a) => a.outcome);
  /** The worktrees and temporary directories named like a trial's: a recheck's left behind. */
  const leftovers = (t: Harness) => {
    const { worktreesDir, tmpDir: tmp } = t.master.paths;
    return [worktreesDir, tmp].flatMap((dir) =>
      existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('trial-')) : [],
    );
  };
  /**
   * `command` logging the directory it runs in to `log` first: a recheck's is named like a
   * trial's, a Run's after the Run.
   */
  const logged = (log: string, command: string) => `basename "$PWD" >> '${log}'; ${command}`;
  const rechecksLogged = (log: string) =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('trial-'))
      : [];

  /** Lets whatever a kick started get going, so that a Run that would start has. */
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** How many times the Run started executing. */
  const starts = (t: Harness, run: Run) =>
    t.master.store
      .listEvents(run.id)
      .filter((e) => e.type === 'run.status' && e.data.status === 'running').length;
  /** The Run's `workspace.created` events' data: each worktree it made, oldest first. */
  const workspaces = (t: Harness, run: Run) =>
    t.master.store
      .listEvents(run.id)
      .filter((e) => e.type === 'workspace.created')
      .map((e) => e.data as { path: string; branch: string; base: string });
  /** The statuses the Run went through, oldest first. */
  const statuses = (t: Harness, run: Run) =>
    t.master.store
      .listEvents(run.id)
      .filter((e) => e.type === 'run.status')
      .map((e) => e.data.status);
  /**
   * Waits until the Run went back to the queue to wait for main to be fixed, its `waits`th wait
   * recorded.
   */
  const waitedForFix = async (t: Harness, run: Run, waits = 1) => {
    await waitFor(
      () => targetWaits(t, run).length >= waits,
      'the Run to wait for main to be fixed',
    );
    await t.master.engine.targetChecksIdle();
    // Its drive loop has ended too.
    await delay(20);
    return t.master.store.getRun(run.id);
  };
  /** The Run's events of `type`, their data, oldest first. */
  const eventsOf = (t: Harness, run: Run, type: string) =>
    t.master.store
      .listEvents(run.id)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** The Run's coding task: its only one of an agent stage's round. */
  const codingTask = (t: Harness, run: Run) =>
    t.master.store.listRunTasks(run.id).find((task) => task.agentId === 'coder') as Task;

  it('records repo.target_broken when a verify command fails on the base commit as well, the Run waiting before its task', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    const waiting = await waitedForFix(t, run);

    // Not sent back: back in the queue, the task to start over once main is fixed.
    expect(waiting).toMatchObject({ status: 'queued', error: null, baseCommit: base });
    expect(statuses(t, run)).toEqual(['running', 'queued']);
    const task = codingTask(t, run);
    expect(task).toMatchObject({
      status: 'pending',
      retries: 0,
      sessionId: null,
      sessionAgentId: null,
      pendingFeedback: null,
    });
    expect(outcomes(t, run)).toEqual([null]);
    expect(eventsOf(t, run, 'task.rework')).toEqual([]);
    expect(eventsOf(t, run, 'task.discarded')).toEqual([{ taskId: task.id }]);
    // The attempt's changes are undone.
    expect(existsSync(join(waiting.worktreePath ?? '', 'feature.txt'))).toBe(false);
    expect(git(waiting.worktreePath ?? '', 'rev-parse', 'HEAD')).toBe(base);
    const events = brokenEvents(t);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      runId: null,
      data: {
        repo: 'demo',
        commit: base,
        phase: 'verify',
        command: CHECK,
        outputTail: expect.stringContaining('main is broken'),
      },
    });
    expect(health(t)).toMatchObject({
      status: 'broken',
      commit: base,
      phase: 'verify',
      command: CHECK,
      since: events[0]?.ts,
    });
    // It waits on that, before its task.
    const wait = {
      repo: 'demo',
      commit: base,
      phase: 'verify',
      command: CHECK,
      since: events[0]?.ts,
    };
    expect(targetWaits(t, run).map((e) => e.data)).toEqual([
      { ...wait, taskId: task.id, stageRunId: task.stageRunId },
    ]);
    expect(engine.waitingForTarget(waiting)).toEqual(wait);
    // The recheck's worktree and temporary directory are gone.
    expect(leftovers(t)).toEqual([]);

    // It stays in the queue, its wait recorded no second time.
    engine.kick();
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(starts(t, run)).toBe(1);
    expect(targetWaits(t, run)).toHaveLength(1);
  });

  it("records nothing when only the Run's changes break the command, and sends the task back", async () => {
    const log = join(tmpDir(), 'checks.log');
    h = await rechecking({ verifyCommands: [logged(log, CHECK)] });
    const t = h;
    t.scripts.coder = fixingCoder(true);
    const run = t.run();
    await t.waitStatus(run.id, 'waiting_approval');
    await t.master.engine.targetChecksIdle();

    expect(outcomes(t, run)).toEqual(['rework', 'passed']);
    expect(codingTask(t, run)).toMatchObject({ status: 'passed', retries: 1 });
    expect(eventsOf(t, run, 'task.rework')).toHaveLength(1);
    // Rechecked on the base commit, where it passed: nothing to wait for.
    expect(rechecksLogged(log)).toHaveLength(1);
    expect(brokenEvents(t)).toEqual([]);
    expect(health(t)).toEqual({ status: 'ok' });
    expect(targetWaits(t, run)).toEqual([]);
    expect(statuses(t, run)).not.toContain('queued');
    expect(leftovers(t)).toEqual([]);
  });

  it('rechecks a commit and a command once for two Runs failing alike', async () => {
    const log = join(tmpDir(), 'checks.log');
    const command = logged(log, CHECK);
    h = await rechecking({ config: 'concurrency: { per_repo: 2 }\n', verifyCommands: [command] });
    const t = h;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    // Both Runs code at once, then fail their checks at about the same time.
    const fixing = fixingCoder(false);
    let started = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      started++;
      await released;
      return fixing(ctx);
    };
    const a = t.run('第一个');
    const b = t.run('第二个');
    await waitFor(() => started === 2, 'both coders to start');
    release();
    // Both wait for main before their task, neither sent back.
    expect(await waitedForFix(t, a)).toMatchObject({ status: 'queued', baseCommit: base });
    expect(await waitedForFix(t, b)).toMatchObject({ status: 'queued', baseCommit: base });

    expect(outcomes(t, a)).toEqual([null]);
    expect(outcomes(t, b)).toEqual([null]);
    expect(rechecksLogged(log)).toHaveLength(1);
    expect(brokenEvents(t).map((e) => e.data)).toEqual([
      { repo: 'demo', commit: base, phase: 'verify', command, outputTail: 'main is broken\n' },
    ]);
  });

  it('records it once for a repo broken by the same command on a later commit', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const first = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const a = t.run('第一个');
    await waitedForFix(t, a);
    // main moves on, still broken: the next Run's base commit is another one. It waits for main
    // to be fixed, until a human lets it through.
    commitOnMain(t.repoDir, 'other.txt', 'other\n');
    await t.master.engine.cancel(a.id);
    const b = t.run('第二个');
    await letThrough(t, b);
    // Its check fails there as well: it waits again, before its task this time.
    const waiting = await waitedForFix(t, b, 2);

    expect(waiting.status).toBe('queued');
    expect(waiting.baseCommit).not.toBe(first);
    expect(outcomes(t, b)).toEqual([null]);
    expect(brokenEvents(t).map((e) => e.data.commit)).toEqual([first]);
    expect(targetWaits(t, b).at(-1)?.data).toMatchObject({
      commit: first,
      taskId: codingTask(t, b).id,
    });
  });

  it('records another command failing on a broken branch as repeated, notifying each way once', async () => {
    /** Fails while the worktree has a file `broken2`, as CHECK does with `broken`. */
    const CHECK2 = 'test ! -f broken2 || { cat broken2; false; }';
    const sent: string[] = [];
    h = await rechecking({
      config: 'notify:\n  system: true\n',
      verifyCommands: [CHECK, CHECK2],
      master: { notice: (title) => sent.push(title) },
    });
    const t = h;
    const told = () => sent.filter((title) => title.startsWith('目标分支'));
    const first = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    t.scripts.coder = fixingCoder(false);
    const a = t.run('第一个');
    await waitedForFix(t, a);
    expect(told()).toEqual(['目标分支坏了：demo']);
    await t.master.engine.cancel(a.id);

    // main breaks on another command too: a Run let through that gets past the first fails on it.
    const second = commitOnMain(t.repoDir, 'broken2', 'main is broken again\n');
    const calls = new Map<string, number>();
    t.scripts.coder = (ctx) => {
      const { workdir } = ctx.input;
      const n = (calls.get(workdir) ?? 0) + 1;
      calls.set(workdir, n);
      writeFile(join(workdir, 'feature.txt'), 'ok\n');
      rmSync(join(workdir, 'broken'), { force: true });
      if (n > 1) rmSync(join(workdir, 'broken2'), { force: true });
      return done();
    };
    const b = t.run('第二个');
    await letThrough(t, b);
    expect((await waitedForFix(t, b, 2)).status).toBe('queued');

    // Recorded, as the branch is broken by it now, but the same time broken: told once.
    const broken = brokenEvents(t);
    expect(broken.map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        commit: first,
        phase: 'verify',
        command: CHECK,
        outputTail: expect.any(String),
      },
      {
        repo: 'demo',
        commit: second,
        phase: 'verify',
        command: CHECK2,
        outputTail: 'main is broken again\n',
        repeated: true,
      },
    ]);
    expect(health(t)).toMatchObject({ status: 'broken', command: CHECK2 });
    expect(told()).toEqual(['目标分支坏了：demo']);

    // Fixed: told once, broken since the first of them.
    git(t.repoDir, 'rm', '-q', 'broken', 'broken2');
    git(t.repoDir, 'commit', '-q', '-m', 'fix main');
    expect(await t.master.engine.checkTargetHealth()).toEqual(['demo']);
    expect(fixedEvents(t).map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        commit: expect.any(String),
        brokenAt: broken[0]?.ts,
        phase: 'verify',
        waiting: 1,
      },
    ]);
    expect(told()).toEqual(['目标分支坏了：demo', '目标分支又好了：demo']);
    // The Run that waited goes on by itself and passes.
    await t.waitStatus(b.id, 'waiting_approval');
    expect(told()).toEqual(['目标分支坏了：demo', '目标分支又好了：demo']);
  });

  it('puts a Run back in the queue to wait for main when a setup command fails on the base commit as well', async () => {
    h = await rechecking({ setupCommands: [CHECK] });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    const waiting = await waitedForFix(t, run);

    // Not failed: back in the queue, its worktree and branch removed and none recorded.
    expect(waiting).toMatchObject({
      status: 'queued',
      error: null,
      worktreePath: null,
      branch: null,
      baseCommit: null,
      headCommit: null,
    });
    expect(statuses(t, run)).toEqual(['running', 'queued']);
    const [made] = workspaces(t, run);
    expect(made?.base).toBe(base);
    expect(existsSync(made?.path ?? '')).toBe(false);
    expect(git(t.repoDir, 'branch', '--list', made?.branch ?? '')).toBe('');
    expect(t.fake.calls).toEqual([]);
    // main is recorded broken by the setup command, and the Run waits on that.
    const broken = brokenEvents(t);
    expect(broken.map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        commit: base,
        phase: 'setup',
        command: CHECK,
        outputTail: 'main is broken\n',
      },
    ]);
    expect(health(t)).toMatchObject({ status: 'broken', phase: 'setup', command: CHECK });
    const wait = {
      repo: 'demo',
      commit: base,
      phase: 'setup',
      command: CHECK,
      since: broken[0]?.ts,
    };
    expect(targetWaits(t, run).map((e) => e.data)).toEqual([wait]);
    expect(engine.waitingForTarget(waiting)).toEqual(wait);
    expect(leftovers(t)).toEqual([]);

    // It stays in the queue, its wait recorded no second time.
    engine.kick();
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(starts(t, run)).toBe(1);
    expect(targetWaits(t, run)).toHaveLength(1);
  });

  it('starts the waiting Run over in a new worktree from the fix once main is found fixed, across a restart', async () => {
    h = await rechecking({ setupCommands: [CHECK] });
    const first = h;
    const base = commitOnMain(first.repoDir, 'broken', 'main is broken\n');
    const run = first.run();
    await waitedForFix(first, run);

    // A Master that restarted goes on waiting, recording it no second time.
    await first.close();
    h = await rechecking({ setupCommands: [CHECK], home: first.home, repoDir: first.repoDir });
    const t = h;
    const { engine, store } = t.master;
    expect(await engine.checkTargetHealth()).toEqual([]);
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(engine.waitingForTarget(store.getRun(run.id))).toMatchObject({ commit: base });
    expect(targetWaits(t, run)).toHaveLength(1);
    expect(starts(t, run)).toBe(1);

    const fixed = fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    const done = await t.waitStatus(run.id, 'waiting_approval');
    expect(done.baseCommit).toBe(fixed);
    expect(workspaces(t, run).map((w) => w.base)).toEqual([base, fixed]);
    expect(existsSync(done.worktreePath ?? '')).toBe(true);
    expect(readFileSync(join(done.worktreePath ?? '', 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(outcomes(t, run)).toEqual(['passed']);
    expect(starts(t, run)).toBe(2);
    expect(statuses(t, run)).not.toContain('failed');
    expect(store.getRun(run.id).error).toBeNull();
    // Its wait ended when it started again.
    const spans = targetWaitSpans(store.listEvents(run.id));
    expect(spans).toHaveLength(1);
    expect(spans[0]?.to).not.toBeNull();
  });

  it("keeps an issue's attempt when its Run waits for main: no failure, no redo", async () => {
    const gh = new FakeGitHub();
    h = await rechecking({
      config: 'github:\n  repos:\n    demo:\n      template: dev\n',
      github: gh,
      setupCommands: [CHECK],
    });
    const t = h;
    const { engine, store, issues } = t.master;
    commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    gh.add({ title: '加 feature', body: '写 feature.txt', labels: [LABELS.ready] });
    await issues.poll();
    const issueRuns = () => store.listRuns().filter((r) => r.issue?.number === 1);
    const [run] = issueRuns() as [Run];
    expect(run.issue?.attempt).toBe(1);
    await waitedForFix(t, run);
    await issues.sync();
    await issues.poll();

    const waiting = store.getRun(run.id);
    expect(waiting.status).toBe('queued');
    expect(waiting.issue?.attempt).toBe(1);
    expect(waiting.issue?.redo).toBeUndefined();
    expect(waiting.issue?.earlier).toBeUndefined();
    expect(issueRuns()).toHaveLength(1);
    expect(gh.get(1).labels).not.toContain(LABELS.failed);

    // Once main is fixed, the same Run gets through at its first attempt.
    fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    const done = await t.waitStatus(run.id, 'waiting_approval');
    await issues.sync();
    expect(done.issue?.attempt).toBe(1);
    expect(store.getRun(run.id).issue?.redo).toBeUndefined();
    expect(issueRuns()).toHaveLength(1);
  });

  it("keeps a local proposal's attempt when its Run waits for main: no failure, no redo", async () => {
    h = await rechecking({
      config: 'backlog:\n  repos:\n    demo:\n      template: dev\n',
      setupCommands: [CHECK],
    });
    const t = h;
    const { engine, store, backlog } = t.master;
    commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const p = backlog.write('demo', {
      title: '人写的需求',
      what: '写一个 feature.txt',
      acceptance: ['有 feature.txt'],
    });
    expect(p).toMatchObject({ status: 'accepted', attempt: 1 });
    const run = store.getRun(p.runId ?? '');
    await waitedForFix(t, run);
    await backlog.poll();

    expect(store.getRun(run.id).status).toBe('queued');
    expect(store.getProposal(p.id)).toMatchObject({
      status: 'accepted',
      runId: run.id,
      attempt: 1,
      failures: [],
      redo: null,
    });
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listEventsOfType('proposal.redo_scheduled', '')).toEqual([]);

    // Once main is fixed, the same Run gets through at its first attempt.
    fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    await t.waitStatus(run.id, 'waiting_approval');
    await backlog.poll();
    expect(store.getProposal(p.id)).toMatchObject({ runId: run.id, attempt: 1, redo: null });
    expect(store.listRuns()).toHaveLength(1);
  });

  it('fails the Run as before when its setup command passes on the base commit', async () => {
    const log = join(tmpDir(), 'checks.log');
    // Fails the first time only, as a flaky install would: in the Run, not in the recheck.
    const once = join(tmpDir(), 'failed-once');
    const command = logged(log, `test -f '${once}' || { touch '${once}'; echo flaky; false; }`);
    h = await rechecking({ setupCommands: [command] });
    const t = h;
    const run = t.run();
    const failed = await t.waitStatus(run.id, 'failed');
    await t.master.engine.targetChecksIdle();

    expect(failed.error).toContain(`准备命令 \`${command}\` 失败`);
    expect(failed.baseCommit).toBe(git(t.repoDir, 'rev-parse', 'HEAD'));
    expect(existsSync(failed.worktreePath ?? '')).toBe(true);
    expect(t.fake.calls).toEqual([]);
    // Rechecked on the base commit, where it passed: main is fine.
    expect(rechecksLogged(log)).toHaveLength(1);
    expect(brokenEvents(t)).toEqual([]);
    expect(health(t)).toEqual({ status: 'ok' });
    expect(targetWaits(t, run)).toEqual([]);
    expect(leftovers(t)).toEqual([]);
  });

  it('cancels a Run at once while its failed setup command is rechecked, the recheck recording all the same', async () => {
    const gate = join(tmpDir(), 'gate');
    // In the recheck's worktree, holds until the test opens the gate.
    const command = `case "$(basename "$PWD")" in trial-*) while [ ! -f '${gate}' ]; do sleep 0.02; done;; esac; ${CHECK}`;
    h = await rechecking({ setupCommands: [command] });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    await waitFor(
      () => store.listChecks(run.id).some((c) => !c.passed),
      'the setup command to fail',
    );

    const cancelled = await engine.cancel(run.id);
    expect(cancelled.status).toBe('cancelled');
    writeFile(gate, '');
    await engine.targetChecksIdle();
    expect(brokenEvents(t).map((e) => e.data.commit)).toEqual([base]);
    // Cancelled it stays, waiting for nothing.
    await delay(50);
    expect(store.getRun(run.id).status).toBe('cancelled');
    expect(targetWaits(t, run)).toEqual([]);
    expect(statuses(t, run)).toEqual(['running', 'cancelled']);
    expect(leftovers(t)).toEqual([]);
  });

  it('records repo.target_fixed once the target branch moves on to a commit the command passes on', async () => {
    const log = join(tmpDir(), 'checks.log');
    const command = logged(log, CHECK);
    h = await rechecking({ verifyCommands: [command] });
    const base = commitOnMain(h.repoDir, 'broken', 'main is broken\n');
    const run = h.run();
    await waitedForFix(h, run);
    const [broken] = brokenEvents(h);
    expect(broken?.data.commit).toBe(base);
    expect(rechecksLogged(log)).toHaveLength(1);

    // main has not moved: nothing is rechecked.
    expect(await h.master.engine.checkTargetHealth()).toEqual([]);
    expect(rechecksLogged(log)).toHaveLength(1);

    // A human fixes main: the command runs again on its new head, and passes.
    const fixed = fixMain(h.repoDir);
    expect(await h.master.engine.checkTargetHealth()).toEqual(['demo']);
    expect(rechecksLogged(log)).toHaveLength(2);
    const events = fixedEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      runId: null,
      // The Run waiting for the fix, which goes on with it.
      data: { repo: 'demo', commit: fixed, brokenAt: broken?.ts, waiting: 1 },
    });
    expect(health(h)).toEqual({ status: 'ok' });
    // The Run that waited goes on by itself.
    await h.waitStatus(run.id, 'waiting_approval');
    expect(outcomes(h, run)).toEqual([null, 'passed']);
    expect(leftovers(h)).toEqual([]);

    // Once fixed, nothing is rechecked any more, and nothing more recorded.
    commitOnMain(h.repoDir, 'other.txt', 'other\n');
    expect(await h.master.engine.checkTargetHealth()).toEqual([]);
    expect(rechecksLogged(log)).toHaveLength(2);
    expect(fixedEvents(h)).toHaveLength(1);
    expect(brokenEvents(h)).toHaveLength(1);
  });

  it('records nothing more while the target branch moves on still broken, rechecking each head once', async () => {
    const log = join(tmpDir(), 'checks.log');
    const command = logged(log, CHECK);
    h = await rechecking({ verifyCommands: [command] });
    const base = commitOnMain(h.repoDir, 'broken', 'main is broken\n');
    const run = h.run();
    await waitedForFix(h, run);
    expect(rechecksLogged(log)).toHaveLength(1);

    // main moves on, still broken: rechecked there, and still broken as it was found.
    commitOnMain(h.repoDir, 'other.txt', 'other\n');
    expect(await h.master.engine.checkTargetHealth()).toEqual([]);
    expect(rechecksLogged(log)).toHaveLength(2);
    // The same head is not rechecked again.
    expect(await h.master.engine.checkTargetHealth()).toEqual([]);
    expect(rechecksLogged(log)).toHaveLength(2);

    expect(brokenEvents(h).map((e) => e.data.commit)).toEqual([base]);
    expect(fixedEvents(h)).toEqual([]);
    expect(health(h)).toMatchObject({ status: 'broken', commit: base, command });
    expect(leftovers(h)).toEqual([]);
    // The Run waits on.
    await delay(50);
    expect(h.master.store.getRun(run.id).status).toBe('queued');
    expect(starts(h, run)).toBe(1);
  });

  it('looks again by itself while a target branch is broken', async () => {
    h = await rechecking({ verifyCommands: [CHECK], master: { targetHealthCheckMs: 20 } });
    const t = h;
    commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    await waitedForFix(t, run);
    expect(brokenEvents(t)).toHaveLength(1);

    const fixed = fixMain(t.repoDir);
    await waitFor(() => fixedEvents(t).length > 0, 'repo.target_fixed');
    expect(fixedEvents(t).map((e) => e.data.commit)).toEqual([fixed]);
    expect(health(t)).toEqual({ status: 'ok' });
    // The Run that waited goes on by itself.
    await t.waitStatus(run.id, 'waiting_approval');
  });

  it('records no repo.target_broken for a Run that went on from a commit since fixed, which goes on with the fix at once', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const a = t.run('第一个');
    await waitedForFix(t, a);
    expect(brokenEvents(t)).toHaveLength(1);
    await t.master.engine.cancel(a.id);

    // The next Run, let through its wait by a human, starts from the broken commit; main is fixed
    // while it codes.
    const fixing = fixingCoder(false);
    let started = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      started = true;
      await released;
      return fixing(ctx);
    };
    const b = t.run('第二个');
    await letThrough(t, b);
    await waitFor(() => started, 'the coder to start');
    expect(t.master.store.getRun(b.id).baseCommit).toBe(base);
    const fixed = fixMain(t.repoDir);
    expect(await t.master.engine.checkTargetHealth()).toEqual(['demo']);
    release();
    const done = await t.waitStatus(b.id, 'waiting_approval');
    await t.master.engine.targetChecksIdle();

    // Its check failed on what was broken then, which says nothing of main now.
    expect(brokenEvents(t)).toHaveLength(1);
    expect(fixedEvents(t)).toHaveLength(1);
    // Let through and working when main was fixed: no Run was waiting for it.
    expect(fixedEvents(t)[0]?.data.waiting).toBe(0);
    expect(health(t)).toEqual({ status: 'ok' });
    // No rework spent: the task started over at once, with the fix merged in, and passed.
    const task = codingTask(t, b);
    expect(outcomes(t, b)).toEqual([null, 'passed']);
    expect(task).toMatchObject({ status: 'passed', retries: 0 });
    expect(targetWaits(t, b).at(-1)?.data).toEqual({
      repo: 'demo',
      commit: base,
      phase: 'verify',
      command: CHECK,
      taskId: task.id,
      stageRunId: task.stageRunId,
    });
    expect(eventsOf(t, b, 'merge.synced')).toEqual([
      { target: 'main', targetHead: fixed, taskId: task.id },
    ]);
    expect(git(done.worktreePath ?? '', 'log', '--format=%H')).toContain(fixed);
  });

  it('goes on from the task it waited before once main is fixed, the fix merged in first', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    expect(await waitedForFix(t, run)).toMatchObject({ status: 'queued' });
    const task = codingTask(t, run);
    expect(task).toMatchObject({ status: 'pending', retries: 0 });
    expect(outcomes(t, run)).toEqual([null]);

    const fixed = fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    const waiting = await t.waitStatus(run.id, 'waiting_approval');
    const wt = waiting.worktreePath ?? '';

    // The fix was merged into the worktree before the task started over, from that merge on.
    expect(eventsOf(t, run, 'merge.synced')).toEqual([
      { target: 'main', targetHead: fixed, taskId: task.id },
    ]);
    const passed = store.getTask(task.id);
    expect(passed).toMatchObject({ status: 'passed', retries: 0 });
    expect(git(wt, 'rev-parse', `${passed.baseCommit}^1`)).toBe(base);
    expect(git(wt, 'rev-parse', `${passed.baseCommit}^2`)).toBe(fixed);
    expect(git(wt, 'rev-parse', `${passed.commitSha}^`)).toBe(passed.baseCommit);
    expect(existsSync(join(wt, 'broken'))).toBe(false);
    expect(readFileSync(join(wt, 'feature.txt'), 'utf8')).toBe('ok\n');
    // No rework spent, nothing failed.
    expect(outcomes(t, run)).toEqual([null, 'passed']);
    expect(eventsOf(t, run, 'task.rework')).toEqual([]);
    expect(waiting).toMatchObject({ baseCommit: base, error: null });
    expect(statuses(t, run)).not.toContain('failed');
    expect(starts(t, run)).toBe(2);
    expect(engine.waitingForTarget(waiting)).toBeNull();
    // Its wait ended when it started again.
    const spans = targetWaitSpans(store.listEvents(run.id));
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ taskId: task.id, stageRunId: task.stageRunId });
    expect(spans[0]?.to).not.toBeNull();

    // Merged, main has the fix and the Run's work.
    engine.approve(run.id);
    await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(t.repoDir, 'log', '--format=%H', 'main')).toContain(fixed);
  });

  it('keeps waiting before the task across a restart, and goes on from it once main is fixed', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const first = h;
    commitOnMain(first.repoDir, 'broken', 'main is broken\n');
    const run = first.run();
    await waitedForFix(first, run);
    const task = codingTask(first, run);

    await first.close();
    h = await rechecking({ verifyCommands: [CHECK], home: first.home, repoDir: first.repoDir });
    const t = h;
    const { engine, store } = t.master;
    // main has not moved: still broken, nothing rechecked, the Run waiting on as it was.
    expect(await engine.checkTargetHealth()).toEqual([]);
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(t.fake.calls).toEqual([]);
    expect(targetWaits(t, run)).toHaveLength(1);
    expect(engine.waitingForTarget(store.getRun(run.id))).toMatchObject({
      phase: 'verify',
      command: CHECK,
    });

    const fixed = fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    await t.waitStatus(run.id, 'waiting_approval');
    expect(eventsOf(t, run, 'merge.synced')).toEqual([
      { target: 'main', targetHead: fixed, taskId: task.id },
    ]);
    expect(store.getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
    expect(t.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(1);
    expect(starts(t, run)).toBe(2);
  });

  it("leaves a conflict between the fix and the Run's work to the agent of the task it waited before", async () => {
    h = await rechecking({
      // Fails while state.txt says main is broken.
      verifyCommands: ['! grep -q broken state.txt'],
      // A first stage notes something where main's fix goes too.
      workflow: `
id: dev
name: 测试流程
stages:
  - id: notes
    name: 记录
    kind: agent
    agent: coder2
    verify:
      commands: ["true"]
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
    on_fail: implement
  - id: merge
    name: 合并
    kind: merge
    gate: true
    on_reject: implement
`,
    });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'state.txt', 'broken\n');
    t.scripts.coder2 = (ctx) => {
      writeFile(join(ctx.input.workdir, 'state.txt'), 'broken, noted by the Run\n');
      return done();
    };
    // Resolves a conflict on state.txt it finds.
    t.scripts.coder = (ctx) => {
      const { workdir } = ctx.input;
      writeFile(join(workdir, 'feature.txt'), 'ok\n');
      if (readFileSync(join(workdir, 'state.txt'), 'utf8').includes('<<<<<<<')) {
        writeFile(join(workdir, 'state.txt'), 'fixed, noted by the Run\n');
      }
      return done();
    };
    const run = t.run();
    await waitedForFix(t, run);
    const task = codingTask(t, run);
    expect(targetWaits(t, run).at(-1)?.data).toMatchObject({ commit: base, taskId: task.id });

    // main is fixed where the Run noted something: merging it conflicts.
    writeFile(join(t.repoDir, 'state.txt'), 'fixed\n');
    git(t.repoDir, 'commit', '-q', '-am', 'fix main');
    const fixed = git(t.repoDir, 'rev-parse', 'HEAD');
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    const waiting = await t.waitStatus(run.id, 'waiting_approval');
    const wt = waiting.worktreePath ?? '';

    // Left to the coding agent as a conflict of a merge of main, which it resolved.
    expect(eventsOf(t, run, 'merge.started')).toEqual([
      {
        taskId: task.id,
        source: 'target',
        target: 'main',
        targetHead: fixed,
        files: ['state.txt'],
      },
    ]);
    const calls = t.fake.calls.filter((c) => c.model === 'coder');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain('state.txt');
    expect(store.getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
    expect(outcomes(t, run)).toEqual([null, 'passed']);
    expect(
      store
        .listChecks(run.id)
        .filter((c) => c.kind === 'merge')
        .map((c) => c.passed),
    ).toEqual([true]);
    // The task's commit is the merge of the fix, recorded as the Run's sync with main.
    expect(eventsOf(t, run, 'merge.synced')).toEqual([
      { target: 'main', targetHead: fixed, taskId: task.id },
    ]);
    expect(git(wt, 'rev-parse', 'HEAD^2')).toBe(fixed);
    expect(readFileSync(join(wt, 'state.txt'), 'utf8')).toBe('fixed, noted by the Run\n');
  });

  it('pauses a Run at once while its failed verify command is rechecked, the recheck recording all the same', async () => {
    const gate = join(tmpDir(), 'gate');
    // In the recheck's worktree, holds until the test opens the gate.
    const command = `case "$(basename "$PWD")" in trial-*) while [ ! -f '${gate}' ]; do sleep 0.02; done;; esac; ${CHECK}`;
    h = await rechecking({ verifyCommands: [command] });
    const t = h;
    const { engine, store } = t.master;
    const base = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
    const run = t.run();
    await waitFor(
      () => store.listChecks(run.id).some((c) => !c.passed),
      'the verify command to fail',
    );

    const paused = await engine.pause(run.id);
    expect(paused.status).toBe('paused');
    writeFile(gate, '');
    await engine.targetChecksIdle();
    expect(brokenEvents(t).map((e) => e.data.commit)).toEqual([base]);
    // Paused it stays, waiting for nothing, its task not sent back.
    await delay(50);
    expect(store.getRun(run.id).status).toBe('paused');
    expect(targetWaits(t, run)).toEqual([]);
    expect(eventsOf(t, run, 'task.rework')).toEqual([]);

    // Resumed, it waits for main in the queue like any Run of the repo, then goes on, no rework
    // spent.
    engine.resume(run.id);
    expect(await waitedForFix(t, run)).toMatchObject({ status: 'queued' });
    fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    await t.waitStatus(run.id, 'waiting_approval');
    expect(codingTask(t, run)).toMatchObject({ status: 'passed', retries: 0 });
    expect(outcomes(t, run)).not.toContain('rework');
    expect(leftovers(t)).toEqual([]);
  });

  /**
   * Records main broken on `commit` by CHECK, as a Run's recheck finding it broken there would
   * have, and returns the event.
   */
  const recordBroken = (t: Harness, commit: string) =>
    t.master.store.event(null, 'repo.target_broken', {
      repo: 'demo',
      commit,
      phase: 'verify',
      command: CHECK,
      outputTail: 'main is broken\n',
    });
  /** What a Run queued while main is broken since `broken` waits on. */
  const waitOn = (broken: EventRow) => ({
    repo: 'demo',
    commit: broken.data.commit,
    phase: 'verify',
    command: CHECK,
    since: broken.ts,
  });

  it('starts no Run queued while main is broken, and starts it by itself once main is fixed', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const { engine, store } = t.master;
    const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
    const run = t.run();

    // It stays in the queue, no agent called, its wait recorded once with what broke main.
    expect(store.getRun(run.id).status).toBe('queued');
    expect(targetWaits(t, run).map((e) => e.data)).toEqual([waitOn(broken)]);
    expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(waitOn(broken));
    // It waits for main first, for nothing else.
    expect(engine.waitingForMaxRuns(store.getRun(run.id))).toBe(false);
    expect(engine.waitingForConflict(store.getRun(run.id))).toBeNull();
    engine.kick();
    engine.kick();
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(t.fake.calls).toEqual([]);
    expect(targetWaits(t, run)).toHaveLength(1);

    // A human fixes main: once found fixed, the Run starts from the fix and gets through.
    const fixed = fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    const waiting = await t.waitStatus(run.id, 'waiting_approval');
    expect(waiting.baseCommit).toBe(fixed);
    expect(outcomes(t, run)).toEqual(['passed']);
    expect(starts(t, run)).toBe(1);
    expect(targetWaits(t, run)).toHaveLength(1);
    expect(engine.waitingForTarget(waiting)).toBeNull();
    // The wait ended when the Run started.
    const [wait] = targetWaitSpans(store.listEvents(run.id));
    expect(wait).toMatchObject({ since: broken.ts });
    expect(wait?.to).not.toBeNull();
  });

  it('runs nothing again for main broken by its CI on the code host (phase ci): the Run waits on', async () => {
    const log = join(tmpDir(), 'checks.log');
    // Passes on main: a recheck would find it fixed, and log that it ran.
    const command = logged(log, CHECK);
    h = await rechecking({
      setupCommands: [command],
      verifyCommands: [command],
      master: { targetHealthCheckMs: 20 },
    });
    const t = h;
    const { engine, store } = t.master;
    const head = git(t.repoDir, 'rev-parse', 'HEAD');
    const broken = store.event(null, 'repo.target_broken', {
      repo: 'demo',
      commit: head,
      phase: 'ci',
      command: 'build, test',
      outputTail: 'build: FAILURE https://ci.example/1\ntest: FAILURE https://ci.example/2',
    });
    const run = t.run();
    const wait = {
      repo: 'demo',
      commit: head,
      phase: 'ci',
      command: 'build, test',
      since: broken.ts,
    };
    expect(store.getRun(run.id).status).toBe('queued');
    expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(wait);
    expect(targetWaits(t, run).map((e) => e.data)).toEqual([wait]);

    // main moves on: whether it is fixed is for the CI on the code host to say, nothing runs here.
    commitOnMain(t.repoDir, 'other.txt', 'other\n');
    expect(await engine.checkTargetHealth()).toEqual([]);
    expect(await engine.checkTargetHealth()).toEqual([]);
    // Nor by itself later.
    await delay(100);
    await engine.targetChecksIdle();
    expect(rechecksLogged(log)).toEqual([]);
    expect(fixedEvents(t)).toEqual([]);
    expect(brokenEvents(t)).toHaveLength(1);
    expect(health(t)).toMatchObject({ status: 'broken', phase: 'ci', commit: head });
    expect(store.getRun(run.id).status).toBe('queued');
    expect(starts(t, run)).toBe(0);
    expect(t.fake.calls).toEqual([]);
    expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(wait);
    expect(targetWaits(t, run)).toHaveLength(1);
    expect(leftovers(t)).toEqual([]);
  });

  describe('main broken and fixed by its CI on the code host, as the bridge records it', () => {
    const CI_CHECKS = [
      { name: 'build', url: 'https://ci.example/1', conclusion: 'FAILURE' },
      { name: 'test', url: null, conclusion: 'FAILURE' },
    ];
    /** What the bridge records when main's CI fails on `commit` (`targetCiHealthChange`). */
    const redCi = (commit: string) => ({
      repo: 'demo',
      commit,
      phase: 'ci' as const,
      command: 'build、test',
      outputTail: 'build: FAILURE https://ci.example/1\ntest: FAILURE',
      platform: 'gitlab' as const,
      checks: CI_CHECKS,
    });
    /** main's health now, broken. */
    const brokenNow = (t: Harness) => {
      const now = health(t);
      if (now.status !== 'broken') throw new Error('main is not broken');
      return now;
    };

    it('keeps the queued Runs waiting in phase ci, and starts them once the CI passes on a newer commit', async () => {
      h = await rechecking({ master: { targetHealthCheckMs: 20 } });
      const t = h;
      const { engine, store } = t.master;
      const head = git(t.repoDir, 'rev-parse', 'HEAD');
      expect(engine.recordTargetBrokenFromCi('demo', redCi(head))).toBe(true);
      expect(brokenEvents(t).map((e) => e.data)).toEqual([redCi(head)]);
      const [broken] = brokenEvents(t);
      if (!broken) throw new Error('no repo.target_broken');
      // The same red CI read again records nothing.
      expect(engine.recordTargetBrokenFromCi('demo', redCi(head))).toBe(false);
      expect(brokenEvents(t)).toHaveLength(1);

      const run = t.run();
      // The platform and the failed checks go on to the Run's wait, which the dashboard links.
      const wait = {
        repo: 'demo',
        commit: head,
        phase: 'ci',
        command: 'build、test',
        since: broken.ts,
        platform: 'gitlab',
        checks: CI_CHECKS,
      };
      expect(store.getRun(run.id).status).toBe('queued');
      expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(wait);
      expect(targetWaits(t, run).map((e) => e.data)).toEqual([wait]);
      await delay(50);
      expect(store.getRun(run.id).status).toBe('queued');
      expect(t.fake.calls).toEqual([]);

      // The CI passes on a newer commit of main: fixed, the Run goes on from it.
      const fixed = commitOnMain(t.repoDir, 'other.txt', 'other\n');
      expect(await engine.recordTargetFixedFromCi('demo', fixed, brokenNow(t))).toBe(true);
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        {
          repo: 'demo',
          commit: fixed,
          brokenAt: broken.ts,
          phase: 'ci',
          platform: 'gitlab',
          waiting: 1,
        },
      ]);
      expect(health(t)).toEqual({ status: 'ok' });
      const waiting = await t.waitStatus(run.id, 'waiting_approval');
      expect(waiting.baseCommit).toBe(fixed);
      expect(starts(t, run)).toBe(1);
      expect(targetWaits(t, run)).toHaveLength(1);
      expect(engine.waitingForTarget(waiting)).toBeNull();

      // Fixed once: the same CI read again records nothing more, nor the old red CI.
      const ended = { ...broken.data, status: 'broken', since: broken.ts } as never;
      expect(await engine.recordTargetFixedFromCi('demo', fixed, ended)).toBe(false);
      expect(engine.recordTargetBrokenFromCi('demo', redCi(head))).toBe(false);
      expect(fixedEvents(t)).toHaveLength(1);
      expect(brokenEvents(t)).toHaveLength(1);
    });

    it('cancels a fixing Run no longer needed once the CI passes, before the Runs waiting go on', async () => {
      h = await rechecking({ config: 'concurrency: { per_repo: 1 }\n' });
      const t = h;
      const { engine, store } = t.master;
      const head = git(t.repoDir, 'rev-parse', 'HEAD');
      engine.recordTargetBrokenFromCi('demo', redCi(head));
      const [broken] = brokenEvents(t);
      if (!broken) throw new Error('no repo.target_broken');
      // The fixing Run's coder, the first called, works until stopped.
      let calls = 0;
      t.scripts.coder = async (ctx) => {
        calls += 1;
        if (calls === 1) {
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
          return done();
        }
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      };
      const fix = engine.createRun({
        repo: 'demo',
        template: 'dev',
        goal: '修复目标分支',
        fixesTarget: true,
      });
      await waitFor(() => t.fake.calls.length === 1, "the fixing Run's coder to start");
      const other = t.run('别的需求');
      expect(targetWaits(t, other)).toHaveLength(1);

      const fixed = commitOnMain(t.repoDir, 'other.txt', 'other\n');
      expect(await engine.recordTargetFixedFromCi('demo', fixed, brokenNow(t))).toBe(true);
      expect(store.getRun(fix.id).status).toBe('cancelled');
      expect(eventsOf(t, fix, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([
        { repo: 'demo', reason: 'target_fixed', brokenAt: broken.ts, commit: fixed },
      ]);
      const after = await t.waitStatus(other.id, 'waiting_approval');
      expect(after.baseCommit).toBe(fixed);
      expect(store.getRun(fix.id).status).toBe('cancelled');
    });

    it('checks the health again as it records: repeated while broken by other checks since, nothing while broken by a command', async () => {
      h = await rechecking();
      const t = h;
      const { engine } = t.master;
      const head = git(t.repoDir, 'rev-parse', 'HEAD');
      // Found broken by other checks after the bridge read the health as ok.
      const e2e = { ...redCi(head), command: 'e2e', checks: [] };
      expect(engine.recordTargetBrokenFromCi('demo', e2e)).toBe(true);
      const next = commitOnMain(t.repoDir, 'other.txt', 'other\n');
      expect(engine.recordTargetBrokenFromCi('demo', redCi(next))).toBe(true);
      expect(brokenEvents(t).map((e) => e.data)[1]).toEqual({ ...redCi(next), repeated: true });
      // The CI passing ends the time broken it is in now.
      const fixed = commitOnMain(t.repoDir, 'more.txt', 'more\n');
      expect(await engine.recordTargetFixedFromCi('demo', fixed, brokenNow(t))).toBe(true);
      expect(fixedEvents(t).map((e) => e.data)).toMatchObject([{ commit: fixed, phase: 'ci' }]);

      // Found broken by a command after the bridge read the health as ok: the CI records nothing.
      const after = commitOnMain(t.repoDir, 'after.txt', 'after\n');
      recordBroken(t, after);
      expect(engine.recordTargetBrokenFromCi('demo', redCi(after))).toBe(false);
      expect(brokenEvents(t)).toHaveLength(3);
      expect(brokenNow(t)).toMatchObject({ phase: 'verify', command: CHECK });
    });

    it('leaves main broken by a verify command, then by its CI too, to the rerun here: the CI passing lets nothing through', async () => {
      h = await rechecking({ verifyCommands: [CHECK], master: { targetHealthCheckMs: 20 } });
      const t = h;
      const { engine, store } = t.master;
      const head = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
      const broken = recordBroken(t, head);
      const run = t.run();
      expect(targetWaits(t, run).map((e) => e.data)).toEqual([waitOn(broken)]);

      // main's CI fails too, as the bridge reads it: nothing recorded, main broken by CHECK still.
      const events = () => TARGET_HEALTH_EVENTS.flatMap((type) => store.listEventsOfType(type, ''));
      const follow = { platform: 'gitlab' as const, watchCi: true };
      const red = { commit: head, state: 'failed' as const, failed: CI_CHECKS };
      expect(targetCiHealthChange('demo', follow, events(), red, (s) => s)).toEqual({
        change: 'none',
      });
      expect(engine.recordTargetBrokenFromCi('demo', redCi(head))).toBe(false);
      expect(brokenEvents(t)).toHaveLength(1);
      expect(brokenNow(t)).toMatchObject({ phase: 'verify', command: CHECK, commit: head });

      // main moves on without the fix, and its CI passes there: CHECK still fails on it, so the
      // CI says nothing of it and the Run waits on.
      const next = commitOnMain(t.repoDir, 'other.txt', 'other\n');
      const green = { commit: next, state: 'passed' as const, failed: [] };
      expect(targetCiHealthChange('demo', follow, events(), green, (s) => s)).toEqual({
        change: 'none',
      });
      expect(await engine.recordTargetFixedFromCi('demo', next, brokenNow(t))).toBe(false);
      // The rerun here goes on: on the new head, CHECK fails still.
      expect(await engine.checkTargetHealth()).toEqual([]);
      await delay(50);
      expect(fixedEvents(t)).toEqual([]);
      expect(store.getRun(run.id).status).toBe('queued');
      expect(starts(t, run)).toBe(0);
      expect(t.fake.calls).toEqual([]);

      // Fixed here: the rerun passes, which lets the Run through.
      const fixed = fixMain(t.repoDir);
      expect(await engine.checkTargetHealth()).toEqual(['demo']);
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        { repo: 'demo', commit: fixed, brokenAt: broken.ts, phase: 'verify', waiting: 1 },
      ]);
      const waiting = await t.waitStatus(run.id, 'waiting_approval');
      expect(waiting.baseCommit).toBe(fixed);
      expect(starts(t, run)).toBe(1);
    });

    it('records nothing for another phase, another repo, the commit it broke on, or once the Master stops', async () => {
      h = await rechecking();
      const t = h;
      const { engine } = t.master;
      const head = git(t.repoDir, 'rev-parse', 'HEAD');
      expect(engine.recordTargetBrokenFromCi('demo', { ...redCi(head), phase: 'verify' })).toBe(
        false,
      );
      expect(engine.recordTargetBrokenFromCi('nowhere', redCi(head))).toBe(false);
      expect(engine.recordTargetBrokenFromCi('demo', { ...redCi(head), repo: 'other' })).toBe(
        false,
      );
      expect(brokenEvents(t)).toEqual([]);

      expect(engine.recordTargetBrokenFromCi('demo', redCi(head))).toBe(true);
      const next = commitOnMain(t.repoDir, 'other.txt', 'other\n');
      // Passed on the commit it broke on, or in a repo not registered.
      expect(await engine.recordTargetFixedFromCi('demo', head, brokenNow(t))).toBe(false);
      expect(await engine.recordTargetFixedFromCi('nowhere', next, brokenNow(t))).toBe(false);
      // A time broken in another phase is not the CI's to end (a recorded one: the test above).
      const verify = { ...brokenNow(t), phase: 'verify' as const };
      expect(await engine.recordTargetFixedFromCi('demo', next, verify)).toBe(false);
      expect(fixedEvents(t)).toEqual([]);

      const broken = brokenNow(t);
      await t.close();
      expect(engine.recordTargetBrokenFromCi('demo', redCi(next))).toBe(false);
      expect(await engine.recordTargetFixedFromCi('demo', next, broken)).toBe(false);
    });
  });

  it('records the phase it was broken in with repo.target_fixed', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
    const fixed = fixMain(t.repoDir);
    expect(await t.master.engine.checkTargetHealth()).toEqual(['demo']);
    expect(fixedEvents(t).map((e) => e.data)).toEqual([
      { repo: 'demo', commit: fixed, brokenAt: broken.ts, phase: 'verify', waiting: 0 },
    ]);
  });

  it('records the wait of a Run no room would start either: it waits for main first', async () => {
    h = await rechecking({ config: 'concurrency: { per_repo: 1, max_runs: 1 }\n' });
    const t = h;
    const { engine, store } = t.master;
    const broken = recordBroken(t, git(t.repoDir, 'rev-parse', 'HEAD'));
    let started = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      started = true;
      await released;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    // The first Run, let through by a human, takes the only room.
    const a = t.run('第一个');
    await letThrough(t, a);
    await waitFor(() => started, 'the coder to start');
    const b = t.run('第二个');

    expect(store.getRun(b.id).status).toBe('queued');
    expect(targetWaits(t, b).map((e) => e.data)).toEqual([waitOn(broken)]);
    expect(engine.waitingForTarget(store.getRun(b.id))).toEqual(waitOn(broken));
    expect(engine.waitingForMaxRuns(store.getRun(b.id))).toBe(false);

    // Room again: it still waits, its wait recorded no second time.
    release();
    await t.waitStatus(a.id, 'waiting_approval');
    await delay(50);
    expect(store.getRun(b.id).status).toBe('queued');
    expect(starts(t, b)).toBe(0);
    expect(targetWaits(t, b)).toHaveLength(1);
  });

  it('keeps a Run waiting across a restart, recording its wait no second time', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const first = h;
    const broken = recordBroken(first, commitOnMain(first.repoDir, 'broken', 'main is broken\n'));
    const run = first.run();
    expect(targetWaits(first, run)).toHaveLength(1);

    await first.close();
    h = await rechecking({ verifyCommands: [CHECK], home: first.home, repoDir: first.repoDir });
    const t = h;
    const { engine, store } = t.master;
    // main has not moved: still broken, nothing rechecked.
    expect(await engine.checkTargetHealth()).toEqual([]);
    await delay(50);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(t.fake.calls).toEqual([]);
    expect(targetWaits(t, run).map((e) => e.data)).toEqual([waitOn(broken)]);
    expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(waitOn(broken));

    // Once main is found fixed, the Run goes on by itself.
    fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    await t.waitStatus(run.id, 'waiting_approval');
    expect(starts(t, run)).toBe(1);
    expect(targetWaits(t, run)).toHaveLength(1);
  });

  it('lets a waiting Run through once when a human pauses and resumes it', async () => {
    // main is recorded broken by a command this repo's Runs do not run: the Run gets through.
    h = await rechecking();
    const t = h;
    const { engine, store } = t.master;
    recordBroken(t, git(t.repoDir, 'rev-parse', 'HEAD'));
    const run = t.run();
    expect(targetWaits(t, run)).toHaveLength(1);

    await engine.pause(run.id);
    expect(engine.waitingForTarget(store.getRun(run.id))).toBeNull();
    engine.resume(run.id);
    await t.waitStatus(run.id, 'waiting_approval');
    expect(starts(t, run)).toBe(1);
    expect(outcomes(t, run)).toEqual(['passed']);
    // main is still broken as it was found: the Run was only let through, once.
    expect(health(t)).toMatchObject({ status: 'broken' });
    expect(targetWaits(t, run)).toHaveLength(1);
  });

  it('cancels a waiting Run as any other, which then starts no more once main is fixed', async () => {
    h = await rechecking({ verifyCommands: [CHECK] });
    const t = h;
    const { engine, store } = t.master;
    recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
    const run = t.run();
    expect(targetWaits(t, run)).toHaveLength(1);

    const cancelled = await engine.cancel(run.id);
    expect(cancelled.status).toBe('cancelled');
    expect(engine.waitingForTarget(cancelled)).toBeNull();
    fixMain(t.repoDir);
    expect(await engine.checkTargetHealth()).toEqual(['demo']);
    await delay(50);
    expect(store.getRun(run.id).status).toBe('cancelled');
    expect(starts(t, run)).toBe(0);
    expect(t.fake.calls).toEqual([]);
  });

  describe("a Run that merges the remote's commit", () => {
    /**
     * A commit on a branch `github` off main as it is now, `change` made in it, as the remote's
     * main may have it; main stays checked out.
     */
    const remoteCommit = (repoDir: string, change: () => void) => {
      git(repoDir, 'checkout', '-q', '-b', 'github');
      change();
      const sha = git(repoDir, 'rev-parse', 'HEAD');
      git(repoDir, 'checkout', '-q', 'main');
      return sha;
    };
    /** A queued Run merging `remote`, as the Master creates one when main and the remote's diverge. */
    const mergeRun = (t: Harness, remote: string) =>
      t.master.engine.createRun({
        repo: 'demo',
        template: 'dev',
        goal: '合并 GitHub 上的提交',
        mergeRemote: remote,
      });

    it('starts while main is broken, and its merge fixes main for the Runs waiting', async () => {
      h = await rechecking({ verifyCommands: [CHECK] });
      const t = h;
      const { engine, store } = t.master;
      const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      // The fix is on the remote.
      const remote = remoteCommit(t.repoDir, () => fixMain(t.repoDir));
      engine.hold(true);
      const other = t.run('别的需求');
      const merge = mergeRun(t, remote);
      expect(engine.waitingForTarget(store.getRun(other.id))).toEqual(waitOn(broken));
      expect(engine.waitingForTarget(store.getRun(merge.id))).toBeNull();
      // The merging Run's coder only lets the merge through; the other's adds its feature.
      t.scripts.coder = (ctx) => {
        const { workdir } = ctx.input;
        if (workdir !== store.getRun(merge.id).worktreePath) {
          writeFile(join(workdir, 'feature.txt'), 'ok\n');
        }
        return done();
      };
      engine.hold(false);

      // Not held back though behind a Run that waits: its check passes with the remote's fix.
      await t.waitStatus(merge.id, 'waiting_approval');
      expect(targetWaits(t, merge)).toEqual([]);
      expect(outcomes(t, merge)).toEqual(['passed']);
      expect(starts(t, other)).toBe(0);
      expect(store.getRun(other.id).status).toBe('queued');

      // Merged: main is found fixed at once, and the Run waiting for it goes on.
      engine.approve(merge.id);
      await t.waitStatus(merge.id, 'completed');
      await waitFor(() => fixedEvents(t).length > 0, 'repo.target_fixed');
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        {
          repo: 'demo',
          commit: git(t.repoDir, 'rev-parse', 'main'),
          brokenAt: broken.ts,
          phase: 'verify',
          waiting: 1,
        },
      ]);
      const after = await t.waitStatus(other.id, 'waiting_approval');
      expect(outcomes(t, other)).toEqual(['passed']);
      expect(existsSync(join(after.worktreePath ?? '', 'broken'))).toBe(false);
    });

    it('waits like the others once its own check found main broken, and goes on once fixed', async () => {
      h = await rechecking({ verifyCommands: [CHECK] });
      const t = h;
      const { engine, store } = t.master;
      const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      // The remote's commit does not fix main.
      const remote = remoteCommit(t.repoDir, () => commitOnMain(t.repoDir, 'remote.txt', 'r\n'));
      const merge = mergeRun(t, remote);

      // Let through, it merges the commit, whose check fails as main fails it: back in the
      // queue, recording a wait of its own.
      const waiting = await waitedForFix(t, merge);
      expect(waiting.status).toBe('queued');
      const task = codingTask(t, merge);
      expect(targetWaits(t, merge).map((e) => e.data)).toEqual([
        { ...waitOn(broken), taskId: task.id, stageRunId: task.stageRunId },
      ]);
      expect(outcomes(t, merge)).toEqual([null]);
      expect(eventsOf(t, merge, 'task.rework')).toEqual([]);

      // From then on it waits: not started again and again to fail the same way.
      expect(engine.waitingForTarget(waiting)).toEqual(waitOn(broken));
      engine.kick();
      await delay(50);
      expect(store.getRun(merge.id).status).toBe('queued');
      expect(starts(t, merge)).toBe(1);
      expect(targetWaits(t, merge)).toHaveLength(1);

      // Fixed on main: it goes on, main's fix and the remote's commit merged in.
      fixMain(t.repoDir);
      expect(await engine.checkTargetHealth()).toEqual(['demo']);
      const after = await t.waitStatus(merge.id, 'waiting_approval');
      expect(starts(t, merge)).toBe(2);
      expect(outcomes(t, merge)).toEqual([null, 'passed']);
      expect(existsSync(join(after.worktreePath ?? '', 'broken'))).toBe(false);
      expect(existsSync(join(after.worktreePath ?? '', 'remote.txt'))).toBe(true);
    });
  });

  describe('a Run that fixes the target branch', () => {
    /** A queued Run of the repo that fixes its target branch, as the Master creates one. */
    const fixRun = (t: Harness, goal = '修复目标分支') =>
      t.master.engine.createRun({ repo: 'demo', template: 'dev', goal, fixesTarget: true });

    it('starts before the Runs waiting for main, reworks its own failing check without a recheck, and its merge has main found fixed at once', async () => {
      const log = join(tmpDir(), 'checks.log');
      const command = logged(log, CHECK);
      h = await rechecking({ verifyCommands: [command] });
      const t = h;
      const { engine, store } = t.master;
      const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      // Both queued before any starts: the other Run is ahead in the queue.
      engine.hold(true);
      const other = t.run('别的需求');
      const fix = fixRun(t);
      expect(fix.fixesTarget).toBe(true);
      expect(store.getRun(fix.id).fixesTarget).toBe(true);
      expect(eventsOf(t, fix, 'run.created')).toEqual([
        { repo: 'demo', template: 'dev', fixesTarget: true },
      ]);
      expect(engine.waitingForTarget(store.getRun(other.id))).toEqual(waitOn(broken));
      expect(engine.waitingForTarget(store.getRun(fix.id))).toBeNull();

      // The fixing Run's coder leaves main broken in its first attempt, and fixes it in its
      // second; the other Run's adds its feature.
      const attempts = new Map<string, number>();
      t.scripts.coder = (ctx) => {
        const { workdir } = ctx.input;
        if (workdir !== store.getRun(fix.id).worktreePath) {
          writeFile(join(workdir, 'feature.txt'), 'ok\n');
          return done();
        }
        const n = (attempts.get(workdir) ?? 0) + 1;
        attempts.set(workdir, n);
        if (n === 1) writeFile(join(workdir, 'notes.txt'), 'looked at it\n');
        else rmSync(join(workdir, 'broken'), { force: true });
        return done();
      };
      engine.hold(false);

      // It starts at once and never waits; the other Run waits for the fix.
      const waiting = await t.waitStatus(fix.id, 'waiting_approval');
      expect(targetWaits(t, fix)).toEqual([]);
      expect(statuses(t, fix)).toEqual(['running', 'waiting_approval']);
      expect(store.getRun(other.id).status).toBe('queued');
      expect(starts(t, other)).toBe(0);
      expect(targetWaits(t, other).map((e) => e.data)).toEqual([waitOn(broken)]);
      // Its own check failed as main fails it: sent back like any rework, not rechecked on
      // main, no breakage recorded again, and it did not go back to the queue to wait.
      expect(outcomes(t, fix)).toEqual(['rework', 'passed']);
      expect(eventsOf(t, fix, 'task.rework')).toHaveLength(1);
      expect(rechecksLogged(log)).toEqual([]);
      expect(brokenEvents(t)).toHaveLength(1);
      expect(fixedEvents(t)).toEqual([]);
      expect(health(t)).toMatchObject({ status: 'broken', commit: broken.data.commit });
      expect(existsSync(join(waiting.worktreePath ?? '', 'broken'))).toBe(false);

      // Merged: main is rechecked at once, not at the next check a minute later, found fixed,
      // and the Run waiting for it goes on with the fix.
      engine.approve(fix.id);
      await t.waitStatus(fix.id, 'completed');
      await waitFor(() => fixedEvents(t).length > 0, 'repo.target_fixed');
      const head = git(t.repoDir, 'rev-parse', 'main');
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        { repo: 'demo', commit: head, brokenAt: broken.ts, phase: 'verify', waiting: 1 },
      ]);
      expect(health(t)).toEqual({ status: 'ok' });
      const after = await t.waitStatus(other.id, 'waiting_approval');
      expect(after.baseCommit).toBe(head);
      expect(outcomes(t, other)).toEqual(['passed']);
      expect(targetWaits(t, other)).toHaveLength(1);
      expect(leftovers(t)).toEqual([]);
      // It fixed main itself: not taken for fixed another way.
      expect(store.getRun(fix.id).status).toBe('completed');
      expect(eventsOf(t, fix, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([]);
    });

    it('is cancelled, queued or running, once main is found fixed another way, before the Runs waiting for main go on', async () => {
      h = await rechecking({ verifyCommands: [CHECK], config: 'concurrency: { per_repo: 1 }\n' });
      const t = h;
      const { engine, store } = t.master;
      const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      // A coder on a worktree with main still broken works until stopped.
      t.scripts.coder = async (ctx) => {
        const { workdir } = ctx.input;
        if (existsSync(join(workdir, 'broken'))) {
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
          return done();
        }
        writeFile(join(workdir, 'feature.txt'), 'ok\n');
        return done();
      };
      const running = fixRun(t);
      await waitFor(() => t.fake.calls.length === 1, "the fixing Run's coder to start");
      const queued = fixRun(t, '再修一次');
      const other = t.run('别的需求');
      expect(store.getRun(running.id).status).toBe('running');
      expect(store.getRun(queued.id).status).toBe('queued');
      expect(targetWaits(t, other)).toHaveLength(1);

      // A human fixes main: both are cancelled as no longer needed, why recorded on each in the
      // transaction that cancelled it.
      const fixed = fixMain(t.repoDir);
      expect(await engine.checkTargetHealth()).toEqual(['demo']);
      const why = { repo: 'demo', reason: 'target_fixed', brokenAt: broken.ts, commit: fixed };
      for (const run of [running, queued]) {
        expect(store.getRun(run.id).status).toBe('cancelled');
        expect(eventsOf(t, run, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([why]);
        const events = store.listEvents(run.id);
        const at = events.findIndex(
          (e) => e.type === 'run.status' && e.data.status === 'cancelled',
        );
        expect(events[at + 1]?.type).toBe(TARGET_REPAIR_CANCELLED_EVENT);
      }
      expect(starts(t, queued)).toBe(0);
      expect(store.listRunTasks(running.id)[0]?.status).toBe('cancelled');
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        { repo: 'demo', commit: fixed, brokenAt: broken.ts, phase: 'verify', waiting: 1 },
      ]);

      // The Run waiting for main goes on from the fix; the cancelled ones stay so.
      const after = await t.waitStatus(other.id, 'waiting_approval');
      expect(after.baseCommit).toBe(fixed);
      expect(store.getRun(running.id).status).toBe('cancelled');
      expect(store.getRun(queued.id).status).toBe('cancelled');
      expect(starts(t, queued)).toBe(0);
    });

    it('is not cancelled when main was found fixed on a commit with its work in it', async () => {
      h = await rechecking({ verifyCommands: [CHECK] });
      const t = h;
      const { engine, store } = t.master;
      const broken = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      t.scripts.coder = (ctx) => {
        rmSync(join(ctx.input.workdir, 'broken'), { force: true });
        return done();
      };
      const fix = fixRun(t);
      const waiting = await t.waitStatus(fix.id, 'waiting_approval');
      expect(waiting.headCommit).not.toBe(waiting.baseCommit);

      // A human merges its branch into main by hand before approving its merge.
      git(t.repoDir, 'merge', '-q', '--ff-only', waiting.branch as string);
      const fixed = git(t.repoDir, 'rev-parse', 'HEAD');
      expect(fixed).toBe(waiting.headCommit);
      expect(await engine.checkTargetHealth()).toEqual(['demo']);
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        { repo: 'demo', commit: fixed, brokenAt: broken.ts, phase: 'verify', waiting: 0 },
      ]);
      expect(store.getRun(fix.id).status).toBe('waiting_approval');
      expect(eventsOf(t, fix, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([]);
      expect(
        await engine.cancelTargetRepair(fix.id, {
          repo: 'demo',
          brokenAt: broken.ts,
          commit: fixed,
        }),
      ).toBe(false);

      // Its merge goes through: nothing left to bring in.
      engine.approve(fix.id);
      await t.waitStatus(fix.id, 'completed');
      expect(eventsOf(t, fix, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([]);
    });

    it('is not cancelled while main is broken still, nor once broken again since', async () => {
      h = await rechecking({ verifyCommands: [CHECK] });
      const t = h;
      const { engine, store } = t.master;
      const first = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken\n'));
      engine.hold(true);
      const fix = fixRun(t);
      const fixedOn = git(t.repoDir, 'rev-parse', 'HEAD');
      // Still broken since it was created for it: needed.
      expect(
        await engine.cancelTargetRepair(fix.id, {
          repo: 'demo',
          brokenAt: first.ts,
          commit: fixedOn,
        }),
      ).toBe(false);
      expect(store.getRun(fix.id).status).toBe('queued');

      // Fixed, then broken again: the time broken it was created for is over, it is cancelled;
      // a Run created for the new one is not.
      const fixed = fixMain(t.repoDir);
      expect(await engine.checkTargetHealth()).toEqual(['demo']);
      expect(store.getRun(fix.id).status).toBe('cancelled');
      const again = recordBroken(t, commitOnMain(t.repoDir, 'broken', 'main is broken again\n'));
      const next = fixRun(t, '再修一次');
      expect(
        await engine.cancelTargetRepair(next.id, {
          repo: 'demo',
          brokenAt: again.ts,
          commit: fixed,
        }),
      ).toBe(false);
      expect(store.getRun(next.id).status).toBe('queued');
      // A Run that fixes nothing is never cancelled this way.
      const plain = t.run('别的需求');
      expect(
        await engine.cancelTargetRepair(plain.id, {
          repo: 'demo',
          brokenAt: first.ts,
          commit: fixed,
        }),
      ).toBe(false);
      expect(store.getRun(plain.id).status).toBe('queued');
    });

    it("starts before the repo's Runs ahead of it in the queue", async () => {
      h = await harness({ config: 'concurrency: { per_repo: 1 }\n' });
      const t = h;
      const { engine, store } = t.master;
      engine.hold(true);
      const a = t.run('第一个');
      const b = t.run('第二个');
      const fix = fixRun(t);
      engine.hold(false);

      // The only room of the repo goes to the fixing Run, the others keep their order.
      expect(store.getRun(fix.id).status).toBe('running');
      expect(store.getRun(a.id).status).toBe('queued');
      expect(store.getRun(b.id).status).toBe('queued');
      for (const run of [fix, a, b]) await t.waitStatus(run.id, 'waiting_approval');
      const started = (run: Run) =>
        store.listEvents(run.id).find((e) => e.type === 'run.status' && e.data.status === 'running')
          ?.id ?? Number.POSITIVE_INFINITY;
      expect(started(fix)).toBeLessThan(started(a));
      expect(started(a)).toBeLessThan(started(b));
    });

    it('fails as any Run when its own setup command fails, neither rechecked nor waiting', async () => {
      const log = join(tmpDir(), 'checks.log');
      const command = logged(log, CHECK);
      h = await rechecking({ setupCommands: [command] });
      const t = h;
      const { engine, store } = t.master;
      const head = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
      t.master.store.event(null, 'repo.target_broken', {
        repo: 'demo',
        commit: head,
        phase: 'setup',
        command,
        outputTail: 'main is broken\n',
      });
      const fix = fixRun(t);

      const failed = await t.waitStatus(fix.id, 'failed');
      expect(failed.error).toContain(command);
      expect(failed.baseCommit).toBe(head);
      expect(targetWaits(t, fix)).toEqual([]);
      expect(statuses(t, fix)).toEqual(['running', 'failed']);
      // Only the Run's own setup ran it: no recheck on main.
      await engine.targetChecksIdle();
      expect(rechecksLogged(log)).toEqual([]);
      expect(brokenEvents(t)).toHaveLength(1);
      expect(t.fake.calls).toEqual([]);
      expect(store.getRun(fix.id).fixesTarget).toBe(true);
    });
  });

  describe('end to end: found broken, the Runs waiting, fixed by its requirement, gone on', () => {
    type SourceName = 'github' | 'backlog';

    /**
     * The repo's requirements from `source`: auto-accept takes low risks, as the requirement to
     * fix main is (a small bug), and Runs merge without a human. The system channel is on, so
     * that what is notified shows.
     */
    const sourceConfig = (source: SourceName) => `
notify:
  system: true
${source}:
  repos:
    demo:
      template: dev
      auto_accept:
        max_risk: low
      auto_merge: true
`;

    /** The file a Run that does not fix main adds: its own, so that the Runs' merges never meet. */
    const featureOf = (run: Run) => `feature-${run.id}.txt`;

    /** A promise held until `open` is called. */
    const gate = () => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { opened, open };
    };

    /**
     * The coder of the Master `opened` gives once it is open: a restarted Master may start the
     * Run it had going before the harness is returned. In the Run that fixes main it waits for
     * `held`, then removes `broken`, unless stopped meanwhile; in any other Run it adds the Run's
     * file.
     */
    const coder =
      (opened: Promise<Harness>, held: Promise<void>): Script =>
      async (ctx) => {
        const { workdir } = ctx.input;
        const t = await opened;
        const run = t.master.store.listRuns().find((r) => r.worktreePath === workdir);
        if (!run) throw new Error(`no Run works in ${workdir}`);
        if (!run.fixesTarget) {
          writeFile(join(workdir, featureOf(run)), 'ok\n');
          return done();
        }
        const stopped = new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        await Promise.race([held, stopped]);
        if (!ctx.signal.aborted) rmSync(join(workdir, 'broken'), { force: true });
        return done();
      };

    /** The Run that fixes main, once there is one. */
    const fixOf = (t: Harness) => t.master.store.listRuns().find((r) => r.fixesTarget);
    const filed = (t: Harness) =>
      t.master.store.listEventsOfType('repo.target_repair_filed', '').map((e) => e.data);

    /** What the scenario does with the repo's source of requirements. */
    interface Source {
      /** Queues a requirement accepted by a human for each of `titles`: their Runs, in order. */
      queue(t: Harness, titles: string[]): Promise<Run[]>;
      /** Looks at the source as its timer would. */
      poll(t: Harness): Promise<void>;
      /**
       * Checks that the source has the requirements of the Runs at their first attempt, nothing
       * failed or to be redone, the one to fix main accepted without a human for the Run `fix`,
       * and no other.
       */
      expectRequirements(t: Harness, runs: Run[], fix: Run): void;
      /** Waits until the source has closed the requirements as done, if it closes them. */
      closed(t: Harness): Promise<void>;
    }

    /** The Run of the issue numbered `n`: its only one. */
    const issueRun = (t: Harness, n: number | undefined) => {
      const runs = t.master.store.listRuns().filter((r) => r.issue?.number === n);
      expect(runs).toHaveLength(1);
      return runs[0] as Run;
    };

    /** Issues on `gh`. */
    const github = (gh: FakeGitHub): Source => ({
      queue: async (t, titles) => {
        const issues = titles.map((title) =>
          gh.add({ title, body: `加一个文件：${title}`, labels: [LABELS.ready] }),
        );
        await t.master.issues.poll();
        return issues.map((issue) => issueRun(t, issue.number));
      },
      poll: async (t) => {
        await t.master.issues.sync();
        await t.master.issues.poll();
      },
      expectRequirements: (t, runs, fix) => {
        for (const run of runs) {
          const now = issueRun(t, run.issue?.number);
          expect(now.id).toBe(run.id);
          expect(now.issue).toMatchObject({ attempt: 1 });
          expect(now.issue?.redo).toBeUndefined();
          expect(now.issue?.earlier).toBeUndefined();
          expect(gh.get(now.issue?.number ?? 0).labels).not.toContain(LABELS.failed);
        }
        expect(fix.issue).toMatchObject({ auto: true, attempt: 1 });
        expect(issueRun(t, fix.issue?.number).id).toBe(fix.id);
        expect(gh.get(fix.issue?.number ?? 0).labels).toEqual(
          expect.arrayContaining([LABELS.proposal, LABELS.auto]),
        );
        expect(filed(t)).toEqual([
          expect.objectContaining({
            issue: expect.objectContaining({ number: fix.issue?.number }),
          }),
        ]);
        expect(gh.issues.size).toBe(runs.length + 1);
        expect(t.master.store.listRuns()).toHaveLength(runs.length + 1);
      },
      closed: async () => {
        await waitFor(
          () => [...gh.issues.values()].every((issue) => issue.state === 'closed'),
          'every issue to close',
        );
        for (const issue of gh.issues.values()) expect(issue.stateReason).toBe('completed');
      },
    });

    /** Proposals of the local backlog. */
    const backlog: Source = {
      queue: async (t, titles) =>
        titles.map((title) => {
          const p = t.master.backlog.write('demo', {
            title,
            what: `加一个文件：${title}`,
            acceptance: ['有这个文件'],
          });
          expect(p).toMatchObject({ status: 'accepted', attempt: 1 });
          return t.master.store.getRun(p.runId ?? '');
        }),
      poll: (t) => t.master.backlog.poll(),
      expectRequirements: (t, runs, fix) => {
        const proposals = t.master.store.listProposals({ repoId: t.repo.id });
        expect(proposals).toHaveLength(runs.length + 1);
        const first = { status: 'accepted', attempt: 1, failures: [], redo: null };
        for (const run of runs) {
          expect(proposals.find((p) => p.runId === run.id)).toMatchObject({
            ...first,
            targetRepair: null,
          });
        }
        const repair = proposals.find((p) => p.runId === fix.id);
        expect(repair).toMatchObject({ ...first, author: 'master', auto: true });
        expect(repair?.targetRepair).not.toBeNull();
        expect(filed(t)).toEqual([expect.objectContaining({ proposalId: repair?.id })]);
        expect(t.master.store.listRuns()).toHaveLength(runs.length + 1);
      },
      // Its proposals stay accepted, as expectRequirements checks.
      closed: async () => {},
    };

    /**
     * Two requirements of the repo are queued, then main breaks. The first Run's check fails, and
     * on main as well: main is recorded broken and told so; both Runs wait for it to be fixed,
     * their attempts kept; the requirement to fix it is filed, accepted without a human, and its
     * Run goes first. With `restart`, the Master restarts while they wait. The fix merged, main is
     * found fixed and told so, and both Runs go on from it to their merge.
     */
    const selfHeals = async (name: SourceName, restart: boolean) => {
      const gh = new FakeGitHub();
      const source = name === 'github' ? github(gh) : backlog;
      const sent: string[] = [];
      const told = () => sent.filter((title) => title.startsWith('目标分支'));
      /** A Master on `from`'s home and repo, else on new ones, the fix held until `held`. */
      const open = async (held: Promise<void>, from?: Harness) => {
        let ready = (_: Harness) => {};
        const opened = new Promise<Harness>((resolve) => {
          ready = resolve;
        });
        const t = await rechecking({
          config: sourceConfig(name),
          github: gh,
          verifyCommands: [CHECK],
          home: from?.home,
          repoDir: from?.repoDir,
          scripts: { coder: coder(opened, held), reviewer: () => review() },
          master: { notice: (title) => sent.push(title) },
        });
        ready(t);
        h = t;
        return t;
      };
      let fixing = gate();
      let t = await open(fixing.opened);

      // Both requirements are queued; then main breaks.
      t.master.engine.hold(true);
      const [a, b] = (await source.queue(t, ['加第一个文件', '加第二个文件'])) as [Run, Run];
      const brokenCommit = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
      t.master.engine.hold(false);

      await waitFor(
        () => targetWaits(t, a).length > 0 && targetWaits(t, b).length > 0,
        'both Runs to wait for main to be fixed',
      );
      await waitFor(() => {
        const fix = fixOf(t);
        return fix !== undefined && outcomes(t, fix).length === 1;
      }, "the fixing Run's coder to start");
      await t.master.engine.targetChecksIdle();
      await source.poll(t);
      const [broken] = brokenEvents(t);
      const since = broken?.ts;
      const fix = fixOf(t) as Run;

      /** Where things stand while main waits for its fix: the same across a restart. */
      const expectWaiting = (t: Harness) => {
        const { engine, store } = t.master;
        // Found broken once, by the Run's verify command rechecked on its base commit.
        expect(brokenEvents(t).map((e) => e.data)).toEqual([
          {
            repo: 'demo',
            commit: brokenCommit,
            phase: 'verify',
            command: CHECK,
            outputTail: 'main is broken\n',
          },
        ]);
        expect(health(t)).toMatchObject({ status: 'broken', commit: brokenCommit, since });
        expect(fixedEvents(t)).toEqual([]);
        // The first Run went back to the queue before its task, nothing failed or sent back; the
        // second never started. Each recorded its wait once.
        expect(store.getRun(a.id)).toMatchObject({
          status: 'queued',
          error: null,
          baseCommit: brokenCommit,
        });
        expect(starts(t, a)).toBe(1);
        expect(outcomes(t, a)).toEqual([null]);
        expect(codingTask(t, a)).toMatchObject({ status: 'pending', retries: 0 });
        expect(eventsOf(t, a, 'task.rework')).toEqual([]);
        expect(store.getRun(b.id)).toMatchObject({ status: 'queued', error: null });
        expect(starts(t, b)).toBe(0);
        expect(outcomes(t, b)).toEqual([]);
        for (const run of [a, b]) {
          expect(targetWaits(t, run)).toHaveLength(1);
          expect(engine.waitingForTarget(store.getRun(run.id))).toMatchObject({
            repo: 'demo',
            commit: brokenCommit,
            command: CHECK,
            since,
          });
        }
        // The requirement to fix it, filed once and accepted without a human: its Run is at work,
        // waiting for nothing.
        const now = fixOf(t);
        expect(now).toMatchObject({ id: fix.id, fixesTarget: true, status: 'running' });
        expect(targetWaits(t, fix)).toEqual([]);
        expect(filed(t)).toEqual([
          expect.objectContaining({
            repo: 'demo',
            brokenAt: since,
            commit: brokenCommit,
            phase: 'verify',
            command: CHECK,
            source: name,
            auto: true,
          }),
        ]);
        source.expectRequirements(t, [a, b], now as Run);
        // Told once that main broke, and nothing else of it yet.
        expect(told()).toEqual(['目标分支坏了：demo']);
      };
      expectWaiting(t);

      if (restart) {
        // The Master stops while they wait, the fixing Run's coder stopped mid-way, and starts
        // again: the fixing Run goes at it again first, the others wait on as they did.
        await t.close();
        h = undefined;
        fixing = gate();
        t = await open(fixing.opened, t);
        await waitFor(() => outcomes(t, fix).length === 2, "the fixing Run's coder to start again");
        await t.master.engine.targetChecksIdle();
        await source.poll(t);
        expectWaiting(t);
      }

      // The fix is merged: main is found fixed at once and told so, and both Runs go on from it.
      fixing.open();
      const { store } = t.master;
      await t.waitStatus(fix.id, 'completed');
      await waitFor(() => fixedEvents(t).length > 0, 'repo.target_fixed');
      for (const run of [a, b]) await t.waitStatus(run.id, 'completed');
      await t.master.engine.targetChecksIdle();
      await source.poll(t);

      const fixed = String(fixedEvents(t)[0]?.data.commit);
      expect(fixedEvents(t).map((e) => e.data)).toEqual([
        { repo: 'demo', commit: fixed, brokenAt: since, phase: 'verify', waiting: 2 },
      ]);
      expect(brokenEvents(t)).toHaveLength(1);
      expect(health(t)).toEqual({ status: 'ok' });
      // Fixed by the fixing Run's merge, before either Run's work: nothing cancelled or closed as
      // no longer needed.
      const filesOn = (commit: string) =>
        git(t.repoDir, 'ls-tree', '--name-only', commit).split('\n');
      expect(filesOn(fixed)).not.toContain('broken');
      expect(filesOn(fixed)).not.toContain(featureOf(a));
      expect(filesOn(fixed)).not.toContain(featureOf(b));
      expect(git(t.repoDir, 'merge-base', brokenCommit, fixed)).toBe(brokenCommit);
      expect(store.listEventsOfType(TARGET_REPAIR_CANCELLED_EVENT, '')).toEqual([]);
      expect(store.listEventsOfType(TARGET_REPAIR_CLOSED_EVENT, '')).toEqual([]);
      expect(outcomes(t, fix).at(-1)).toBe('passed');

      // The first Run went on from the task it waited before, the fix merged in first; the second
      // started from main fixed. Neither spent a rework, and both merged.
      expect(eventsOf(t, a, 'merge.synced')[0]).toEqual({
        target: 'main',
        targetHead: fixed,
        taskId: codingTask(t, a).id,
      });
      expect(outcomes(t, a)).toEqual([null, 'passed']);
      expect(codingTask(t, a)).toMatchObject({ status: 'passed', retries: 0 });
      expect(starts(t, a)).toBe(2);
      expect(outcomes(t, b)).toEqual(['passed']);
      expect(codingTask(t, b)).toMatchObject({ status: 'passed', retries: 0 });
      expect(starts(t, b)).toBe(1);
      const bBase = store.getRun(b.id).baseCommit ?? '';
      expect(git(t.repoDir, 'merge-base', fixed, bBase)).toBe(fixed);
      for (const run of [a, b]) {
        expect(store.getRun(run.id).error).toBeNull();
        expect(statuses(t, run)).not.toContain('failed');
        expect(targetWaits(t, run)).toHaveLength(1);
      }
      const onMain = filesOn('main');
      expect(onMain).toEqual(expect.arrayContaining([featureOf(a), featureOf(b)]));
      expect(onMain).not.toContain('broken');

      // The requirements: each got through at its first attempt, the one to fix main filed once.
      expect(filed(t)).toHaveLength(1);
      source.expectRequirements(t, [a, b], store.getRun(fix.id));
      await source.closed(t);
      // Told once each way, across a restart too.
      expect(told()).toEqual(['目标分支坏了：demo', '目标分支又好了：demo']);
      expect(leftovers(t)).toEqual([]);
    };

    describe.each(['github', 'backlog'] as const)('with requirements from %s', (name) => {
      it('heals itself: the Runs wait, the requirement to fix main is filed and fixes it, they go on, each way told once', () =>
        selfHeals(name, false));

      it('heals itself all the same when the Master restarts while the Runs wait', () =>
        selfHeals(name, true));
    });

    describe.each(['github', 'gitlab', 'gitea'] as const)('broken by its CI on %s', (platform) => {
      const hostName = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea' }[platform];
      /**
       * demo's requirements from `platform`: its target branch pushed there (deliver: push), the CI
       * of the commit it points at followed as the branch's health (watch_ci), auto-accept taking
       * low risks, Runs merging without a human, and the system channel on, so that what is
       * notified shows.
       */
      const config = `
notify:
  system: true
${platform}:
${platform === 'gitea' ? '  url: https://gitea.example.com\n' : ''}  repos:
    demo:
${platform === 'gitlab' ? '      issues_repo: grp/sub/demo\n' : ''}${platform === 'gitea' ? '      issues_repo: org/demo\n' : ''}      template: dev
      push: true
      deliver: push
      watch_ci: true
      auto_accept:
        max_risk: low
      auto_merge: true
`;
      type CiState = 'passed' | 'failed' | 'running';
      /** How each check of a commit stands, by its name. */
      type Ci = readonly (readonly [string, CiState])[];
      /**
       * A check as a commit status on Gitea: set by Gitea Actions for its job of the name, linked
       * relative to the Gitea's address, as Gitea Actions links it.
       */
      const giteaStatus = ([name, state]: readonly [string, CiState], i: number) => ({
        id: i + 1,
        status: { passed: 'success', failed: 'failure', running: 'pending' }[state],
        context: name,
        target_url: `/org/demo/actions/runs/7/jobs/${name === 'lint' ? 21 : 22}`,
      });
      /** A CI check of the commit, as the platform words and links it. */
      const check = (name: string, state: CiState): HostCheck => {
        if (platform === 'gitea') {
          const at = { url: 'https://gitea.example.com', repo: 'org/demo', sha: 'c0ffee' };
          const [made] = giteaChecks([giteaStatus([name, state], 0)], at);
          if (!made) throw new Error(`no check of ${name}`);
          return made;
        }
        const words =
          platform === 'github'
            ? { passed: 'SUCCESS', failed: 'FAILURE' }
            : { passed: 'success', failed: 'failed' };
        return {
          name,
          done: state !== 'running',
          failed: state === 'failed',
          conclusion: state === 'running' ? null : words[state],
          url:
            platform === 'github'
              ? `https://github.com/me/demo/actions/runs/${name}`
              : `https://gitlab.com/grp/sub/demo/-/jobs/${name}`,
        };
      };
      /** The commit's CI on the platform: on Gitea its commit statuses, else its checks. */
      const setCi = (host: FakeGitHub, sha: string, ci: Ci) => {
        if (host instanceof FakeGitea) host.setCommitStatuses(sha, ci.map(giteaStatus));
        else
          host.setCommitChecks(
            sha,
            ci.map(([name, state]) => check(name, state)),
          );
      };
      const red: Ci = [
        ['lint', 'passed'],
        ['test', 'failed'],
      ];
      const green: Ci = [
        ['lint', 'passed'],
        ['test', 'passed'],
      ];
      /** The failed check as the records, the waits and the notices link it. */
      const { name, url, conclusion } = check('test', 'failed');
      const failedCheck = { name, url, conclusion };
      /** What CI wrote in the failed check's log, and the end of it the records keep. */
      const LOG = '> npm test\nFAIL test/main.test.ts\nmain must not have the file broken\n';
      const outputTail = `test: ${failedCheck.conclusion} ${failedCheck.url}\n${LOG.trimEnd()}`;
      /** What the platform's CI recorded of the target branch, oldest first. */
      const ciRecorded = (t: Harness) =>
        t.master.store
          .listGlobalEventsOfType('repo.target_ci')
          .map((e) => [e.data.commit, e.data.state]);

      /**
       * A Master whose repo's requirements come from a fake `platform`, the fixing Run's coder held
       * until `fixing` opens. One requirement is queued, accepted by a human; then a commit lands
       * on main that its CI on the platform fails, though no command on this machine does (its
       * verify command passes); a second requirement is taken while it is red. Returns once both
       * Runs wait for main to be fixed and the Run of the requirement filed to fix it is at work.
       */
      const brokenByCi = async () => {
        const host =
          platform === 'github'
            ? new FakeGitHub()
            : platform === 'gitlab'
              ? new FakeGitLab()
              : new FakeGitea();
        const sent: string[] = [];
        const told = () => sent.filter((title) => title.startsWith('目标分支'));
        let ready = (_: Harness) => {};
        const opened = new Promise<Harness>((resolve) => {
          ready = resolve;
        });
        const fixing = gate();
        const t = await rechecking({
          config,
          ...{ [platform]: host },
          verifyCommands: ['true'],
          scripts: { coder: coder(opened, fixing.opened), reviewer: () => review() },
          master: { notice: (title) => sent.push(title) },
        });
        ready(t);
        h = t;
        const bridge = {
          github: t.master.issues,
          gitlab: t.master.gitlabIssues,
          gitea: t.master.giteaIssues,
        }[platform];
        /** Looks at the platform as the bridge's timer would. */
        const poll = async () => {
          await bridge.sync();
          await bridge.poll();
        };
        const take = async (title: string) => {
          const issue = host.add({ title, body: `加一个文件：${title}`, labels: [LABELS.ready] });
          await poll();
          return issueRun(t, issue.number);
        };

        // The first requirement is queued; then main gets a commit its CI fails.
        t.master.engine.hold(true);
        const a = await take('加第一个文件');
        const brokenCommit = commitOnMain(t.repoDir, 'broken', 'main is broken\n');
        setCi(host, brokenCommit, red);
        host.setCheckLog('test', LOG);
        await poll();
        expect(host.pushes.at(-1)).toBe(brokenCommit);
        await waitFor(() => fixOf(t) !== undefined, 'the Run of the issue to fix main');
        t.master.engine.hold(false);
        const fix = fixOf(t) as Run;
        await waitFor(() => targetWaits(t, a).length > 0, 'the first Run to wait for main');
        await waitFor(() => outcomes(t, fix).length === 1, "the fixing Run's coder to start");
        // Another requirement taken while it is red waits too.
        const b = await take('加第二个文件');
        await waitFor(() => targetWaits(t, b).length > 0, 'the second Run to wait for main');
        await t.master.engine.targetChecksIdle();

        const [broken] = brokenEvents(t);
        const since = broken?.ts as string;
        const { engine, store } = t.master;
        // Found broken once, by the platform's CI: its failed check, linked, and its log's end.
        expect(brokenEvents(t).map((e) => e.data)).toEqual([
          {
            repo: 'demo',
            commit: brokenCommit,
            phase: 'ci',
            command: 'test',
            outputTail,
            platform,
            checks: [failedCheck],
          },
        ]);
        expect(ciRecorded(t).at(-1)).toEqual([brokenCommit, 'failed']);
        expect(health(t)).toMatchObject({
          status: 'broken',
          commit: brokenCommit,
          phase: 'ci',
          since,
        });
        expect(fixedEvents(t)).toEqual([]);
        // Neither Run started: each waits for the fix in the queue, its wait recorded once with
        // the platform and the failed check.
        const wait = {
          repo: 'demo',
          commit: brokenCommit,
          phase: 'ci',
          command: 'test',
          since,
          platform,
          checks: [failedCheck],
        };
        for (const run of [a, b]) {
          expect(store.getRun(run.id)).toMatchObject({ status: 'queued', error: null });
          expect(starts(t, run)).toBe(0);
          expect(outcomes(t, run)).toEqual([]);
          expect(targetWaits(t, run).map((e) => e.data)).toEqual([wait]);
          expect(engine.waitingForTarget(store.getRun(run.id))).toEqual(wait);
        }
        // The issue to fix it, filed once and accepted without a human: its Run is at work, waiting
        // for nothing, and is told what the CI said.
        expect(store.getRun(fix.id)).toMatchObject({ fixesTarget: true, status: 'running' });
        expect(fix.issue).toMatchObject({ auto: true, attempt: 1 });
        expect(targetWaits(t, fix)).toEqual([]);
        const repair = host.get(fix.issue?.number ?? 0);
        expect(filed(t)).toEqual([
          {
            repo: 'demo',
            brokenAt: since,
            commit: brokenCommit,
            phase: 'ci',
            command: 'test',
            source: platform,
            issue: { number: repair.number, url: repair.url },
            auto: true,
            platform,
            checks: [failedCheck],
          },
        ]);
        expect(repair.labels).toEqual(expect.arrayContaining([LABELS.proposal, LABELS.auto]));
        expect(repair.title).toBe(`修复目标分支：CI 在 ${brokenCommit.slice(0, 8)} 上失败（test）`);
        expect(parseTargetRepair(repair.body)).toEqual({ brokenAt: since, commit: brokenCommit });
        expect(repair.body).toContain(codeBlock(outputTail));
        expect(repair.body).toContain(`这是 ${hostName} 上跑的 CI 失败了`);
        expect(host.issues.size).toBe(3);
        expect(store.listRuns()).toHaveLength(3);
        // Told once that main's CI failed; the issue accepted at once asks nothing of a human.
        expect(told()).toEqual([`目标分支在 ${hostName} 上的 CI 没通过：demo`]);
        // In English too: the platform named, its failed check linked, no Chinese left.
        setLang('en');
        try {
          const notice = broken ? noticeFor(broken, undefined) : null;
          expect(notice?.title).toBe(`Target branch CI failed on ${hostName}: demo`);
          expect(notice?.body).toContain(
            `The CI on ${hostName} failed for the target branch of demo: test (commit ${brokenCommit.slice(0, 8)}).`,
          );
          expect(notice?.body).toContain(
            `See the failed checks on ${hostName}: test (${failedCheck.url}).`,
          );
          expect(`${notice?.title}\n${notice?.body}`).not.toMatch(/[一-鿿]/);
        } finally {
          setLang('zh');
        }
        const [filedEvent] = store.listEventsOfType('repo.target_repair_filed', '');
        expect(filedEvent && noticeFor(filedEvent, undefined)).toBeNull();
        return { t, host, poll, fixing, told, a, b, fix, repair, brokenCommit, since };
      };

      it('heals itself: the Runs wait, the issue to fix main is filed and its Run merged and pushed, the CI passes on it, they go on, each way told once', async () => {
        const { t, host, poll, fixing, told, a, b, fix, repair, brokenCommit, since } =
          await brokenByCi();
        const { store } = t.master;

        // The fix is merged and pushed; the platform's CI has yet to pass on it: main is broken
        // still, and the Runs wait on.
        fixing.open();
        await t.waitStatus(fix.id, 'completed');
        await poll();
        const fixed = git(t.repoDir, 'rev-parse', 'main');
        expect(fixed).not.toBe(brokenCommit);
        expect(host.pushes.at(-1)).toBe(fixed);
        setCi(host, fixed, [
          ['lint', 'passed'],
          ['test', 'running'],
        ]);
        await poll();
        expect(ciRecorded(t).at(-1)).toEqual([fixed, 'pending']);
        expect(fixedEvents(t)).toEqual([]);
        expect(health(t)).toMatchObject({ status: 'broken', commit: brokenCommit, since });
        for (const run of [a, b]) {
          expect(store.getRun(run.id).status).toBe('queued');
          expect(starts(t, run)).toBe(0);
        }
        // Its issue is closed as done, by its Run that merged and pushed the fix.
        await waitFor(() => host.get(repair.number).state === 'closed', 'the issue to fix main');
        expect(host.get(repair.number).stateReason).toBe('completed');

        // The CI passes on it: main is found fixed and told so, and both Runs go on from it.
        setCi(host, fixed, green);
        await poll();
        expect(fixedEvents(t).map((e) => e.data)).toEqual([
          { repo: 'demo', commit: fixed, brokenAt: since, phase: 'ci', platform, waiting: 2 },
        ]);
        expect(health(t)).toEqual({ status: 'ok' });
        for (const run of [a, b]) await t.waitStatus(run.id, 'completed');
        await t.master.engine.targetChecksIdle();
        await poll();

        expect(brokenEvents(t)).toHaveLength(1);
        expect(fixedEvents(t)).toHaveLength(1);
        expect(ciRecorded(t).at(-1)).toEqual([git(t.repoDir, 'rev-parse', 'main'), 'none']);
        // Fixed by the fixing Run's merge, before either Run's work: nothing cancelled or closed
        // as no longer needed.
        const filesOn = (commit: string) =>
          git(t.repoDir, 'ls-tree', '--name-only', commit).split('\n');
        expect(filesOn(fixed)).not.toContain('broken');
        expect(filesOn(fixed)).not.toContain(featureOf(a));
        expect(filesOn(fixed)).not.toContain(featureOf(b));
        expect(git(t.repoDir, 'merge-base', brokenCommit, fixed)).toBe(brokenCommit);
        expect(store.listEventsOfType(TARGET_REPAIR_CANCELLED_EVENT, '')).toEqual([]);
        expect(store.listEventsOfType(TARGET_REPAIR_CLOSED_EVENT, '')).toEqual([]);
        expect(outcomes(t, fix)).toEqual(['passed']);
        // Both started from main fixed, neither spending a rework, and merged.
        for (const run of [a, b]) {
          const now = store.getRun(run.id);
          expect(now.error).toBeNull();
          expect(git(t.repoDir, 'merge-base', fixed, now.baseCommit ?? '')).toBe(fixed);
          expect(starts(t, run)).toBe(1);
          expect(outcomes(t, run)).toEqual(['passed']);
          expect(codingTask(t, run)).toMatchObject({ status: 'passed', retries: 0 });
          expect(statuses(t, run)).not.toContain('failed');
          expect(targetWaits(t, run)).toHaveLength(1);
        }
        const onMain = filesOn('main');
        expect(onMain).toEqual(expect.arrayContaining([featureOf(a), featureOf(b)]));
        expect(onMain).not.toContain('broken');
        expect(host.pushes.at(-1)).toBe(git(t.repoDir, 'rev-parse', 'main'));

        // Every issue got through at its first attempt and is closed as done, the one to fix main
        // filed once.
        await waitFor(
          () => [...host.issues.values()].every((issue) => issue.state === 'closed'),
          'every issue to close',
        );
        for (const issue of host.issues.values()) expect(issue.stateReason).toBe('completed');
        for (const run of [a, b, fix]) {
          expect(store.listRuns().filter((r) => r.issue?.number === run.issue?.number)).toEqual([
            expect.objectContaining({ id: run.id, issue: expect.objectContaining({ attempt: 1 }) }),
          ]);
        }
        expect(filed(t)).toHaveLength(1);
        expect(host.issues.size).toBe(3);
        expect(store.listRuns()).toHaveLength(3);
        // Told once each way.
        expect(told()).toEqual([
          `目标分支在 ${hostName} 上的 CI 没通过：demo`,
          '目标分支又好了：demo',
        ]);
        expect(leftovers(t)).toEqual([]);
      });

      it('cancels the fixing Run and closes its issue when a human pushes a fix that the CI passes, and the Runs go on', async () => {
        const { t, host, poll, told, a, b, fix, repair, brokenCommit, since } = await brokenByCi();
        const { store } = t.master;

        // A human pushes a fix to the platform themselves, which its CI passes, while the fixing
        // Run is still at work.
        git(t.repoDir, 'checkout', '-q', '-b', 'hotfix');
        git(t.repoDir, 'rm', '-q', 'broken');
        git(t.repoDir, 'commit', '-q', '-m', 'fix the CI');
        const fixed = git(t.repoDir, 'rev-parse', 'HEAD');
        git(t.repoDir, 'checkout', '-q', 'main');
        host.remoteHead = fixed;
        setCi(host, fixed, green);
        await poll();

        // Pulled, and found fixed by the CI on it: the fixing Run, no longer needed, is cancelled
        // before the Runs waiting go on.
        expect(git(t.repoDir, 'rev-parse', 'main')).toBe(fixed);
        expect(ciRecorded(t).at(-1)).toEqual([fixed, 'passed']);
        expect(fixedEvents(t).map((e) => e.data)).toEqual([
          { repo: 'demo', commit: fixed, brokenAt: since, phase: 'ci', platform, waiting: 2 },
        ]);
        expect(health(t)).toEqual({ status: 'ok' });
        expect(store.getRun(fix.id).status).toBe('cancelled');
        expect(eventsOf(t, fix, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([
          { repo: 'demo', reason: 'target_fixed', brokenAt: since, commit: fixed },
        ]);

        // Its issue is closed as no longer needed, saying so and that its Run was cancelled.
        await waitFor(() => host.get(repair.number).state === 'closed', 'the issue to fix main');
        expect(host.get(repair.number).stateReason).toBe('not_planned');
        const said = host.get(repair.number).comments.at(-1) ?? '';
        expect(said).toContain(`已经在提交 \`${fixed.slice(0, 8)}\` 上修好了`);
        expect(said).toContain(`它的 Run \`${fix.id}\` 已取消`);
        const closed = store.listEventsOfType(TARGET_REPAIR_CLOSED_EVENT, '');
        expect(closed.map((e) => e.data)).toEqual([
          expect.objectContaining({
            repo: 'demo',
            brokenAt: since,
            commit: fixed,
            issue: { number: repair.number, url: repair.url },
            runId: fix.id,
          }),
        ]);

        // Both Runs start from the human's fix and merge.
        for (const run of [a, b]) await t.waitStatus(run.id, 'completed');
        await t.master.engine.targetChecksIdle();
        await poll();
        for (const run of [a, b]) {
          const now = store.getRun(run.id);
          expect(now.error).toBeNull();
          expect(git(t.repoDir, 'merge-base', fixed, now.baseCommit ?? '')).toBe(fixed);
          expect(starts(t, run)).toBe(1);
          expect(outcomes(t, run)).toEqual(['passed']);
          expect(targetWaits(t, run)).toHaveLength(1);
        }
        const onMain = git(t.repoDir, 'ls-tree', '--name-only', 'main').split('\n');
        expect(onMain).toEqual(expect.arrayContaining([featureOf(a), featureOf(b)]));
        expect(onMain).not.toContain('broken');
        expect(git(t.repoDir, 'merge-base', brokenCommit, 'main')).toBe(brokenCommit);
        expect(host.pushes.at(-1)).toBe(git(t.repoDir, 'rev-parse', 'main'));
        for (const run of [a, b]) {
          await waitFor(
            () => host.get(run.issue?.number ?? 0).state === 'closed',
            "the Run's issue to close",
          );
          expect(host.get(run.issue?.number ?? 0).stateReason).toBe('completed');
        }
        // Found broken and fixed once each, nothing filed again, and told once each way: closing
        // the issue no longer needed tells nobody more.
        expect(brokenEvents(t)).toHaveLength(1);
        expect(fixedEvents(t)).toHaveLength(1);
        expect(filed(t)).toHaveLength(1);
        expect(store.listRuns()).toHaveLength(3);
        expect(told()).toEqual([
          `目标分支在 ${hostName} 上的 CI 没通过：demo`,
          '目标分支又好了：demo',
        ]);
        expect(closed[0] && noticeFor(closed[0], undefined)).toBeNull();
        expect(leftovers(t)).toEqual([]);
      });
    });
  });
});

describe('engine: a disk low on room', () => {
  const NO_GATE = { stages: { merge: { gate: false } } };
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** The Run's `run.waiting_disk` events. */
  const diskWaits = (t: Harness, run: Run) =>
    t.master.store.listEvents(run.id).filter((e) => e.type === DISK_WAIT_EVENT);
  const status = (t: Harness, run: Run) => t.master.store.getRun(run.id).status;
  /** A Master whose disks are looked at only when the test asks, with the probe it gave. */
  const withDisks = async (config?: string) => {
    const disks = fakeDiskProbe();
    h = await harness({ config, master: { diskProbe: disks.probe } });
    return { t: h, disks };
  };
  /** The disk has `freeBytes` left, and the Master looks at it. */
  const look = async (t: Harness, disks: ReturnType<typeof fakeDiskProbe>, freeBytes: number) => {
    disks.room(freeBytes);
    await t.master.diskWatch.check();
  };

  it('reads the disks once for a list of queued Runs, and goes by the disks it is given', async () => {
    const { t, disks } = await withDisks();
    await look(t, disks, GiB);
    const runs = [1, 2, 3].map((n) =>
      t.master.engine.createRun({
        repo: 'demo',
        template: 'dev',
        goal: `添加 feature-${n}.txt`,
        overrides: NO_GATE,
      }),
    );
    await delay(30);
    const reads = vi.spyOn(t.master.store, 'listGlobalEventsOfType');
    const list = (await (await t.master.app.request('/api/runs')).json()) as RunSummary[];
    expect(list.map((r) => r.waitingForDisk?.key)).toEqual(runs.map(() => t.home));
    // One read of each of the two events for the whole list, not one per Run and wait.
    const diskReads = reads.mock.calls.filter(([type]) =>
      (DISK_HEALTH_EVENTS as readonly string[]).includes(type),
    );
    expect(diskReads).toHaveLength(DISK_HEALTH_EVENTS.length);
    reads.mockRestore();

    const [first] = runs;
    if (!first) throw new Error('no Run');
    const queued = t.master.store.getRun(first.id);
    expect(t.master.engine.queueWaits(queued)).toEqual({
      rateLimited: null,
      waitingForDisk: expect.objectContaining({ key: t.home, disks: 1 }),
      waitingForTarget: null,
      waitingForConflict: null,
      waitingForMaxRuns: false,
    });
    expect(t.master.engine.queueWaits(queued, []).waitingForDisk).toBeNull();
    // Nothing holds a Run that is not queued.
    expect(t.master.engine.queueWaits({ ...queued, status: 'paused' })).toEqual({
      rateLimited: null,
      waitingForDisk: null,
      waitingForTarget: null,
      waitingForConflict: null,
      waitingForMaxRuns: false,
    });
  });

  it('keeps a Run queued while a disk is low, records the wait once, starts it once there is room', async () => {
    const { t, disks } = await withDisks();
    // The fake agents answer at once, so their executions could all end within the millisecond
    // they began in, and the agents' time be none; the coder takes a moment, as any agent does.
    const coder = t.scripts.coder;
    if (!coder) throw new Error('no coder script');
    t.scripts.coder = async (ctx) => {
      await delay(5);
      return coder(ctx);
    };
    await look(t, disks, GiB);
    const [low] = t.master.store.listGlobalEventsOfType(DISK_LOW_EVENT);
    if (!low) throw new Error('the disk was not recorded low');

    const run = t.master.engine.createRun({
      repo: 'demo',
      template: 'dev',
      goal: '添加 feature.txt',
      overrides: NO_GATE,
    });
    // Created and kicked: passed by, its wait recorded at once.
    expect(status(t, run)).toBe('queued');
    expect(diskWaits(t, run).map((e) => e.data)).toEqual([
      {
        key: t.home,
        path: t.home,
        freeBytes: GiB,
        totalBytes: 500 * GiB,
        lowBytes: DISK_LOW_FREE_BYTES,
        okBytes: DISK_OK_FREE_BYTES,
        since: low.ts,
        disks: 1,
      },
    ]);
    expect(t.master.engine.waitingForDisk(t.master.store.getRun(run.id))).toEqual(
      diskWaits(t, run)[0]?.data,
    );
    // Kicked again and again, and looked at again between the marks: still queued, the wait
    // recorded no second time, no agent started.
    t.master.engine.kick();
    t.master.engine.kick();
    await look(t, disks, 3 * GiB);
    await delay(30);
    expect(status(t, run)).toBe('queued');
    expect(diskWaits(t, run)).toHaveLength(1);
    expect(t.fake.calls).toHaveLength(0);
    const queued = t.master.store.getRun(run.id);
    expect(t.master.engine.waitingForTarget(queued)).toBeNull();
    expect(t.master.engine.waitingForMaxRuns(queued)).toBe(false);
    expect(t.master.engine.waitingForConflict(queued)).toBeNull();
    // The API says so too, the Run's page and the list on the Home page alike.
    const detail = (await (await t.master.app.request(`/api/runs/${run.id}`)).json()) as RunDetail;
    expect(detail.waitingForDisk).toMatchObject({ key: t.home, freeBytes: GiB, disks: 1 });
    const list = (await (await t.master.app.request('/api/runs')).json()) as RunSummary[];
    expect(list.find((r) => r.id === run.id)?.waitingForDisk).toMatchObject({ key: t.home });

    // Room enough again: recording it starts the Run, which completes.
    await look(t, disks, 10 * GiB);
    const [ok] = t.master.store.listGlobalEventsOfType(DISK_OK_EVENT);
    if (!ok) throw new Error('the disk was not recorded fine again');
    await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(diskWaits(t, run)).toHaveLength(1);
    expect(t.master.engine.waitingForDisk(t.master.store.getRun(run.id))).toBeNull();

    // Its time from the wait until the disk had room is the wait for disk space, apart from the
    // queue and the agents.
    const finished = t.master.store.getRun(run.id);
    const times = storedRunTimes(t.master.store, finished);
    const [waited] = diskWaits(t, run);
    const started = t.master.store
      .listEvents(run.id)
      .find((e) => e.type === 'run.status' && e.data.status === 'running');
    if (!waited || !started) throw new Error('no wait or no start');
    const ms = (from: string, to: string) => Date.parse(to) - Date.parse(from);
    expect(times.diskWaitMs).toBe(ms(waited.ts, ok.ts));
    expect(times.diskWaitMs).toBeGreaterThan(0);
    expect(times.queuedMs).toBe(ms(finished.createdAt, waited.ts) + ms(ok.ts, started.ts));
    expect(times.agentMs).toBeGreaterThan(0);
    expect(times.targetWaitMs).toBe(0);
  });

  it('lets an executing Run finish, while the Runs queued behind it wait for room', async () => {
    const { t, disks } = await withDisks();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      await released;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(join(ctx.input.workdir, `${basename(ctx.input.workdir)}.txt`), 'ok\n');
      return done();
    };
    const create = () =>
      t.master.engine.createRun({
        repo: 'demo',
        template: 'dev',
        goal: '添加 feature.txt',
        overrides: NO_GATE,
      });
    const first = create();
    await waitFor(() => t.fake.calls.length === 1, 'the first coder to start');
    // Queued behind the first, which has the repo's one place.
    const second = create();
    expect(status(t, second)).toBe('queued');
    expect(diskWaits(t, second)).toEqual([]);

    // Found low: the queued Run records its wait at once; the executing one goes on.
    await look(t, disks, GiB);
    expect(diskWaits(t, second)).toHaveLength(1);
    expect(diskWaits(t, first)).toEqual([]);
    expect(status(t, first)).toBe('running');
    release();
    await t.waitStatus(first.id, 'completed');
    // Its place free, the second still waits, recording nothing more.
    await delay(30);
    expect(status(t, second)).toBe('queued');
    expect(diskWaits(t, second)).toHaveLength(1);
    expect(t.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(1);

    await look(t, disks, 10 * GiB);
    await t.waitStatus(second.id, 'completed');
    expect(diskWaits(t, second)).toHaveLength(1);
  });

  it('holds the queue across a restart, as the disk events left it', async () => {
    const { t, disks } = await withDisks();
    await look(t, disks, GiB);
    const run = t.master.engine.createRun({
      repo: 'demo',
      template: 'dev',
      goal: '添加 feature.txt',
      overrides: NO_GATE,
    });
    expect(diskWaits(t, run)).toHaveLength(1);
    await t.close();
    h = undefined;

    // The new Master's own first look finds the disk still low: it records nothing new, and
    // neither starts the Run nor records its wait a second time.
    const again = fakeDiskProbe();
    again.room(GiB);
    h = await harness({ home: t.home, repoDir: t.repoDir, master: { diskProbe: again.probe } });
    const restarted = h;
    await restarted.master.diskWatch.check();
    restarted.master.engine.kick();
    await delay(30);
    expect(restarted.master.store.getRun(run.id).status).toBe('queued');
    expect(diskWaits(restarted, run)).toHaveLength(1);
    expect(restarted.master.store.listGlobalEventsOfType(DISK_LOW_EVENT)).toHaveLength(1);

    await look(restarted, again, 10 * GiB);
    await restarted.waitStatus(run.id, 'completed');
  });
});

describe('engine: out of disk space', () => {
  const NO_GATE = { stages: { merge: { gate: false } } };
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  afterEach(() => setLang('zh'));
  /** The Run's events of `type`. */
  const events = (t: Harness, run: Run, type: string) =>
    t.master.store.listEvents(run.id).filter((e) => e.type === type);
  /** Whether the Run ever ended as failed, by its status events. */
  const everFailed = (t: Harness, run: Run) =>
    events(t, run, 'run.status').some((e) => e.data.status === 'failed');
  /**
   * A setup command that says the disk is full and fails the first `times` times it runs, and
   * passes after: it counts its runs in a file of its own.
   */
  const fullDiskSetup = (times: number) => {
    const count = join(tmpDir('ares1-enospc-'), 'runs');
    return `n=$(cat ${count} 2>/dev/null || echo 0); echo $((n + 1)) > ${count}; if [ "$n" -lt ${times} ]; then echo 'write error: No space left on device' >&2; exit 1; fi`;
  };

  it('sends a Run whose setup found the disk full back to the queue, waits for room, then goes on', async () => {
    const gh = new FakeGitHub();
    const disks = fakeDiskProbe();
    h = await harness({
      config: 'github:\n  repos:\n    demo:\n      template: dev\n',
      github: gh,
      workflow: TEST_WORKFLOW_YAML.replace('gate: true', 'gate: false'),
      setupCommands: [fullDiskSetup(1)],
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const { store, engine, diskWatch } = t.master;
    // Low already, but not looked at since the Master started: the failure has the disks looked
    // at, which records the disk low.
    disks.room(GiB);
    gh.add({ title: '添加 feature.txt', body: '写 feature.txt', labels: [LABELS.ready] });
    await t.master.issues.poll();
    const [run] = store.listRuns();
    if (!run) throw new Error('no Run for #1');
    expect(run.issue).toMatchObject({ number: 1, attempt: 1 });
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    const [low] = store.listGlobalEventsOfType(DISK_LOW_EVENT);
    if (!low) throw new Error('the disk was not recorded low');
    const queued = await t.waitStatus(run.id, 'queued');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      {
        key: t.home,
        path: t.home,
        freeBytes: GiB,
        totalBytes: 500 * GiB,
        lowBytes: DISK_LOW_FREE_BYTES,
        okBytes: DISK_OK_FREE_BYTES,
        since: low.ts,
        disks: 1,
        reason: 'enospc',
        step: 'setup',
      },
    ]);
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    // Neither failed nor kept a worktree: the one it made is gone, to be made again.
    expect(everFailed(t, run)).toBe(false);
    expect(queued).toMatchObject({
      worktreePath: null,
      branch: null,
      baseCommit: null,
      headCommit: null,
      blocked: null,
    });
    const [created] = events(t, run, 'workspace.created');
    if (!created) throw new Error('no worktree was made');
    expect(existsSync(created.data.path as string)).toBe(false);
    expect(git(t.repoDir, 'branch', '--list', created.data.branch as string)).toBe('');
    expect(engine.waitingForDisk(queued)).toMatchObject({ key: t.home, freeBytes: GiB });
    // Kicked again and again: still queued, the wait recorded no second time, no agent started.
    engine.kick();
    engine.kick();
    await delay(30);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(events(t, run, DISK_WAIT_EVENT)).toHaveLength(1);
    expect(t.fake.calls).toEqual([]);

    // Room enough again: the Run makes its worktree again, its setup passes, and it completes,
    // still its issue's first attempt, with no other Run made for the issue.
    disks.room(10 * GiB);
    await diskWatch.check();
    expect(store.listGlobalEventsOfType(DISK_OK_EVENT)).toHaveLength(1);
    const done = await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(everFailed(t, run)).toBe(false);
    expect(store.listRuns()).toHaveLength(1);
    expect(done.issue).toMatchObject({ number: 1, attempt: 1 });
    expect(done.issue?.redo).toBeUndefined();
    expect(events(t, run, DISK_WAIT_EVENT)).toHaveLength(1);
    expect(events(t, run, 'workspace.created')).toHaveLength(2);
    // Its time from going back to the queue until the disk had room is the wait for disk space.
    expect(storedRunTimes(store, done).diskWaitMs).toBeGreaterThan(0);
  });

  it('starts a Run again at once when its setup found the disk full but a look finds room', async () => {
    h = await harness({ setupCommands: [fullDiskSetup(1)] });
    const t = h;
    const run = t.run('添加 feature.txt', NO_GATE);
    const done = await t.waitStatus(run.id, 'completed');
    expect(events(t, run, ENOSPC_REQUEUE_EVENT).map((e) => e.data)).toEqual([
      { reason: 'enospc', step: 'setup' },
    ]);
    // Recorded before it went back to the queue; no disk low, so no wait for room.
    const all = t.master.store.listEvents(run.id);
    const requeued = all.findIndex((e) => e.type === ENOSPC_REQUEUE_EVENT);
    expect(all[requeued + 1]).toMatchObject({ type: 'run.status', data: { status: 'queued' } });
    expect(events(t, run, DISK_WAIT_EVENT)).toEqual([]);
    expect(t.master.store.listGlobalEventsOfType(DISK_LOW_EVENT)).toEqual([]);
    expect(everFailed(t, run)).toBe(false);
    expect(t.master.store.listRuns()).toHaveLength(1);
    expect(events(t, run, 'workspace.created')).toHaveLength(2);
    expect(storedRunTimes(t.master.store, done).diskWaitMs).toBe(0);
  });

  for (const lang of ['zh', 'en'] as const) {
    it(`fails the Run as before once its setup found the disk full more times in a row than it may go back (${lang})`, async () => {
      const setup = "echo 'No space left on device' >&2; exit 1";
      h = await harness({
        config: lang === 'en' ? 'language: en\n' : undefined,
        setupCommands: [setup],
      });
      const t = h;
      const run = t.run('添加 feature.txt', NO_GATE);
      const failed = await t.waitStatus(run.id, 'failed');
      expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toHaveLength(MAX_ENOSPC_REQUEUES);
      expect(events(t, run, 'workspace.created')).toHaveLength(MAX_ENOSPC_REQUEUES + 1);
      expect(failed.error).toBe(
        lang === 'zh'
          ? `准备命令 \`${setup}\` 失败（退出码 1）。输出末尾：\n\`\`\`\nNo space left on device\n\n\`\`\`\nRun 结束，工作目录和分支已保留。\n已连续 3 次因磁盘写满回到队列，这次不再回队列。`
          : `Setup command \`${setup}\` failed (exit code 1). End of the output:\n\`\`\`\nNo space left on device\n\n\`\`\`\nThe Run ended; the working directory and branch are kept.\nIt went back to the queue for a full disk 3 times in a row; this time it does not.`,
      );
      if (lang === 'en') expect(failed.error).not.toMatch(/\p{Script=Han}/u);
      // As any failed setup: its last worktree kept and on record.
      expect(existsSync(failed.worktreePath as string)).toBe(true);
      expect(t.fake.calls).toEqual([]);
    });
  }

  /** The agent calls of the coding stage. */
  const coderCalls = (t: Harness) => t.fake.calls.filter((c) => c.model === 'coder');
  /** The Run's task of its coding stage's only round, and that round. */
  const codingTask = (t: Harness, run: Run) => {
    const rounds = t.master.store.listStageRuns(run.id).filter((sr) => sr.stageId === 'implement');
    expect(rounds).toHaveLength(1);
    const [sr] = rounds;
    if (!sr) throw new Error('no coding round');
    const [task] = t.master.store.listTasks(sr.id);
    if (!task) throw new Error('no coding task');
    return { sr, task };
  };

  it('sends a Run whose verify command found the disk full back to the queue, then only checks again', async () => {
    const disks = fakeDiskProbe();
    const mark = join(tmpDir('ares1-enospc-'), 'failed');
    h = await harness({
      verifyCommands: [
        `if [ ! -e ${mark} ]; then touch ${mark}; echo 'ENOSPC: no space left on device, write' >&2; exit 1; fi`,
        'grep -q ok feature.txt',
      ],
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const { store, engine, diskWatch } = t.master;
    disks.room(GiB);
    const run = t.run('添加 feature.txt', NO_GATE);
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    const queued = await t.waitStatus(run.id, 'queued');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({ key: t.home, freeBytes: GiB, reason: 'enospc', step: 'check' }),
    ]);
    expect(everFailed(t, run)).toBe(false);
    expect(queued.blocked).toBeNull();
    // No rework: the task waits with its checks still to pass, its attempt's outcome open and the
    // agent's work in the worktree, in the coding stage's first round.
    const { task } = codingTask(t, run);
    expect(task).toMatchObject({ status: 'verifying', retries: 0, pendingFeedback: null });
    const [attempt] = store.listAttempts(task.id);
    expect(attempt).toMatchObject({ status: 'completed', outcome: null });
    expect(events(t, run, 'task.rework')).toEqual([]);
    expect(readFileSync(join(queued.worktreePath as string, 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(coderCalls(t)).toHaveLength(1);
    engine.kick();
    await delay(30);
    expect(store.getRun(run.id).status).toBe('queued');

    // Room again: only the checks run again, on the agent's work, and the Run completes.
    disks.room(10 * GiB);
    await diskWatch.check();
    const done = await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(coderCalls(t)).toHaveLength(1);
    expect(events(t, run, 'task.verify_resumed')).toHaveLength(1);
    expect(events(t, run, 'task.rework')).toEqual([]);
    expect(codingTask(t, run).task).toMatchObject({ status: 'passed', retries: 0 });
    expect(everFailed(t, run)).toBe(false);
    expect(store.listRuns()).toHaveLength(1);
    expect(storedRunTimes(store, done).diskWaitMs).toBeGreaterThan(0);
  });

  it('reworks as before, telling the agent, once the checks found the disk full more times in a row than it may go back', async () => {
    // Full only once the agent's work is there: the base commit's checks have nothing to say.
    const verify = "if [ -e feature.txt ]; then echo 'No space left on device' >&2; exit 1; fi";
    const disks = fakeDiskProbe();
    h = await harness({ verifyCommands: [verify], master: { diskProbe: disks.probe } });
    const t = h;
    const { diskWatch } = t.master;
    // Low whenever a check finds the disk full; room again once the Run waits for it.
    disks.room(GiB);
    const run = t.run('添加 feature.txt', NO_GATE);
    for (let n = 1; n <= MAX_ENOSPC_REQUEUES; n++) {
      await waitFor(() => events(t, run, DISK_WAIT_EVENT).length === n, `wait for room ${n}`);
      await t.waitStatus(run.id, 'queued');
      disks.room(10 * GiB);
      await diskWatch.check();
      disks.room(GiB);
    }
    const failed = await t.waitStatus(run.id, 'failed');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual(
      Array(MAX_ENOSPC_REQUEUES).fill(expect.objectContaining({ reason: 'enospc', step: 'check' })),
    );
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    // Went back three times without an agent, then reworked up to max_retries (2), each
    // rework's feedback saying why it no longer went back.
    const reworks = events(t, run, 'task.rework');
    expect(reworks).toHaveLength(2);
    for (const rework of reworks) {
      expect(rework.data.feedback).toMatch(/\n已连续 3 次因磁盘写满回到队列，这次不再回队列。$/);
    }
    expect(coderCalls(t)).toHaveLength(3);
    expect(failed.error).toMatch(/已连续 3 次因磁盘写满回到队列，这次不再回队列。$/);
  });

  it('reworks at once when a check only says a disk is full, no disk being low', async () => {
    // A failing test named after a full disk, as this repo's own tests of outOfDiskSpace give:
    // it fails on the agent's first work, and passes on the base commit and on its rework.
    const verify =
      "if [ -e feature.txt ] && ! grep -q fixed feature.txt; then echo 'FAIL test/disk.test.ts > knows No space left on device' >&2; exit 1; fi";
    const disks = fakeDiskProbe();
    h = await harness({ verifyCommands: [verify], master: { diskProbe: disks.probe } });
    const t = h;
    let calls = 0;
    t.scripts.coder = (ctx) => {
      calls++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), calls === 1 ? 'ok\n' : 'fixed\n');
      return done();
    };
    await t.master.diskWatch.check();
    const looks = disks.calls.length;
    const run = t.run('添加 feature.txt', NO_GATE);
    await t.waitStatus(run.id, 'completed');
    // Looked at the disks, found none low: the failure it looks like, at once.
    expect(disks.calls.length).toBeGreaterThan(looks);
    expect(t.master.store.listGlobalEventsOfType(DISK_LOW_EVENT)).toEqual([]);
    expect(events(t, run, DISK_WAIT_EVENT)).toEqual([]);
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    const reworks = events(t, run, 'task.rework');
    expect(reworks).toHaveLength(1);
    expect(reworks[0]?.data.feedback).toContain('No space left on device');
    expect(reworks[0]?.data.feedback).not.toContain('因磁盘写满回到队列');
    expect(coderCalls(t)).toHaveLength(2);
    expect(everFailed(t, run)).toBe(false);
  });

  it('rolls a command stage back at once when its command only says a disk is full, its checks recorded once', async () => {
    const mark = join(tmpDir('ares1-enospc-'), 'failed');
    const e2e = `if [ ! -e ${mark} ]; then touch ${mark}; echo 'No space left on device' >&2; exit 1; fi`;
    const disks = fakeDiskProbe();
    h = await harness({
      workflow: withCommandStage(`    verify:\n      commands: [${JSON.stringify(e2e)}]\n`),
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const run = t.run('添加 feature.txt', NO_GATE);
    await t.waitStatus(run.id, 'completed');
    expect(events(t, run, DISK_WAIT_EVENT)).toEqual([]);
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    expect(events(t, run, 'stage.rollback')).toHaveLength(1);
    const [first] = t.master.store.listStageRuns(run.id).filter((sr) => sr.stageId === 'e2e');
    const checks = t.master.store.listChecks(run.id).filter((c) => c.stageRunId === first?.id);
    expect(checks.map((c) => c.passed)).toEqual([false]);
    expect(everFailed(t, run)).toBe(false);
  });

  it('sends a Run whose merge git found the disk full back to the queue, then syncs again', async () => {
    const gh = new FakeGitHub();
    const disks = fakeDiskProbe();
    h = await harness({
      config: 'github:\n  repos:\n    demo:\n      template: dev\n',
      github: gh,
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const { store, diskWatch } = t.master;
    gh.add({ title: '添加 feature.txt', body: '写 feature.txt', labels: [LABELS.ready] });
    await t.master.issues.poll();
    const [run] = store.listRuns();
    if (!run) throw new Error('no Run for #1');
    expect(run.issue).toMatchObject({ number: 1, attempt: 1 });
    const waiting = await t.waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runHead = git(worktree, 'rev-parse', 'HEAD');
    // main moves on without touching the Run's files, so syncing it merges with no conflict.
    writeFile(join(t.repoDir, 'other.txt'), 'other\n');
    git(t.repoDir, 'add', '-A');
    git(t.repoDir, 'commit', '-q', '-m', 'main changes other.txt');
    const mainHead = git(t.repoDir, 'rev-parse', 'main');
    // A hook git runs as it makes the merge commit says the disk is full: the merge fails with
    // no conflicted file. (The Master's merge skips the pre-merge-commit hook, not this one.)
    const hooks = tmpDir('ares1-hooks-');
    writeFile(
      join(hooks, 'prepare-commit-msg'),
      '#!/bin/sh\nif [ "$2" = merge ]; then echo "fatal: unable to write new index file: No space left on device" >&2; exit 1; fi\n',
    );
    chmodSync(join(hooks, 'prepare-commit-msg'), 0o755);
    git(t.repoDir, 'config', 'core.hooksPath', hooks);
    disks.room(GiB);

    t.master.engine.approve(run.id);
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    const queued = await t.waitStatus(run.id, 'queued');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({ key: t.home, freeBytes: GiB, reason: 'enospc', step: 'merge' }),
    ]);
    expect(everFailed(t, run)).toBe(false);
    expect(queued.blocked).toBeNull();
    const check = store.listChecks(run.id).find((c) => c.kind === 'merge');
    expect(check).toMatchObject({ name: '同步 main', passed: false });
    expect(check?.detail).toContain('No space left on device');
    // Nothing merged, nothing given back to an agent: the merge stage waits to sync again.
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(runHead);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    const merge = store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge');
    expect(merge?.status).toBe('executing');
    expect(events(t, run, 'merge.synced')).toEqual([]);
    expect(store.listStageRuns(run.id).some((sr) => sr.status === 'failed')).toBe(false);

    // The hook gone and room again: the Run syncs main again, checks and merges.
    git(t.repoDir, 'config', '--unset', 'core.hooksPath');
    disks.room(10 * GiB);
    await diskWatch.check();
    const done = await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(t.repoDir, 'show', 'main:other.txt')).toBe('other');
    expect(events(t, run, 'merge.synced')).toHaveLength(1);
    expect(coderCalls(t)).toHaveLength(1);
    expect(everFailed(t, run)).toBe(false);
    // Still its issue's first attempt, with no redo and no other Run made for the issue.
    expect(store.listRuns()).toHaveLength(1);
    expect(done.issue).toMatchObject({ number: 1, attempt: 1 });
    expect(done.issue?.redo).toBeUndefined();
  });

  it('sends a Run whose merge stage checks found the disk full back to the queue, the sync given up, then merges again', async () => {
    const disks = fakeDiskProbe();
    // Full once main's other.txt is merged in, the first time only.
    const mark = join(tmpDir('ares1-enospc-'), 'failed');
    h = await harness({
      verifyCommands: [
        `if [ -e other.txt ] && [ ! -e ${mark} ]; then touch ${mark}; echo 'ENOSPC: no space left on device' >&2; exit 1; fi`,
      ],
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const { store, diskWatch } = t.master;
    const run = t.run('添加 feature.txt');
    const waiting = await t.waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runHead = git(worktree, 'rev-parse', 'HEAD');
    writeFile(join(t.repoDir, 'other.txt'), 'other\n');
    git(t.repoDir, 'add', '-A');
    git(t.repoDir, 'commit', '-q', '-m', 'main changes other.txt');
    const mainHead = git(t.repoDir, 'rev-parse', 'main');
    disks.room(GiB);

    t.master.engine.approve(run.id);
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    await t.waitStatus(run.id, 'queued');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({ reason: 'enospc', step: 'check' }),
    ]);
    // The merge of main given up, nothing sent back to an agent.
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(runHead);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    const merge = store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge');
    expect(merge?.status).toBe('executing');
    expect(store.getRun(run.id).headCommit).toBe(runHead);
    const failedCheck = store.listChecks(run.id).find((c) => c.stageRunId === merge?.id);
    expect(failedCheck).toMatchObject({ passed: false });
    expect(failedCheck?.detail).toContain('ENOSPC');

    disks.room(10 * GiB);
    await diskWatch.check();
    await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(t.repoDir, 'show', 'main:other.txt')).toBe('other');
    expect(events(t, run, 'merge.synced')).toHaveLength(2);
    expect(store.listStageRuns(run.id).some((sr) => sr.status === 'failed')).toBe(false);
    expect(coderCalls(t)).toHaveLength(1);
    expect(everFailed(t, run)).toBe(false);
    expect(store.listRuns()).toHaveLength(1);
  });

  it('runs a command stage again, without rolling back, when its command found the disk full', async () => {
    const mark = join(tmpDir('ares1-enospc-'), 'failed');
    const e2e = `if [ ! -e ${mark} ]; then touch ${mark}; echo 'No space left on device' >&2; exit 1; fi`;
    const disks = fakeDiskProbe();
    h = await harness({
      workflow: withCommandStage(`    verify:\n      commands: [${JSON.stringify(e2e)}]\n`),
      master: { diskProbe: disks.probe },
    });
    const t = h;
    disks.room(GiB);
    const run = t.run('添加 feature.txt', NO_GATE);
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    await t.waitStatus(run.id, 'queued');
    disks.room(10 * GiB);
    await t.master.diskWatch.check();
    await t.waitStatus(run.id, 'completed');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({ reason: 'enospc', step: 'check' }),
    ]);
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    // Recorded once, before it went back to the queue; then passed on the second run.
    const [e2eRound] = t.master.store.listStageRuns(run.id).filter((sr) => sr.stageId === 'e2e');
    const checks = t.master.store.listChecks(run.id).filter((c) => c.stageRunId === e2eRound?.id);
    expect(checks.map((c) => c.passed)).toEqual([false, true]);
    const rounds = t.master.store.listStageRuns(run.id).map((sr) => [sr.stageId, sr.status]);
    expect(rounds).toEqual([
      ['implement', 'passed'],
      ['review', 'passed'],
      ['e2e', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(events(t, run, 'stage.rollback')).toEqual([]);
    expect(t.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
    expect(everFailed(t, run)).toBe(false);
  });

  for (const lang of ['zh', 'en'] as const) {
    it(`fails the Run as before once its merge git found the disk full more times in a row than it may go back (${lang})`, async () => {
      h = await harness({ config: lang === 'en' ? 'language: en\n' : undefined });
      const t = h;
      const run = t.run('添加 feature.txt');
      await t.waitStatus(run.id, 'waiting_approval');
      writeFile(join(t.repoDir, 'other.txt'), 'other\n');
      git(t.repoDir, 'add', '-A');
      git(t.repoDir, 'commit', '-q', '-m', 'main changes other.txt');
      const hooks = tmpDir('ares1-hooks-');
      writeFile(
        join(hooks, 'prepare-commit-msg'),
        '#!/bin/sh\nif [ "$2" = merge ]; then echo "fatal: No space left on device" >&2; exit 1; fi\n',
      );
      chmodSync(join(hooks, 'prepare-commit-msg'), 0o755);
      git(t.repoDir, 'config', 'core.hooksPath', hooks);

      t.master.engine.approve(run.id);
      const failed = await t.waitStatus(run.id, 'failed');
      expect(events(t, run, ENOSPC_REQUEUE_EVENT).map((e) => e.data)).toEqual(
        Array(MAX_ENOSPC_REQUEUES).fill({ reason: 'enospc', step: 'merge' }),
      );
      expect(
        t.master.store.listChecks(run.id).filter((c) => c.kind === 'merge' && !c.passed),
      ).toHaveLength(MAX_ENOSPC_REQUEUES + 1);
      // git's own lines come in the machine's language.
      expect(failed.error).toMatch(
        lang === 'zh'
          ? /^合并 main 的最新代码失败：git .*merge .*失败：.*No space left on device.*\nRun 结束，工作目录和分支已保留。\n已连续 3 次因磁盘写满回到队列，这次不再回队列。$/s
          : /^Merging the latest main failed: git .*merge .* failed: .*No space left on device.*\nThe Run ended; the working directory and branch are kept\.\nIt went back to the queue for a full disk 3 times in a row; this time it does not\.$/s,
      );
      expect(coderCalls(t)).toHaveLength(1);
    });
  }

  /** A write of the Master's that found the disk full, as Node's fs gives it. */
  const enospc = () =>
    Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  /**
   * A coder that writes half its work, then finds the disk full (`fail`) the first `times` times
   * it runs, and writes feature.txt after.
   */
  const fullDiskCoder = (times: number, fail: () => Error = enospc): Script => {
    let calls = 0;
    return (ctx) => {
      calls++;
      if (calls <= times) {
        writeFile(join(ctx.input.workdir, 'half-done.txt'), 'x\n');
        throw fail();
      }
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
  };

  it('puts the task back and sends the Run to the queue when an internal error found the disk full, then does the task again', async () => {
    const gh = new FakeGitHub();
    const disks = fakeDiskProbe();
    h = await harness({
      config: 'github:\n  repos:\n    demo:\n      template: dev\n',
      github: gh,
      workflow: TEST_WORKFLOW_YAML.replace('gate: true', 'gate: false'),
      master: { diskProbe: disks.probe },
    });
    const t = h;
    const { store, engine, diskWatch } = t.master;
    t.scripts.coder = fullDiskCoder(1);
    disks.room(GiB);
    gh.add({ title: '添加 feature.txt', body: '写 feature.txt', labels: [LABELS.ready] });
    await t.master.issues.poll();
    const [run] = store.listRuns();
    if (!run) throw new Error('no Run for #1');
    await waitFor(() => events(t, run, DISK_WAIT_EVENT).length > 0, 'the Run to wait for room');
    const queued = await t.waitStatus(run.id, 'queued');
    expect(events(t, run, DISK_WAIT_EVENT).map((e) => e.data)).toEqual([
      expect.objectContaining({ key: t.home, freeBytes: GiB, reason: 'enospc', step: 'internal' }),
    ]);
    expect(store.listGlobalEventsOfType(DISK_LOW_EVENT)).toHaveLength(1);
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    expect(everFailed(t, run)).toBe(false);
    expect(queued).toMatchObject({ blocked: null, error: null });
    // The agent's execution ended as interrupted, saying why; its task waits to start over, no
    // rework counted, its half-done work gone from the worktree.
    const { task } = codingTask(t, run);
    expect(task).toMatchObject({
      status: 'pending',
      retries: 0,
      sessionId: null,
      pendingFeedback: null,
    });
    const [attempt, ...more] = store.listAttempts(task.id);
    expect(more).toEqual([]);
    expect(attempt).toMatchObject({
      status: 'interrupted',
      error: 'Master 内部错误：ENOSPC: no space left on device, write',
    });
    expect(events(t, run, 'task.discarded')).toHaveLength(1);
    expect(events(t, run, 'task.rework')).toEqual([]);
    const worktree = queued.worktreePath as string;
    expect(existsSync(join(worktree, 'half-done.txt'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    engine.kick();
    await delay(30);
    expect(store.getRun(run.id).status).toBe('queued');
    expect(coderCalls(t)).toHaveLength(1);

    // Room again: the task runs again from where it began and the Run completes, still its
    // issue's first attempt, with no Run redoing it.
    disks.room(10 * GiB);
    await diskWatch.check();
    const finished = await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(t.repoDir, 'ls-tree', '--name-only', 'main')).not.toContain('half-done.txt');
    expect(coderCalls(t)).toHaveLength(2);
    expect(codingTask(t, run).task).toMatchObject({ status: 'passed', retries: 0 });
    expect(events(t, run, 'task.rework')).toEqual([]);
    expect(everFailed(t, run)).toBe(false);
    expect(store.listRuns()).toHaveLength(1);
    expect(finished.issue).toMatchObject({ number: 1, attempt: 1 });
    expect(finished.issue?.redo).toBeUndefined();
    expect(storedRunTimes(store, finished).diskWaitMs).toBeGreaterThan(0);
  });

  const fullDiskErrors: [string, () => Error][] = [
    ['says so only in its message', () => new Error('write /tmp/out.log: No space left on device')],
    [
      'has the code only on its cause',
      () =>
        new Error('could not save the output', {
          cause: Object.assign(new Error('write failed'), { code: 'ENOSPC' }),
        }),
    ],
  ];
  for (const [how, fail] of fullDiskErrors) {
    it(`starts a Run again at once from the task when an internal error that ${how} found the disk full but a look finds room`, async () => {
      h = await harness();
      const t = h;
      t.scripts.coder = fullDiskCoder(1, fail);
      const run = t.run('添加 feature.txt', NO_GATE);
      const finished = await t.waitStatus(run.id, 'completed');
      expect(events(t, run, ENOSPC_REQUEUE_EVENT).map((e) => e.data)).toEqual([
        { reason: 'enospc', step: 'internal' },
      ]);
      expect(events(t, run, DISK_WAIT_EVENT)).toEqual([]);
      expect(t.master.store.listAttempts(codingTask(t, run).task.id).map((a) => a.status)).toEqual([
        'interrupted',
        'completed',
      ]);
      expect(coderCalls(t)).toHaveLength(2);
      expect(events(t, run, 'task.rework')).toEqual([]);
      expect(everFailed(t, run)).toBe(false);
      expect(t.master.store.listRuns()).toHaveLength(1);
      expect(storedRunTimes(t.master.store, finished).diskWaitMs).toBe(0);
    });
  }

  for (const lang of ['zh', 'en'] as const) {
    it(`fails the Run as before once internal errors found the disk full more times in a row than it may go back (${lang})`, async () => {
      h = await harness({ config: lang === 'en' ? 'language: en\n' : undefined });
      const t = h;
      t.scripts.coder = fullDiskCoder(Number.POSITIVE_INFINITY);
      const run = t.run('添加 feature.txt', NO_GATE);
      const failed = await t.waitStatus(run.id, 'failed');
      expect(events(t, run, ENOSPC_REQUEUE_EVENT).map((e) => e.data)).toEqual(
        Array(MAX_ENOSPC_REQUEUES).fill({ reason: 'enospc', step: 'internal' }),
      );
      expect(coderCalls(t)).toHaveLength(MAX_ENOSPC_REQUEUES + 1);
      expect(failed.error).toBe(
        lang === 'zh'
          ? 'Master 内部错误：ENOSPC: no space left on device, write\nRun 结束，工作目录和分支已保留。\n已连续 3 次因磁盘写满回到队列，这次不再回队列。'
          : 'Master internal error: ENOSPC: no space left on device, write\nThe Run ended; the working directory and branch are kept.\nIt went back to the queue for a full disk 3 times in a row; this time it does not.',
      );
      // As any internal error: the last task's work kept in the worktree, for inspection.
      expect(existsSync(join(failed.worktreePath as string, 'half-done.txt'))).toBe(true);
      expect(t.master.store.listRuns()).toHaveLength(1);
    });
  }

  it('fails the Run as before when putting the task back fails too, the disk still full', async () => {
    h = await harness();
    const t = h;
    // The worktree's index locked by another git: the reset that puts the task back fails.
    t.scripts.coder = (ctx) => {
      const gitDir = git(ctx.input.workdir, 'rev-parse', '--absolute-git-dir');
      writeFile(join(gitDir, 'index.lock'), '');
      throw enospc();
    };
    const run = t.run('添加 feature.txt', NO_GATE);
    const failed = await t.waitStatus(run.id, 'failed');
    expect(failed.error).toBe(
      'Master 内部错误：ENOSPC: no space left on device, write\nRun 结束，工作目录和分支已保留。',
    );
    expect(events(t, run, ENOSPC_REQUEUE_EVENT)).toEqual([]);
    expect(events(t, run, DISK_WAIT_EVENT)).toEqual([]);
    expect(t.master.store.listRunAttempts(run.id).map((a) => a.status)).toEqual(['interrupted']);
    expect(t.master.store.listRunAttempts(run.id, 'running')).toEqual([]);
    expect(coderCalls(t)).toHaveLength(1);
  });
});

describe('engine: a program missing from the environment', () => {
  const MISSING = 'ares1-no-such-tool';

  /** Puts an executable `name` that succeeds in PATH: the program installed. */
  const install = (name: string) => {
    const bin = tmpDir('ares1-tool-');
    writeFile(join(bin, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, name), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  };

  it('blocks on the environment instead of reworking, and only checks again once it is found', async () => {
    const sent: string[] = [];
    h = await harness({
      verifyCommands: [`${MISSING} --check`, 'grep -q ok feature.txt'],
      config: 'notify:\n  system: true\n',
      master: { notice: (title) => sent.push(title) },
    });
    const { store, engine } = h.master;
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({ kind: 'environment', missing: MISSING });
    expect(blocked.blocked?.message).toContain(
      `运行环境里找不到 \`${MISSING}\`：检查命令 \`${MISSING} --check\`的退出码是 127`,
    );
    expect(sent.at(-1)).toBe(`Run 卡住了：运行环境里找不到 ${MISSING}`);
    // No rework: the agent's work waits in the worktree for its checks.
    const [task] = store.listRunTasks(run.id) as [Task];
    expect(task).toMatchObject({ status: 'verifying', retries: 0 });
    expect(store.listAttempts(task.id).map((a) => a.outcome)).toEqual([null]);
    expect(readFileSync(join(blocked.worktreePath as string, 'feature.txt'), 'utf8')).toBe('ok\n');

    // Still missing: nothing changes, and nobody is notified again.
    const events = store.listEvents(run.id).length;
    expect(engine.checkEnvironment()).toEqual([]);
    expect(store.listEvents(run.id)).toHaveLength(events);
    expect(sent.filter((s) => s.includes('卡住'))).toHaveLength(1);

    install(MISSING);
    expect(engine.checkEnvironment()).toEqual([run.id]);
    await h.waitStatus(run.id, 'waiting_approval');
    // Only the checks ran again: one coder execution, which passed, and no rework or retry used.
    expect(h.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(1);
    const after = store.getTask(task.id);
    expect(after).toMatchObject({ status: 'passed', retries: 0 });
    expect(store.listAttempts(task.id).map((a) => a.outcome)).toEqual(['passed']);
    expect(git(blocked.worktreePath as string, 'show', '--stat', 'HEAD')).toContain('feature.txt');
    const types = store.listEvents(run.id).map((e) => e.type);
    expect(types).toContain('environment.resumed');
    expect(types).toContain('task.verify_resumed');
    expect(types).not.toContain('run.retry');
  });

  it('goes on when the Master restarts', async () => {
    const first = await harness({ verifyCommands: [`${MISSING} --check`] });
    const run = first.run();
    await first.waitStatus(run.id, 'blocked');
    await first.close();

    install(MISSING);
    h = await harness({ home: first.home, repoDir: first.repoDir });
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.fake.calls.filter((c) => c.model === 'coder')).toEqual([]);
    const resumed = h.master.store
      .listEvents(run.id)
      .filter((e) => e.type === 'environment.resumed');
    expect(resumed.map((e) => e.data)).toEqual([{ reason: 'restart', missing: MISSING }]);
  });

  it('blocks rather than fails when a setup command is not found, and starts over once it is', async () => {
    h = await harness({ setupCommands: [`${MISSING} ci`] });
    const { store, engine } = h.master;
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked).toMatchObject({
      worktreePath: null,
      error: null,
      blocked: { kind: 'environment', missing: MISSING },
    });
    expect(blocked.blocked?.message).toContain(`准备命令 \`${MISSING} ci\``);
    expect(h.fake.calls).toEqual([]);
    // A retry by hand runs the setup again, which still cannot find it.
    await engine.retry(run.id);
    await waitFor(
      () => store.listEvents(run.id).filter((e) => e.type === 'run.blocked').length === 2,
      'the second block',
    );
    install(MISSING);
    expect(engine.checkEnvironment()).toEqual([run.id]);
    await h.waitStatus(run.id, 'waiting_approval');
  });

  it('runs a command stage again once the program is found', async () => {
    h = await harness({
      workflow: withCommandStage(`    verify:\n      commands: ["${MISSING} e2e"]\n`),
    });
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({ kind: 'environment', missing: MISSING });
    const e2e = h.master.store.listStageRuns(run.id).find((sr) => sr.stageId === 'e2e');
    expect(e2e?.status).toBe('executing');
    install(MISSING);
    expect(h.master.engine.checkEnvironment()).toEqual([run.id]);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
  });

  it('says so in English', async () => {
    setLang('en');
    try {
      h = await harness({ verifyCommands: [`${MISSING} --check`] });
      const run = h.run();
      const blocked = await h.waitStatus(run.id, 'blocked');
      expect(blocked.blocked?.message).toContain(
        `\`${MISSING}\` is not found in the environment: the verify command \`${MISSING} --check\` exited with 127`,
      );
      expect(blocked.blocked?.message).not.toMatch(/[一-鿿]/);
      const event = h.master.store.listEvents(run.id).find((e) => e.type === 'run.blocked');
      expect(noticeFor(event as never, run.goal)?.title).toBe(
        `Run is stuck: ${MISSING} not found in the environment`,
      );
    } finally {
      setLang('zh');
    }
  });

  it('still reworks when the program is there and the 127 comes from inside it', async () => {
    h = await harness({ verifyCommands: [`sh -c 'grep -q ok feature.txt || ${MISSING}'`] });
    let calls = 0;
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), ++calls === 1 ? 'wrong\n' : 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
    expect(h.master.store.listRunTasks(run.id)[0]?.retries).toBe(1);
  });

  describe('when the agent reports its task incomplete', () => {
    const incomplete = (summary = '检查命令找不到程序，做不完'): FakeOutcome => ({
      finalMessage: `\`\`\`json\n${JSON.stringify({ status: 'incomplete', summary })}\n\`\`\``,
    });
    /** A coder that gives up half done the first time and finishes afterwards. */
    const givesUpOnce = (first: () => void = () => {}): Script => {
      let calls = 0;
      return (ctx) => {
        if (++calls === 1) {
          first();
          writeFile(join(ctx.input.workdir, 'half.txt'), 'half\n');
          return incomplete();
        }
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      };
    };
    const types = (runId: string) =>
      (h as Harness).master.store.listEvents(runId).map((e) => e.type);

    it('blocks on the environment instead of reworking when a check cannot find its program, and the agent starts over once it is found', async () => {
      const sent: string[] = [];
      h = await harness({
        verifyCommands: ['grep -q ok feature.txt', `${MISSING} --check`],
        config: 'notify:\n  system: true\n',
        master: { notice: (title) => sent.push(title) },
      });
      h.scripts.coder = givesUpOnce();
      const { store, engine } = h.master;
      const run = h.run();
      const blocked = await h.waitStatus(run.id, 'blocked');
      expect(blocked.error).toBeNull();
      expect(blocked.blocked).toMatchObject({ kind: 'environment', missing: MISSING });
      expect(blocked.blocked?.stageRunId).toBe(blocked.currentStageRunId);
      expect(blocked.blocked?.message).toContain(
        `运行环境里找不到 \`${MISSING}\`：Agent 报告没有完成，而检查命令 \`${MISSING} --check\` 要用到的 \`${MISSING}\` 在 PATH 里找不到`,
      );
      expect(sent.at(-1)).toBe(`Run 卡住了：运行环境里找不到 ${MISSING}`);
      // Not a rework: the count is unchanged, and the task goes back to run its agent again.
      const [task] = store.listRunTasks(run.id) as [Task];
      expect(task).toMatchObject({ status: 'pending', retries: 0, pendingFeedback: null });
      expect(task.sessionId).toBeNull();
      expect(store.listAttempts(task.id).map((a) => a.outcome)).toEqual([null]);
      expect(types(run.id)).not.toContain('task.rework');
      expect(types(run.id)).toContain('task.discarded');
      // The half-done work is undone, and no check ran.
      const worktree = blocked.worktreePath as string;
      expect(existsSync(join(worktree, 'half.txt'))).toBe(false);
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(task.baseCommit);
      expect(store.listChecks(run.id).filter((c) => c.kind === 'command')).toEqual([]);

      // Still missing: nothing changes.
      expect(engine.checkEnvironment()).toEqual([]);
      expect(store.getRun(run.id).status).toBe('blocked');

      install(MISSING);
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await h.waitStatus(run.id, 'waiting_approval');
      // The agent ran again from the start, with the task's prompt rather than a rework's.
      const coder = h.fake.calls.filter((c) => c.model === 'coder');
      expect(coder).toHaveLength(2);
      expect(coder[1]?.resumeSessionId).toBeUndefined();
      expect(coder[1]?.prompt).not.toContain('你报告任务没有完成');
      expect(store.getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
      expect(store.listAttempts(task.id).map((a) => a.outcome)).toEqual([null, 'passed']);
      expect(git(worktree, 'show', '--stat', '--format=', 'HEAD')).not.toContain('half.txt');
      const after = types(run.id);
      expect(after).toContain('environment.resumed');
      expect(after).not.toContain('task.verify_resumed');
      expect(after).not.toContain('task.rework');
      expect(after).not.toContain('run.retry');
    });

    it('starts the agent over on a retry by hand too', async () => {
      h = await harness({ verifyCommands: [`${MISSING} --check`] });
      h.scripts.coder = givesUpOnce();
      const run = h.run();
      await h.waitStatus(run.id, 'blocked');
      install(MISSING);
      await h.master.engine.retry(run.id);
      await h.waitStatus(run.id, 'waiting_approval');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'reviewer']);
      expect(h.master.store.listRunTasks(run.id)[0]?.retries).toBe(0);
      expect(types(run.id)).not.toContain('task.verify_resumed');
    });

    it("blocks with the Master's node as missing when that node is gone", async () => {
      let gone = false;
      const sentinel = join(tmpDir('ares1-marker-'), 'verified');
      h = await harness({
        verifyCommands: [`touch ${sentinel}`, 'grep -q ok feature.txt'],
        master: { nodeMissing: () => gone },
      });
      // nvm uninstalls the version the Master runs on while the agent works.
      h.scripts.coder = givesUpOnce(() => {
        gone = true;
      });
      const { store, engine } = h.master;
      const run = h.run();
      const blocked = await h.waitStatus(run.id, 'blocked');
      expect(blocked.blocked).toMatchObject({ kind: 'environment', missing: process.execPath });
      expect(blocked.blocked?.message).toContain(
        `Agent 报告没有完成，而 Master 正在用的 node（${process.execPath}）已经不存在了`,
      );
      const [task] = store.listRunTasks(run.id) as [Task];
      expect(task).toMatchObject({ status: 'pending', retries: 0 });
      expect(types(run.id)).not.toContain('task.rework');
      expect(existsSync(sentinel)).toBe(false);
      expect(existsSync(join(blocked.worktreePath as string, 'half.txt'))).toBe(false);

      // The restarted Master's node finds everything.
      gone = false;
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await h.waitStatus(run.id, 'waiting_approval');
      expect(h.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(2);
      expect(existsSync(sentinel)).toBe(true);
      expect(store.getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
      expect(types(run.id)).not.toContain('task.verify_resumed');
    });

    it('still reworks with what the agent said when every check finds its program', async () => {
      h = await harness({ verifyCommands: ['cd . && true', 'grep -q ok feature.txt'] });
      h.scripts.coder = givesUpOnce();
      const run = h.run();
      await h.waitStatus(run.id, 'waiting_approval');
      const { store } = h.master;
      const [task] = store.listRunTasks(run.id) as [Task];
      expect(task.retries).toBe(1);
      expect(store.listAttempts(task.id).map((a) => a.outcome)).toEqual(['rework', 'passed']);
      const rework = store.listEvents(run.id).find((e) => e.type === 'task.rework');
      expect(String(rework?.data.feedback)).toContain('检查命令找不到程序，做不完');
      expect(types(run.id)).not.toContain('run.blocked');
      // A rework goes on with the agent's session and its work.
      const coder = h.fake.calls.filter((c) => c.model === 'coder');
      expect(coder[1]?.resumeSessionId).toBeTruthy();
    });

    it('says so in English', async () => {
      setLang('en');
      try {
        h = await harness({ verifyCommands: [`${MISSING} --check`] });
        h.scripts.coder = givesUpOnce();
        const run = h.run();
        const blocked = await h.waitStatus(run.id, 'blocked');
        expect(blocked.blocked?.message).toContain(
          `\`${MISSING}\` is not found in the environment: the agent reported its task incomplete, and \`${MISSING}\`, which the verify command \`${MISSING} --check\` needs, is not in PATH`,
        );
        expect(blocked.blocked?.message).not.toMatch(/[一-鿿]/);
      } finally {
        setLang('zh');
      }
    });
  });
});

describe("engine: commands in a container of the repo's image", () => {
  const IMAGE = 'ares1-test/node:24';
  const SECRET = 'ares1-container-secret-0123456789';
  const MISSING = 'ares1-no-such-tool';
  const store = () => (h as Harness).master.store;
  const types = (runId: string) =>
    store()
      .listEvents(runId)
      .map((e) => e.type);
  const resumedData = (runId: string) =>
    store()
      .listEvents(runId)
      .filter((e) => e.type === 'environment.resumed')
      .map((e) => e.data);

  /**
   * A harness whose repo registered `image` (IMAGE by default) and the variable TOKEN, with
   * config.yaml's bins.docker `docker` (the fake's by default) before the rest of `config`.
   * Returns the fake docker.
   */
  const inContainer = async (
    opts: HarnessOptions & { image?: string; docker?: string; fake?: FakeDocker } = {},
  ): Promise<FakeDocker> => {
    const { image = IMAGE, docker, fake = fakeDocker(), config = '', ...rest } = opts;
    h = await harness({
      ...rest,
      config: `bins:\n  docker: ${JSON.stringify(docker ?? fake.bin)}\n${config}`,
    });
    h.master.store.updateRepo(h.repo.id, { container: { image } });
    writeRepoEnv(h.master.paths, h.repo.id, { TOKEN: SECRET });
    return fake;
  };

  /** What a `docker run` mounted (`-v`), in order. */
  const mounts = (args: string[]) => args.flatMap((arg, i) => (args[i - 1] === '-v' ? [arg] : []));

  /** Where bins.docker points before docker is installed there (`installDocker`). */
  const notYet = () => join(tmpDir('ares1-no-docker-'), 'docker');
  const installDocker = (fake: FakeDocker, at: string) => symlinkSync(fake.bin, at);

  /** A coder that reports its task incomplete the first time and finishes afterwards. */
  const givesUpOnce = (): Script => {
    let calls = 0;
    return (ctx) => {
      if (++calls === 1) {
        writeFile(join(ctx.input.workdir, 'half.txt'), 'half\n');
        return {
          finalMessage: `\`\`\`json\n${JSON.stringify({ status: 'incomplete', summary: '检查跑不了' })}\n\`\`\``,
        };
      }
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
  };

  it('runs the setup and verify commands through docker run, the variables only in an env-file', async () => {
    const docker = await inContainer({
      setupCommands: ['test -n "$TOKEN"'],
      verifyCommands: ['test "$HOME" = /tmp && grep -q ok feature.txt'],
    });
    const run = (h as Harness).run();
    const waiting = await (h as Harness).waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runs = docker.runs();
    expect(runs.map((r) => r.script)).toEqual([
      'test -n "$TOKEN"',
      'test "$HOME" = /tmp && grep -q ok feature.txt',
    ]);
    for (const call of runs) {
      const { args } = call;
      expect(call.image).toBe(IMAGE);
      expect(args[args.indexOf('-v') + 1]).toBe(`${worktree}:${worktree}`);
      expect(args[args.indexOf('-w') + 1]).toBe(worktree);
      expect(args[args.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
      expect(args).toContain('--env-file');
      expect(JSON.stringify(args)).not.toContain(SECRET);
      expect(call.envFile?.content).toContain(`TOKEN=${SECRET}\n`);
      expect(call.envFile?.mode).toBe(0o600);
      expect(existsSync(call.envFile?.path as string)).toBe(false);
    }
    // Both passed in the container, the agent ran on this machine as ever.
    const checks = store()
      .listChecks(run.id)
      .filter((c) => c.kind === 'command');
    expect(checks.map((c) => c.passed)).toEqual([true, true]);
    expect(store().listRunTasks(run.id)[0]).toMatchObject({ status: 'passed', retries: 0 });
    // The log keeps the command, not docker's arguments.
    const setupLog = readFileSync(
      join((h as Harness).master.paths.logsDir, run.id, 'setup.log'),
      'utf8',
    );
    expect(setupLog).toContain('$ test -n "$TOKEN"');
    expect(setupLog).not.toContain('--env-file');
  });

  it("mounts the Run's temporary directory in its commands' containers at its own path, as their TMPDIR, and removes it with the worktree", async () => {
    const out = tmpDir('ares1-tmp-seen-');
    // What each command saw as TMPDIR in its container, and a file it left there.
    const record = (name: string) =>
      `printf %s "$TMPDIR" > ${out}/${name}.tmpdir && echo x > "$TMPDIR/${name}.left"`;
    const docker = await inContainer({
      setupCommands: [record('setup')],
      verifyCommands: [record('verify'), 'grep -q ok feature.txt'],
    });
    let coderTmp: string | undefined;
    (h as Harness).scripts.coder = (ctx) => {
      coderTmp = ctx.input.env?.TMPDIR;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = (h as Harness).run();
    const waiting = await (h as Harness).waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runTmp = join((h as Harness).master.paths.tmpDir, run.id);

    for (const name of ['setup', 'verify']) {
      expect(readFileSync(join(out, `${name}.tmpdir`), 'utf8'), name).toBe(runTmp);
    }
    // The agent, on this machine, has the same directory.
    expect(coderTmp).toBe(runTmp);
    expect(readdirSync(runTmp).sort()).toEqual(['setup.left', 'verify.left']);
    const runs = docker.runs();
    expect(runs.map((r) => r.script)).toEqual([
      record('setup'),
      record('verify'),
      'grep -q ok feature.txt',
    ]);
    for (const call of runs) {
      expect(mounts(call.args), call.script).toEqual([
        `${worktree}:${worktree}`,
        `${runTmp}:${runTmp}`,
      ]);
      expect(call.envFile?.content, call.script).toContain(`\nTMPDIR=${runTmp}\n`);
    }
    // Nothing of it went into the work.
    expect(readdirSync(worktree)).not.toContain('setup.left');

    // Merged, its worktree went, and the temporary directory with it.
    (h as Harness).master.engine.approve(run.id);
    await (h as Harness).waitStatus(run.id, 'completed');
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(runTmp)).toBe(false);
  });

  describe('with serve: true', () => {
    const stageRun = (runId: string, stageId: string) =>
      store()
        .listStageRuns(runId)
        .find((sr) => sr.stageId === stageId) as StageRun;
    /** TEST_WORKFLOW_YAML with an E2E command stage running `command` against the service. */
    const serveStage = (command: string) =>
      withCommandStage(
        `    serve: true\n    verify:\n      commands: [${JSON.stringify(command)}]\n`,
      );
    /**
     * The fake docker's calls in short: `run <script>`, or the arguments (`rm -f <name>`). The
     * agents here never run `ares1-run`, so none of them has docker look for its containers
     * (`ps -aq --filter name=ares1-<Run id>-`) once it ends: that is `ares1-run for the agents`'.
     */
    const callsOf = (docker: FakeDocker) =>
      docker
        .calls()
        .map((call) => (call.args[0] === 'run' ? `run ${call.args.at(-1)}` : call.args.join(' ')));
    /** GET `url` on a connection of its own: the status and the body. */
    const httpGet = (url: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        get(url, { agent: false }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        }).on('error', reject);
      });
    /**
     * Whether neither the service SERVICE_SCRIPT recorded nor the `sleep` it started is left. In
     * the fake docker's container it leads no group (the docker CLI does), so `groupGone` would
     * say nothing.
     */
    const serviceGone = (service: ServiceSeen) =>
      [service.pgid, service.child].every((pid) => {
        if (pid === null) return true;
        try {
          process.kill(pid, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === 'ESRCH';
        }
      });

    it("starts a command stage's service in the container, its port published here, and runs the commands in its network", async () => {
      const s = serviceScripts();
      const docker = await inContainer({ workflow: serveStage(s.client()) });
      setServe(s.startCommand, { readyPath: '/health' });
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      const e2e = stageRun(run.id, 'e2e');
      expect(e2e.status).toBe('passed');
      const name = serviceContainerName(run.id, e2e.id);
      const [service] = s.services() as [ServiceSeen];
      const { port } = service;
      const url = `http://127.0.0.1:${port}`;

      // docker run -p, the same port inside and here, labelled as this Master's.
      const serving = docker.runs().find((r) => r.name === name);
      expect(serving).toMatchObject({
        image: IMAGE,
        script: s.startCommand,
        publish: `127.0.0.1:${port}:${port}`,
        network: null,
      });
      const home = serviceContainerLabels((h as Harness).master.paths.home);
      expect(serving?.labels).toEqual([`ares1.home=${home['ares1.home']}`]);
      expect(serving?.envFile?.content).toContain(`PORT=${port}\n`);
      expect(serving?.envFile?.content).toContain(`ARES1_SERVICE_URL=${url}\n`);
      expect(serving?.envFile?.content).toContain(`TOKEN=${SECRET}\n`);
      expect(JSON.stringify(serving?.args)).not.toContain(SECRET);
      // The Run's temporary directory, mounted at its own path, is its TMPDIR as the commands'.
      const runTmp = join((h as Harness).master.paths.tmpDir, run.id);
      const worktree = store().getRun(run.id).worktreePath as string;
      expect(mounts(serving?.args ?? [])).toEqual([
        `${worktree}:${worktree}`,
        `${runTmp}:${runTmp}`,
      ]);
      expect(serving?.envFile?.content).toContain(`\nTMPDIR=${runTmp}\n`);
      expect(service.url).toBe(url);

      // The command, in a container of its own that joins the service's, reached it at that address.
      const client = docker.runs().find((r) => r.script === s.client());
      expect(client).toMatchObject({ image: IMAGE, network: `container:${name}`, publish: null });
      expect(client?.envFile?.content).toContain(`ARES1_SERVICE_URL=${url}\n`);
      expect(client?.envFile?.content).toContain(`PORT=${port}\n`);
      expect(mounts(client?.args ?? [])).toEqual([
        `${worktree}:${worktree}`,
        `${runTmp}:${runTmp}`,
      ]);
      expect(client?.envFile?.content).toContain(`\nTMPDIR=${runTmp}\n`);
      expect(s.answers()).toEqual([
        { port: String(port), status: 200, body: `hello from ${port}/hello` },
      ]);
      // The coding stage's checks joined no network and got no service.
      const verify = docker.runs().find((r) => r.script === 'grep -q ok feature.txt');
      expect(verify?.network).toBeNull();
      expect(verify?.envFile?.content).not.toContain('PORT=');

      // A container of that name left behind went first, and the service's once the commands ended.
      expect(callsOf(docker)).toEqual([
        'run grep -q ok feature.txt',
        `rm -f ${name}`,
        `run ${s.startCommand}`,
        `run ${s.client()}`,
        `rm -f ${name}`,
      ]);
      expect(serviceGone(service)).toBe(true);
      const log = readFileSync(serveLog(run.id, e2e.id), 'utf8');
      expect(log).toContain(`$ ${s.startCommand}`);
      expect(log.indexOf('request /health')).toBeGreaterThan(-1);
      expect(log.indexOf('request /health')).toBeLessThan(log.indexOf('request /hello'));
      expect(
        store()
          .listEvents(run.id)
          .filter((e) => e.type === 'stage.service_ready')
          .map((e) => e.data),
      ).toEqual([{ stageId: 'e2e', stageRunId: e2e.id, url }]);
    });

    it("starts an acceptance stage's service in the container, which its agent here reaches at $ARES1_SERVICE_URL", async () => {
      const s = serviceScripts();
      const docker = await inContainer({
        agents: ACCEPT_AGENTS_YAML,
        workflow: acceptWorkflow('    serve: true\n'),
      });
      let answer: { status: number; body: string } | null = null;
      (h as Harness).scripts.acceptor = async (ctx) => {
        answer = await httpGet(`${ctx.input.env?.ARES1_SERVICE_URL}/hello`);
        return acceptance();
      };
      setServe(s.startCommand);
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'completed');
      const accept = stageRun(run.id, 'accept');
      expect(accept.status).toBe('passed');
      const name = serviceContainerName(run.id, accept.id);
      const [service] = s.services() as [ServiceSeen];
      const { port } = service;
      expect(answer).toEqual({ status: 200, body: `hello from ${port}/hello` });
      const [call] = (h as Harness).fake.calls.filter((c) => c.model === 'acceptor');
      expect(call?.env?.ARES1_SERVICE_URL).toBe(`http://127.0.0.1:${port}`);
      expect(call?.env?.PORT).toBe(String(port));
      expect(docker.runs().find((r) => r.name === name)?.publish).toBe(`127.0.0.1:${port}:${port}`);
      expect(callsOf(docker)).toEqual([
        'run grep -q ok feature.txt',
        `rm -f ${name}`,
        `run ${s.startCommand}`,
        `rm -f ${name}`,
      ]);
      expect(serviceGone(service)).toBe(true);
    });

    it("has the acceptance agent's ares1-run join the service container's network, to reach it at $ARES1_SERVICE_URL too", async () => {
      const s = serviceScripts();
      const docker = await inContainer({
        agents: ACCEPT_AGENTS_YAML,
        workflow: acceptWorkflow('    serve: true\n'),
      });
      let script = '';
      let ran: { status: number | null; output: string } | null = null;
      (h as Harness).scripts.acceptor = (ctx) => {
        const env = ctx.input.env as NodeJS.ProcessEnv;
        const first = (env.PATH ?? '').split(delimiter)[0] as string;
        script = readFileSync(join(first, 'ares1-run'), 'utf8');
        // An E2E test of the project's, through ares1-run, against the service.
        const r = spawnSync('/bin/sh', ['-c', `ares1-run '${s.client()}'`], {
          cwd: ctx.input.workdir,
          env,
          encoding: 'utf8',
        });
        ran = { status: r.status, output: `${r.stdout}${r.stderr}` };
        return acceptance();
      };
      setServe(s.startCommand);
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'completed');
      const name = serviceContainerName(run.id, stageRun(run.id, 'accept').id);
      expect(script).toContain(` --network container:${name} `);
      expect(ran).toEqual({ status: 0, output: '' });
      const [service] = s.services() as [ServiceSeen];
      expect(s.answers()).toEqual([
        { port: String(service.port), status: 200, body: `hello from ${service.port}/hello` },
      ]);
      const [agentRun] = docker.runs().filter((r) => r.name.startsWith(`ares1-${run.id}-`));
      expect(agentRun?.network).toBe(`container:${name}`);
      // Its own container publishes nothing: the service's port is published by the service's.
      expect(agentRun?.publish).toBeNull();
      // The prompt says the service is reached through ares1-run too.
      const [attempt] = store()
        .listRunAttempts(run.id)
        .filter((a) => a.model === 'acceptor');
      expect(attempt?.prompt).toContain(
        '`ares1-run` 起的容器共用服务容器的网络，所以 `$ARES1_SERVICE_URL` 在本机和 `ares1-run` 里都能连上',
      );
    });

    it.each(['pause', 'cancel', 'stop'] as const)(
      "removes the service's container after a %s while its commands run",
      async (how) => {
        const s = serviceScripts();
        const docker = await inContainer({ workflow: serveStage(`${s.client()} && sleep 30`) });
        const t = h as Harness;
        setServe(s.startCommand);
        const run = t.run();
        await waitFor(() => s.answers().length === 1, 'the command to reach the service');
        const name = serviceContainerName(run.id, stageRun(run.id, 'e2e').id);
        const service = s.services()[0] as ServiceSeen;
        expect(serviceGone(service)).toBe(false);
        expect(callsOf(docker).filter((c) => c === `rm -f ${name}`)).toHaveLength(1);
        if (how === 'pause') {
          expect((await t.master.engine.pause(run.id)).status).toBe('paused');
        } else if (how === 'cancel') {
          expect((await t.master.engine.cancel(run.id)).status).toBe('cancelled');
        } else {
          await t.close();
          h = undefined;
        }
        // Once it returns: the service is gone, and so is its container.
        expect(serviceGone(service)).toBe(true);
        expect(callsOf(docker).slice(-1)).toEqual([`rm -f ${name}`]);
        expect(callsOf(docker).filter((c) => c === `rm -f ${name}`)).toHaveLength(2);
      },
    );

    it('blocks on the environment without a rollback when docker is not found, and starts the service once it is', async () => {
      const s = serviceScripts();
      const docker = fakeDocker();
      const at = notYet();
      await inContainer({
        fake: docker,
        docker: at,
        verifyCommands: [],
        workflow: serveStage(s.client()),
      });
      setServe(s.startCommand);
      const { engine } = (h as Harness).master;
      const run = (h as Harness).run();
      const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
      const e2e = stageRun(run.id, 'e2e');
      expect(blocked.blocked).toMatchObject({
        kind: 'environment',
        container: 'docker',
        missing: at,
        image: IMAGE,
        stageRunId: e2e.id,
      });
      expect(blocked.blocked?.message).toContain(
        `本机找不到 docker（${at}）：这个仓库登记了镜像 ${IMAGE}，服务启动命令 \`${s.startCommand}\`要在它的容器里执行，没有 docker 就没法运行。`,
      );
      expect(e2e.status).toBe('executing');
      expect(types(run.id)).not.toContain('stage.rollback');
      expect(types(run.id)).toContain('stage.service_not_ready');
      expect(docker.calls()).toEqual([]);
      expect(s.services()).toEqual([]);

      installDocker(docker, at);
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      expect(stageRun(run.id, 'e2e')).toMatchObject({ id: e2e.id, status: 'passed' });
      expect(s.answers()).toHaveLength(1);
      expect((h as Harness).fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer']);
    });

    it('blocks on the environment without a rollback when docker cannot run the image, and goes on once the image changes', async () => {
      const s = serviceScripts();
      const docker = await inContainer({
        image: FAKE_DOCKER_MISSING_IMAGE,
        verifyCommands: [],
        workflow: serveStage(s.client()),
      });
      setServe(s.startCommand);
      const { engine } = (h as Harness).master;
      const run = (h as Harness).run();
      const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
      const e2e = stageRun(run.id, 'e2e');
      expect(blocked.blocked).toMatchObject({
        kind: 'environment',
        container: 'image',
        missing: FAKE_DOCKER_MISSING_IMAGE,
        image: FAKE_DOCKER_MISSING_IMAGE,
        stageRunId: e2e.id,
      });
      expect(blocked.blocked?.message).toContain(
        `docker 没能用镜像 ${FAKE_DOCKER_MISSING_IMAGE} 运行容器（退出码 125），服务启动命令 \`${s.startCommand}\`没有运行`,
      );
      expect(e2e.status).toBe('executing');
      expect(types(run.id)).not.toContain('stage.rollback');
      const name = serviceContainerName(run.id, e2e.id);
      // Removed after docker gave up too, whatever it left.
      expect(callsOf(docker)).toEqual([`rm -f ${name}`, `run ${s.startCommand}`, `rm -f ${name}`]);

      store().updateRepo((h as Harness).repo.id, { container: { image: IMAGE } });
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      expect(stageRun(run.id, 'e2e')).toMatchObject({ id: e2e.id, status: 'passed' });
      expect(s.answers()).toHaveLength(1);
    });

    it("blocks on the environment when the image lacks the start command's program", async () => {
      const s = serviceScripts();
      await inContainer({ verifyCommands: [], workflow: serveStage(s.client()) });
      setServe(`${MISSING} --port "$PORT"`);
      const run = (h as Harness).run();
      const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
      expect(blocked.blocked).toMatchObject({
        kind: 'environment',
        container: 'program',
        missing: MISSING,
        image: IMAGE,
      });
      expect(blocked.blocked?.message).toContain(
        `镜像 ${IMAGE} 里找不到 \`${MISSING}\`：服务启动命令 \`${MISSING} --port "$PORT"\`在容器里的退出码是 127`,
      );
      expect(stageRun(run.id, 'e2e').status).toBe('executing');
      expect(types(run.id)).not.toContain('stage.rollback');
    });

    it('still goes back to on_fail when the service in the container exits for the code', async () => {
      const s = serviceScripts();
      const docker = await inContainer({
        verifyCommands: [],
        // Back to coding on failure, one rollback allowed.
        workflow: commandOnFail(s.client()).replace(
          '    kind: command\n',
          '    kind: command\n    serve: true\n',
        ),
      });
      setServe('echo "boom: the service cannot start" >&2; exit 3');
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'failed');
      const e2e = stageRun(run.id, 'e2e');
      expect(e2e).toMatchObject({ status: 'failed', failReason: 'check' });
      expect(e2e.failFeedback).toContain('进程提前退出，退出码 3');
      expect(e2e.failFeedback).toContain('boom: the service cannot start');
      expect(types(run.id)).toContain('stage.rollback');
      expect(types(run.id)).not.toContain('run.blocked');
      // Each round's container removed after it exited.
      const name = serviceContainerName(run.id, e2e.id);
      expect(callsOf(docker).slice(0, 3)).toEqual([
        `rm -f ${name}`,
        'run echo "boom: the service cannot start" >&2; exit 3',
        `rm -f ${name}`,
      ]);
    });

    /**
     * `commandOnFail` running `first` then `second` against the service: back to coding on
     * failure, one rollback allowed.
     */
    const serveCommands = (first: string, second: string) =>
      commandOnFail(first)
        .replace(
          `commands: [${JSON.stringify(first)}]`,
          () => `commands: [${JSON.stringify(first)}, ${JSON.stringify(second)}]`,
        )
        .replace('    kind: command\n', '    kind: command\n    serve: true\n');

    /**
     * A Run whose E2E stage's service exits by itself between its two commands the first time:
     * the first command has it exit (`exit-now`) and waits until its container is gone from the
     * fake docker's list, so that the second, the client, cannot join its network. The next
     * round the first command does nothing, and the client reaches the service. Returns once the
     * Run completed, with the first round of E2E and its service's container.
     */
    const exitsBetweenCommands = async (config = '') => {
      const s = serviceScripts();
      const once = join(s.dir, 'once');
      const exitNow = join(s.dir, 'exit-now');
      const goOn = join(s.dir, 'go-on');
      const first = `if [ ! -f ${once} ]; then touch ${once} ${exitNow}; while [ ! -f ${goOn} ]; do sleep 0.02; done; fi`;
      const docker = await inContainer({
        verifyCommands: [],
        workflow: serveCommands(first, s.client()),
        config,
      });
      setServe(s.startCommand);
      const run = (h as Harness).run();
      await waitFor(() => existsSync(exitNow), 'the first command');
      const e2e = stageRun(run.id, 'e2e');
      const name = serviceContainerName(run.id, e2e.id);
      await waitFor(() => !docker.containers().includes(name), "the service's container to go");
      // Before the next round starts the service again.
      rmSync(exitNow);
      writeFile(goOn, '');
      const completed = await (h as Harness).waitStatus(run.id, 'completed');
      return { s, docker, run: completed, first, name, e2e: stageRun(run.id, 'e2e') };
    };

    it('goes back to on_fail, not blocking on the image, when the service exits between commands and the next cannot join its network', async () => {
      const { s, docker, run, first, name, e2e } = await exitsBetweenCommands();
      expect(run.blocked).toBeNull();
      expect(types(run.id)).not.toContain('run.blocked');
      expect(e2e).toMatchObject({ status: 'failed', failReason: 'check' });
      const feedback = e2e.failFeedback ?? '';
      expect(feedback).toContain(
        `服务在阶段中途退出了：启动命令 \`${s.startCommand}\` 起的服务（退出码 4）在这一阶段的命令跑完之前就结束了`,
      );
      expect(feedback).toContain(
        `之后的检查命令 \`${s.client()}\` 要加入服务容器的网络，因为容器已经不在而没能运行（docker 退出码 125）`,
      );
      expect(feedback).toContain('crash: the service exits by itself');
      expect(feedback).toMatch(/服务输出末尾：\n```\n/);
      expect(feedback).not.toContain(IMAGE);

      // Each command's result, and the service's exit as a failed check.
      const checks = store()
        .listChecks(run.id)
        .filter((c) => c.stageRunId === e2e.id);
      expect(checks.map((c) => [c.name, c.passed])).toEqual([
        [first, true],
        [s.client(), false],
        [`服务中途退出：${s.startCommand}`, false],
      ]);
      expect(checks[1]?.detail).toContain(`No such container: ${name}.`);
      expect(checks[2]?.detail).toBe(feedback);

      // Back to coding with that feedback, counted as the one rollback allowed.
      expect(
        store()
          .listEvents(run.id)
          .filter((e) => e.type === 'stage.rollback')
          .map((e) => e.data),
      ).toEqual([{ from: 'e2e', to: 'implement' }]);
      const coder = (h as Harness).fake.calls.filter((c) => c.model === 'coder');
      expect(coder).toHaveLength(2);
      expect(coder[1]?.prompt).toContain('服务在阶段中途退出了');
      expect(coder[1]?.prompt).toContain('crash: the service exits by itself');

      // The client tried to join the gone container, and so did the probe after its 125; the
      // container was removed all the same.
      const client = docker.runs().find((r) => r.script === s.client());
      expect(client?.network).toBe(`container:${name}`);
      expect(docker.runs().find((r) => r.script === ':')?.network).toBe(`container:${name}`);
      expect(callsOf(docker).slice(0, 6)).toEqual([
        `rm -f ${name}`,
        `run ${s.startCommand}`,
        `run ${first}`,
        `run ${s.client()}`,
        'run :',
        `rm -f ${name}`,
      ]);
      // The next round's service answered the client.
      const rounds = store()
        .listStageRuns(run.id)
        .filter((sr) => sr.stageId === 'e2e');
      expect(rounds.map((sr) => sr.status)).toEqual(['failed', 'passed']);
      expect(s.answers()).toHaveLength(1);
      expect(s.services().every(serviceGone)).toBe(true);
    });

    it('says the service exited in English', async () => {
      setLang('en');
      try {
        const { s, run, e2e } = await exitsBetweenCommands('language: en\n');
        expect(run.blocked).toBeNull();
        expect(e2e).toMatchObject({ status: 'failed', failReason: 'check' });
        const feedback = e2e.failFeedback ?? '';
        expect(feedback).toContain(
          `The service exited during the stage: the service its start command \`${s.startCommand}\` started ended (exit code 4)`,
        );
        expect(feedback).toContain(`(docker exit code 125)`);
        expect(feedback).toMatch(/End of the service's output:\n```\n/);
        expect(feedback).not.toMatch(/[一-鿿]/);
        const names = store()
          .listChecks(run.id)
          .filter((c) => c.stageRunId === e2e.id)
          .map((c) => c.name);
        expect(names).toContain(`The service exited: ${s.startCommand}`);
      } finally {
        setLang('zh');
      }
    });

    it('still blocks on the image when docker fails while the service runs', async () => {
      const s = serviceScripts();
      const docker = fakeDocker();
      // The first command has docker's daemon go down: the client and its probe exit 125.
      const breaks = `touch ${docker.daemonDown}`;
      await inContainer({
        fake: docker,
        verifyCommands: [],
        workflow: serveCommands(breaks, s.client()),
      });
      setServe(s.startCommand);
      const run = (h as Harness).run();
      const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
      const e2e = stageRun(run.id, 'e2e');
      expect(blocked.blocked).toMatchObject({
        kind: 'environment',
        container: 'image',
        missing: IMAGE,
        image: IMAGE,
        stageRunId: e2e.id,
      });
      expect(e2e.status).toBe('executing');
      expect(types(run.id)).not.toContain('stage.rollback');
      const name = serviceContainerName(run.id, e2e.id);
      expect(callsOf(docker)).toEqual([
        `rm -f ${name}`,
        `run ${s.startCommand}`,
        `run ${breaks}`,
        `run ${s.client()}`,
        'run :',
        `rm -f ${name}`,
      ]);
      expect(s.services().every(serviceGone)).toBe(true);
    });

    it('goes back to on_fail for a 125 a command exits with by itself while the service runs', async () => {
      const s = serviceScripts();
      const once = join(s.dir, 'once');
      const first = `if [ ! -f ${once} ]; then touch ${once}; exit 125; fi`;
      const docker = await inContainer({
        verifyCommands: [],
        workflow: serveCommands(first, s.client()),
      });
      setServe(s.startCommand);
      const run = (h as Harness).run();
      const completed = await (h as Harness).waitStatus(run.id, 'completed');
      expect(completed.blocked).toBeNull();
      expect(types(run.id)).not.toContain('run.blocked');
      const rounds = store()
        .listStageRuns(run.id)
        .filter((sr) => sr.stageId === 'e2e');
      expect(rounds.map((sr) => sr.status)).toEqual(['failed', 'passed']);
      expect(rounds[0]).toMatchObject({ failReason: 'check' });
      expect(rounds[0]?.failFeedback).toContain(`检查命令 \`${first}\` 未通过（退出码 125）`);
      expect(rounds[0]?.failFeedback).not.toContain('服务在阶段中途退出了');
      // `:` ran on the service's network, which it joined while the service ran.
      const name = serviceContainerName(run.id, rounds[0]?.id as string);
      const probe = docker.runs().find((r) => r.script === ':');
      expect(probe?.network).toBe(`container:${name}`);
      expect(callsOf(docker).slice(0, 5)).toEqual([
        `rm -f ${name}`,
        `run ${s.startCommand}`,
        `run ${first}`,
        'run :',
        `rm -f ${name}`,
      ]);
      expect(s.services().every(serviceGone)).toBe(true);
    });

    it("starts the service in the container when the Master's node is gone", async () => {
      const s = serviceScripts();
      const docker = await inContainer({
        workflow: serveStage(s.client()),
        master: { nodeMissing: () => true },
      });
      setServe(s.startCommand);
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      const name = serviceContainerName(run.id, stageRun(run.id, 'e2e').id);
      expect(docker.runs().find((r) => r.name === name)?.script).toBe(s.startCommand);
      expect(s.answers()).toHaveLength(1);
      expect(types(run.id)).not.toContain('run.blocked');
    });

    it('says so in English', async () => {
      setLang('en');
      try {
        const s = serviceScripts();
        const docker = fakeDocker();
        const at = notYet();
        await inContainer({
          fake: docker,
          docker: at,
          verifyCommands: [],
          workflow: serveStage(s.client()),
          config: 'language: en\n',
        });
        setServe(s.startCommand);
        const { engine } = (h as Harness).master;
        const run = (h as Harness).run();
        const noDocker = await (h as Harness).waitStatus(run.id, 'blocked');
        expect(noDocker.blocked?.message).toContain(
          `docker (${at}) is not found on this machine: this repo registered the image ${IMAGE}, and the service's start command \`${s.startCommand}\` runs in a container of it, which takes docker.`,
        );
        expect(noDocker.blocked?.message).not.toMatch(/[一-鿿]/);

        installDocker(docker, at);
        store().updateRepo((h as Harness).repo.id, {
          container: { image: FAKE_DOCKER_MISSING_IMAGE },
        });
        expect(engine.checkEnvironment()).toEqual([run.id]);
        await waitFor(
          () => store().getRun(run.id).blocked?.container === 'image',
          'the block on the image',
        );
        const noImage = store().getRun(run.id).blocked?.message ?? '';
        expect(noImage).toContain(
          `docker could not run a container of the image ${FAKE_DOCKER_MISSING_IMAGE} (exit code 125), so the service's start command \`${s.startCommand}\` did not run`,
        );
        expect(noImage).not.toMatch(/[一-鿿]/);
      } finally {
        setLang('zh');
      }
    });

    describe('leftover service containers', () => {
      const LEFT_RUN = serviceContainerName('run-0123456789', 'stage-0123456789');
      /** A command's container, named as `runInContainer` names them. */
      const COMMAND = 'ares1-0123456789abcdef';
      const ANOTHER = serviceContainerName('run-9876543210', 'stage-9876543210');
      /** The labels of another Master's containers on this machine. */
      const otherHome = () => serviceContainerLabels(tmpDir('ares1-other-home-'));
      /** Closes the harness and opens a Master on its home and repo again. */
      const restart = async () => {
        const { home, repoDir } = h as Harness;
        await (h as Harness).close();
        h = await harness({ home, repoDir });
      };

      it('removes the service containers the last Master left when the next one starts, and no other', async () => {
        const docker = await inContainer({ verifyCommands: [] });
        const { home, repo } = h as Harness;
        const mine = serviceContainerLabels(home);
        const leftTrial = trialServiceContainerName(repo.id, 'dead01');
        docker.addContainer(LEFT_RUN, mine);
        docker.addContainer(leftTrial, mine);
        docker.addContainer(COMMAND, mine);
        docker.addContainer(ANOTHER, otherHome());
        await restart();

        await waitFor(() => docker.containers().length === 2, 'the leftover containers to go');
        // A command's container and another Master's stay.
        expect(docker.containers()).toEqual([ANOTHER, COMMAND].sort());
        expect(callsOf(docker)).toEqual([
          `ps -a --filter label=ares1.home=${mine['ares1.home']} --filter name=ares1- --format {{.Names}}`,
          `rm -f ${LEFT_RUN}`,
          `rm -f ${leftTrial}`,
        ]);
      });

      it('keeps the service container of a Run executing, which its stage removes as it ends', async () => {
        const s = serviceScripts();
        const gate = tmpDir('ares1-gate-');
        const docker = await inContainer({
          verifyCommands: [],
          workflow: serveStage(`while [ ! -f ${gate}/go ]; do sleep 0.02; done`),
        });
        setServe(s.startCommand);
        docker.addContainer(LEFT_RUN, serviceContainerLabels((h as Harness).home));
        const run = (h as Harness).run();
        await waitFor(() => docker.runs().some((r) => r.network !== null), 'the E2E command');
        const name = serviceContainerName(run.id, stageRun(run.id, 'e2e').id);
        expect(docker.containers()).toContain(name);

        expect(await (h as Harness).master.sweepServiceContainers()).toEqual([LEFT_RUN]);
        expect(docker.containers()).toContain(name);
        expect(docker.containers()).not.toContain(LEFT_RUN);

        writeFile(join(gate, 'go'), '');
        await (h as Harness).waitStatus(run.id, 'waiting_approval');
        expect(stageRun(run.id, 'e2e').status).toBe('passed');
        // The command's container went with --rm, the service's with rm -f.
        expect(docker.containers()).toEqual([]);
      });

      it('calls no docker when no repo registered an image', async () => {
        const docker = fakeDocker();
        h = await harness({ config: `bins:\n  docker: ${JSON.stringify(docker.bin)}\n` });
        docker.addContainer(LEFT_RUN, serviceContainerLabels(h.home));
        await restart();
        expect(await (h as Harness).master.sweepServiceContainers()).toEqual([]);
        expect(docker.calls()).toEqual([]);
        expect(docker.containers()).toEqual([LEFT_RUN]);
        expect(store().serviceContainersUsed).toBe(false);
      });

      /**
       * A harness whose repo ran a `serve: true` stage in a container of its image, then dropped
       * the image; the service's container went as the stage ended. Returns the fake docker.
       */
      const servedThenDropped = async (): Promise<FakeDocker> => {
        const s = serviceScripts();
        const docker = await inContainer({ verifyCommands: [], workflow: serveStage(s.client()) });
        setServe(s.startCommand);
        expect(store().serviceContainersUsed).toBe(false);
        const run = (h as Harness).run();
        await (h as Harness).waitStatus(run.id, 'waiting_approval');
        expect(store().serviceContainersUsed).toBe(true);
        expect(docker.containers()).toEqual([]);
        store().updateRepo((h as Harness).repo.id, { container: null });
        return docker;
      };

      it('still removes what a repo left once it dropped its image, then calls docker no more', async () => {
        const docker = await servedThenDropped();
        const mine = serviceContainerLabels((h as Harness).home);
        docker.addContainer(LEFT_RUN, mine);
        docker.addContainer(ANOTHER, otherHome());
        const before = callsOf(docker).length;
        await restart();

        await waitFor(() => !store().serviceContainersUsed, 'the mark to be cleared');
        expect(docker.containers()).toEqual([ANOTHER]);
        expect(callsOf(docker).slice(before)).toEqual([
          `ps -a --filter label=ares1.home=${mine['ares1.home']} --filter name=ares1- --format {{.Names}}`,
          `rm -f ${LEFT_RUN}`,
        ]);
        // Nothing left of this home's: the next sweeps look no more.
        docker.addContainer(LEFT_RUN, mine);
        const after = docker.calls().length;
        expect(await (h as Harness).master.sweepServiceContainers()).toEqual([]);
        expect(docker.calls()).toHaveLength(after);
        expect(docker.containers()).toContain(LEFT_RUN);
      });

      it('keeps the mark while a leftover cannot be removed, and tries it again', async () => {
        const docker = await servedThenDropped();
        docker.addContainer(LEFT_RUN, serviceContainerLabels((h as Harness).home), {
          rmFails: true,
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          await restart();
          await waitFor(
            () => warn.mock.calls.some(([message]) => String(message).startsWith('[容器]')),
            'the warning',
          );
        } finally {
          warn.mockRestore();
        }
        expect(store().serviceContainersUsed).toBe(true);
        await expect((h as Harness).master.sweepServiceContainers()).rejects.toThrow(LEFT_RUN);
        expect(callsOf(docker).filter((call) => call === `rm -f ${LEFT_RUN}`)).toHaveLength(2);
        expect(store().serviceContainersUsed).toBe(true);

        // Removable at last: the mark goes with it.
        docker.addContainer(LEFT_RUN, serviceContainerLabels((h as Harness).home));
        expect(await (h as Harness).master.sweepServiceContainers()).toEqual([LEFT_RUN]);
        expect(store().serviceContainersUsed).toBe(false);
      });

      it('warns about a leftover it cannot remove, which the next sweep tries again', async () => {
        const docker = await inContainer({ verifyCommands: [] });
        docker.addContainer(LEFT_RUN, serviceContainerLabels((h as Harness).home), {
          rmFails: true,
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          await restart();
          const warned = () =>
            warn.mock.calls
              .map(([message]) => String(message))
              .filter((m) => m.startsWith('[容器]'));
          await waitFor(() => warned().length > 0, 'the warning');
          expect(warned()).toEqual([
            `[容器] 补删服务留下的容器失败：1 个容器没删掉，下次再试：\n${LEFT_RUN}: Error response from daemon: cannot remove container "/${LEFT_RUN}": could not kill: permission denied (docker rm)`,
          ]);
        } finally {
          warn.mockRestore();
        }
        expect(docker.containers()).toEqual([LEFT_RUN]);
        await expect((h as Harness).master.sweepServiceContainers()).rejects.toThrow(LEFT_RUN);
        expect(callsOf(docker).filter((call) => call === `rm -f ${LEFT_RUN}`)).toHaveLength(2);
      });

      it('kills the docker call of a sweep under way when the Master stops', async () => {
        const dir = tmpDir('ares1-docker-');
        const pidFile = join(dir, 'pid');
        const bin = join(dir, 'docker');
        writeFile(bin, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`);
        chmodSync(bin, 0o755);
        await inContainer({ docker: bin, verifyCommands: [] });
        const sweeping = (h as Harness).master.sweepServiceContainers();
        // A second call joins it.
        expect((h as Harness).master.sweepServiceContainers()).toBe(sweeping);
        await waitFor(
          () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '',
          'docker ps',
        );
        const pid = Number(readFileSync(pidFile, 'utf8'));
        await (h as Harness).close();
        expect(await sweeping).toEqual([]);
        await waitFor(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        }, 'docker ps to be killed');
      });
    });
  });

  it('blocks on the environment without a rework when docker cannot run the image, and goes on once the image changes', async () => {
    const sent: string[] = [];
    await inContainer({
      image: FAKE_DOCKER_MISSING_IMAGE,
      master: { notice: (title) => sent.push(title) },
    });
    const { engine } = (h as Harness).master;
    const run = (h as Harness).run();
    const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({
      kind: 'environment',
      container: 'image',
      missing: FAKE_DOCKER_MISSING_IMAGE,
      image: FAKE_DOCKER_MISSING_IMAGE,
    });
    expect(blocked.blocked?.message).toContain(
      `docker 没能用镜像 ${FAKE_DOCKER_MISSING_IMAGE} 运行容器（退出码 125），检查命令 \`grep -q ok feature.txt\`没有运行`,
    );
    const event = store()
      .listEvents(run.id)
      .find((e) => e.type === 'run.blocked');
    expect(noticeFor(event as never, run.goal)?.title).toBe(
      `Run 卡住了：镜像 ${FAKE_DOCKER_MISSING_IMAGE} 用不了`,
    );
    // No rework: the agent's work waits in the worktree for its checks.
    const [task] = store().listRunTasks(run.id) as [Task];
    expect(task).toMatchObject({ status: 'verifying', retries: 0 });
    expect(
      store()
        .listAttempts(task.id)
        .map((a) => a.outcome),
    ).toEqual([null]);
    expect(types(run.id)).not.toContain('task.rework');

    // Nothing on this machine tells when the image is fixed.
    expect(engine.checkEnvironment()).toEqual([]);
    store().updateRepo((h as Harness).repo.id, { container: { image: IMAGE } });
    expect(engine.checkEnvironment()).toEqual([run.id]);
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(store().getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
    expect((h as Harness).fake.calls.filter((c) => c.model === 'coder')).toHaveLength(1);
    expect(resumedData(run.id)).toEqual([
      {
        reason: 'image',
        missing: FAKE_DOCKER_MISSING_IMAGE,
        container: 'image',
        image: FAKE_DOCKER_MISSING_IMAGE,
      },
    ]);
    expect(types(run.id)).toContain('task.verify_resumed');
  });

  it('reworks rather than blocks when a verify command exits 125 by itself, the image running `:`', async () => {
    const docker = await inContainer({
      verifyCommands: ['grep -q ok feature.txt || exit 125'],
      master: { recheckBaseline: true },
    });
    // main passes the command, so that its recheck on the base commit finds the failure the
    // Run's own, which a rework fixes.
    const { repoDir } = h as Harness;
    writeFile(join(repoDir, 'feature.txt'), 'ok\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', 'main has feature.txt');
    let calls = 0;
    (h as Harness).scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), ++calls === 1 ? 'wrong\n' : 'ok\n');
      return done();
    };
    const run = (h as Harness).run();
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
    const [task] = store().listRunTasks(run.id) as [Task];
    expect(task).toMatchObject({ status: 'passed', retries: 1 });
    expect(types(run.id)).not.toContain('run.blocked');
    const rework = store()
      .listEvents(run.id)
      .find((e) => e.type === 'task.rework');
    expect(String(rework?.data.feedback)).toContain(
      '检查命令 `grep -q ok feature.txt || exit 125` 未通过（退出码 125）',
    );
    // The failed command is rechecked on the base commit in a worktree of its own, in a
    // container too: those are not the Run's.
    await (h as Harness).master.engine.targetChecksIdle();
    const worktree = store().getRun(run.id).worktreePath;
    const runs = docker.runs().filter((r) => r.args[r.args.indexOf('-w') + 1] === worktree);
    expect(runs.map((r) => r.script)).toEqual([
      'grep -q ok feature.txt || exit 125',
      ':',
      'grep -q ok feature.txt || exit 125',
    ]);
  });

  it('blocks on the environment when the image lacks the program, whether or not this machine has it', async () => {
    const imageTools = tmpDir('ares1-image-tools-');
    const docker = fakeDocker({ path: `${imageTools}:/usr/bin:/bin` });
    await inContainer({ fake: docker, verifyCommands: [`${MISSING} --check`] });
    const { engine } = (h as Harness).master;
    const run = (h as Harness).run();
    const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({
      kind: 'environment',
      container: 'program',
      missing: MISSING,
      image: IMAGE,
    });
    expect(blocked.blocked?.message).toContain(
      `镜像 ${IMAGE} 里找不到 \`${MISSING}\`：检查命令 \`${MISSING} --check\`在容器里的退出码是 127`,
    );
    const [task] = store().listRunTasks(run.id) as [Task];
    expect(task).toMatchObject({ status: 'verifying', retries: 0 });

    // On this machine's PATH, which says nothing about the image's.
    const local = tmpDir('ares1-tool-');
    writeFile(join(local, MISSING), '#!/bin/sh\nexit 0\n');
    chmodSync(join(local, MISSING), 0o755);
    vi.stubEnv('PATH', `${local}:${process.env.PATH}`);
    expect(engine.checkEnvironment()).toEqual([]);

    // Installed in the image, and retried by hand.
    writeFile(join(imageTools, MISSING), '#!/bin/sh\nexit 0\n');
    chmodSync(join(imageTools, MISSING), 0o755);
    await engine.retry(run.id);
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(store().getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
    expect(types(run.id)).not.toContain('task.rework');
  });

  it('still reworks when the program is in the image and the 127 comes from inside it', async () => {
    await inContainer({ verifyCommands: [`sh -c 'grep -q ok feature.txt || ${MISSING}'`] });
    let calls = 0;
    (h as Harness).scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), ++calls === 1 ? 'wrong\n' : 'ok\n');
      return done();
    };
    const run = (h as Harness).run();
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
    expect(store().listRunTasks(run.id)[0]?.retries).toBe(1);
    expect(types(run.id)).not.toContain('run.blocked');
  });

  it('blocks before running anything when docker is not found, and goes on once it is', async () => {
    const docker = fakeDocker();
    const at = notYet();
    await inContainer({ fake: docker, docker: at, setupCommands: ['test -n "$TOKEN"'] });
    const { engine } = (h as Harness).master;
    const run = (h as Harness).run();
    const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
    expect(blocked).toMatchObject({
      worktreePath: null,
      error: null,
      blocked: { kind: 'environment', container: 'docker', missing: at, image: IMAGE },
    });
    expect(blocked.blocked?.message).toContain(
      `本机找不到 docker（${at}）：这个仓库登记了镜像 ${IMAGE}，准备命令 \`test -n "$TOKEN"\`要在它的容器里执行`,
    );
    expect(blocked.blocked?.message).toContain('bins.docker');
    expect((h as Harness).fake.calls).toEqual([]);

    // Still not there: nothing changes.
    expect(engine.checkEnvironment()).toEqual([]);
    installDocker(docker, at);
    expect(engine.checkEnvironment()).toEqual([run.id]);
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(docker.runs().map((r) => r.script)).toEqual([
      'test -n "$TOKEN"',
      'grep -q ok feature.txt',
    ]);
    expect(resumedData(run.id)).toEqual([
      { reason: 'found', missing: at, container: 'docker', image: IMAGE },
    ]);
  });

  it('blocks rather than reworks when the agent reports its task incomplete without docker, and starts it over once docker is found', async () => {
    const docker = fakeDocker();
    const at = notYet();
    await inContainer({ fake: docker, docker: at });
    (h as Harness).scripts.coder = givesUpOnce();
    const { engine } = (h as Harness).master;
    const run = (h as Harness).run();
    const blocked = await (h as Harness).waitStatus(run.id, 'blocked');
    expect(blocked.blocked).toMatchObject({
      kind: 'environment',
      container: 'docker',
      missing: at,
      image: IMAGE,
    });
    expect(blocked.blocked?.message).toContain(
      `本机找不到 docker（${at}）：Agent 报告没有完成，而这个仓库登记了镜像 ${IMAGE}`,
    );
    const [task] = store().listRunTasks(run.id) as [Task];
    expect(task).toMatchObject({ status: 'pending', retries: 0 });
    expect(existsSync(join(blocked.worktreePath as string, 'half.txt'))).toBe(false);
    expect(types(run.id)).not.toContain('task.rework');

    installDocker(docker, at);
    expect(engine.checkEnvironment()).toEqual([run.id]);
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect((h as Harness).fake.calls.filter((c) => c.model === 'coder')).toHaveLength(2);
    expect(store().getTask(task.id)).toMatchObject({ status: 'passed', retries: 0 });
  });

  it("does not hold a container's commands back when the Master's node is gone, the merge's checks included", async () => {
    const docker = await inContainer({
      setupCommands: ['true'],
      master: { nodeMissing: () => true },
    });
    const run = (h as Harness).run();
    await (h as Harness).waitStatus(run.id, 'waiting_approval');
    expect(docker.runs().map((r) => r.script)).toEqual(['true', 'grep -q ok feature.txt']);

    // The target branch moved: the merge checks what it brought in, in the container as well.
    const { repoDir } = h as Harness;
    writeFile(join(repoDir, 'other.txt'), 'from main\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', 'main moved');
    (h as Harness).master.engine.approve(run.id);
    await (h as Harness).waitStatus(run.id, 'completed');
    expect(docker.runs().map((r) => r.script)).toEqual([
      'true',
      'grep -q ok feature.txt',
      'grep -q ok feature.txt',
    ]);
    expect(types(run.id)).toContain('merge.synced');
    expect(types(run.id)).not.toContain('run.blocked');
  });

  describe('ares1-run for the agents', () => {
    /** What an agent found of ares1-run, and how the command it ran through it went. */
    interface RunSeen {
      /** The first directory of its PATH. */
      first: string;
      /** Where its shell finds ares1-run. */
      found: string;
      script: string;
      envFile: string;
      workdir: string;
      /** Its TMPDIR. */
      tmp: string | undefined;
      status: number | null;
      output: string;
    }
    let seen: Map<string, RunSeen>;
    let paths: Map<string, string>;
    /** Records the agent `model`'s PATH; when it has ares1-run, runs `command` through it. */
    const callRun = (model: string, ctx: FakeContext, command?: string) => {
      const env = ctx.input.env as NodeJS.ProcessEnv;
      paths.set(model, env.PATH ?? '');
      if (command === undefined) return;
      const first = (env.PATH ?? '').split(delimiter)[0] as string;
      const ran = spawnSync('/bin/sh', ['-c', `ares1-run '${command}'`], {
        cwd: ctx.input.workdir,
        env,
        encoding: 'utf8',
      });
      seen.set(model, {
        first,
        found: spawnSync('/bin/sh', ['-c', 'command -v ares1-run'], {
          env,
          encoding: 'utf8',
        }).stdout.trim(),
        script: readFileSync(join(first, 'ares1-run'), 'utf8'),
        envFile: readFileSync(join(dirname(first), 'env'), 'utf8'),
        workdir: ctx.input.workdir,
        tmp: env.TMPDIR,
        status: ran.status,
        output: `${ran.stdout}${ran.stderr}`,
      });
    };
    /** Where the coder's container writes what it got: outside the worktree, which is committed. */
    const out = tmpDir('ares1-run-out-');
    const CODER = `printf %s "$TOKEN|$HOME|$CI|$TMPDIR" > ${join(out, 'seen.txt')} && echo ok > feature.txt`;
    const REVIEWER = 'grep -q ok feature.txt';
    const ACCEPTOR = 'test -n "$ARES1_SERVICE_URL" && test -n "$PORT" && grep -q ok feature.txt';

    it('gives the coding, review and acceptance agents ares1-run first in PATH, which runs their commands through docker run in the image', async () => {
      seen = new Map();
      paths = new Map();
      const service = serviceScripts();
      const docker = await inContainer({
        agents: `${ASSESS_AGENTS_YAML}  acceptor:\n    cli: fake\n    model: acceptor\n`,
        workflow: acceptWorkflow('    serve: true\n').replace(
          'stages:\n',
          'stages:\n  - id: assess\n    name: 需求评估\n    kind: assess\n    agent: assessor\n',
        ),
        scripts: {
          assessor: (ctx) => {
            callRun('assessor', ctx);
            return assessment('go');
          },
          coder: (ctx) => {
            callRun('coder', ctx, CODER);
            return done();
          },
          reviewer: (ctx) => {
            callRun('reviewer', ctx, REVIEWER);
            return review();
          },
          acceptor: (ctx) => {
            callRun('acceptor', ctx, ACCEPTOR);
            return acceptance();
          },
        },
      });
      // A variable for docker itself, which must not change where docker runs the container.
      writeRepoEnv((h as Harness).master.paths, (h as Harness).repo.id, {
        TOKEN: SECRET,
        DOCKER_HOST: 'tcp://repo-docker.invalid:2375',
      });
      setServe(service.startCommand);
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'completed');
      const { agentRunDir } = (h as Harness).master.paths;
      const dir = runScriptDir(agentRunDir, run.id);

      for (const model of ['coder', 'reviewer', 'acceptor']) {
        const s = seen.get(model) as RunSeen;
        expect(s.status, `${model}: ${s.output}`).toBe(0);
        // First in PATH, in the Run's directory under the data directory, not in the worktree.
        expect(s.first, model).toBe(join(dir, 'bin'));
        expect(s.found, model).toBe(join(dir, 'bin', 'ares1-run'));
        expect(s.first.startsWith(s.workdir), model).toBe(false);
        // The Run's own temporary directory, as the agents of a repo without an image get.
        expect(s.tmp, model).toBe(join((h as Harness).master.paths.tmpDir, run.id));
        // Neither the script nor its env-file holds a value, only the names.
        for (const text of [s.script, s.envFile]) {
          expect(text, model).not.toContain(SECRET);
          expect(text, model).not.toContain('repo-docker');
        }
        expect(s.envFile.split('\n'), model).toContain('TOKEN');
        expect(s.envFile, model).not.toContain('DOCKER_HOST');
        expect(s.script, model).toContain('unset DOCKER_HOST');
      }
      // The service's address by name for the acceptance only, which has one.
      expect(seen.get('acceptor')?.envFile.split('\n')).toEqual(
        expect.arrayContaining(['PORT', 'ARES1_SERVICE_URL']),
      );
      expect(seen.get('coder')?.envFile).not.toContain('ARES1_SERVICE_URL');
      // Not for the assessment, which only reads the code.
      expect(paths.get('assessor')).not.toContain(agentRunDir);
      expect(seen.has('assessor')).toBe(false);

      // Each ran through docker run in the image, as the Master's own commands do.
      const worktree = (seen.get('coder') as RunSeen).workdir;
      const runTmp = join((h as Harness).master.paths.tmpDir, run.id);
      const prefix = `ares1-${run.id}-`;
      const agentRuns = docker.runs().filter((r) => r.name.startsWith(prefix));
      expect(agentRuns.map((r) => r.script)).toEqual([CODER, REVIEWER, ACCEPTOR]);
      for (const call of agentRuns) {
        const { args } = call;
        expect(call.image).toBe(IMAGE);
        expect(args.slice(0, 3)).toEqual(['run', '--rm', '--init']);
        // The worktree, and the Run's temporary directory as the container's TMPDIR, as the
        // Master's commands of the Run have them.
        expect(mounts(args)).toEqual([`${worktree}:${worktree}`, `${runTmp}:${runTmp}`]);
        expect(call.envFile?.content).toContain(`\nTMPDIR=${runTmp}\n`);
        expect(args[args.indexOf('-w') + 1]).toBe(worktree);
        expect(args[args.indexOf('--user') + 1]).toBe(
          `${process.getuid?.()}:${process.getgid?.()}`,
        );
        expect(call.envFile?.path).toBe(join(dir, 'env'));
        expect(call.envFile?.mode).toBe(0o600);
        expect(call.byName.TOKEN).toBe(SECRET);
        expect(JSON.stringify(args)).not.toContain(SECRET);
        expect(call.cliDocker.DOCKER_HOST).toBeUndefined();
      }
      expect(readFileSync(join(out, 'seen.txt'), 'utf8')).toBe(`${SECRET}|/tmp|1|${runTmp}`);
      expect(agentRuns[2]?.byName.ARES1_SERVICE_URL).toBe(service.services()[0]?.url);
      // The Master's checks ran in containers of their own.
      expect(docker.runs().some((r) => r.script === 'grep -q ok feature.txt')).toBe(true);

      // Gone once each agent ended, its containers looked for and removed by name: each ran it.
      expect(existsSync(dir)).toBe(false);
      const swept = docker.calls().filter((c) => c.args[0] === 'ps');
      expect(swept.map((c) => c.args)).toEqual(
        Array(3).fill(['ps', '-aq', '--filter', `name=${prefix}`]),
      );
      // Never in a commit.
      const committed = git((h as Harness).repoDir, 'log', '--name-only', '--format=', 'main');
      expect(committed).toContain('feature.txt');
      expect(committed).not.toContain('ares1-run');
      expect(committed.split('\n')).not.toContain('env');

      // Their prompts say so, with the image; the assessment's does not.
      const prompts = new Map(
        store()
          .listRunAttempts(run.id)
          .map((a) => [a.model, a.prompt]),
      );
      for (const model of ['coder', 'reviewer', 'acceptor']) {
        const prompt = prompts.get(model) as string;
        expect(prompt, model).toContain('## 仓库的运行环境');
        expect(prompt, model).toContain(`这个仓库登记了容器镜像 \`${IMAGE}\` 作为运行环境`);
        expect(prompt, model).toContain('要通过 `ares1-run <命令>` 在仓库的运行环境里执行');
      }
      expect(prompts.get('coder')).toContain("比如 `ares1-run 'grep -q ok feature.txt'`");
      expect(prompts.get('acceptor')).toContain(
        '- 服务在它自己的容器里运行，端口映射到了本机的 127.0.0.1',
      );
      expect(prompts.get('assessor')).not.toContain('ares1-run');
    });

    it('reminds a rework that resumes the session of ares1-run, when the image was registered only after its first prompt', async () => {
      await inContainer();
      const harnessed = h as Harness;
      // Not yet registered when the session starts.
      store().updateRepo(harnessed.repo.id, { container: null });
      let calls = 0;
      harnessed.scripts.coder = (ctx) => {
        calls++;
        // Registered on the dashboard while the first round runs.
        if (calls === 1) store().updateRepo(harnessed.repo.id, { container: { image: IMAGE } });
        writeFile(join(ctx.input.workdir, 'feature.txt'), calls === 1 ? 'wrong\n' : 'ok\n');
        return done();
      };
      const run = harnessed.run();
      await harnessed.waitStatus(run.id, 'waiting_approval');
      const coder = harnessed.fake.calls.filter((c) => c.model === 'coder');
      expect(coder).toHaveLength(2);
      expect(coder[0]?.prompt).not.toContain('ares1-run');
      expect(coder[1]?.resumeSessionId).toBeTruthy();
      expect(coder[1]?.prompt).toContain('没有通过验收');
      expect(coder[1]?.prompt).toContain(
        `这个仓库登记了容器镜像 \`${IMAGE}\` 作为运行环境。项目的命令（安装依赖、构建、测试、lint 等）用 \`ares1-run '<命令>'\` 在它的容器里运行`,
      );
    });

    it('removes it, and the containers it started, when the Run is cancelled while its agent runs', async () => {
      seen = new Map();
      paths = new Map();
      const docker = await inContainer();
      let dirWhileRunning = false;
      (h as Harness).scripts.coder = async (ctx) => {
        callRun('coder', ctx, 'true');
        dirWhileRunning = existsSync((seen.get('coder') as RunSeen).first);
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        return done();
      };
      const run = (h as Harness).run();
      await waitFor(() => seen.has('coder'), 'the agent to use ares1-run');
      const dir = runScriptDir((h as Harness).master.paths.agentRunDir, run.id);
      expect(dirWhileRunning).toBe(true);
      await (h as Harness).master.engine.cancel(run.id);
      await waitFor(() => !existsSync(dir), 'the directory to be removed');
      await waitFor(
        () => docker.calls().some((c) => c.args[0] === 'ps'),
        'the containers to be looked for',
      );
      expect(docker.runs().filter((r) => r.name.startsWith(`ares1-${run.id}-`))).toHaveLength(1);
    });

    it('removes what a Master that stopped without removing it left', async () => {
      const home = tmpDir('ares1-home-');
      const left = join(home, 'data', 'agent-run', 'run-left', 'bin');
      mkdirSync(left, { recursive: true });
      writeFile(join(left, 'ares1-run'), '#!/bin/sh\n');
      h = await harness({ home });
      expect(existsSync(join(home, 'data', 'agent-run'))).toBe(false);
    });

    /**
     * docker's looks for the containers of agents' `ares1-run` (`removeContainersNamed`), of any
     * Run: not the sweep of service containers, which lists them by label.
     */
    const lookups = (docker: FakeDocker) =>
      docker.calls().filter((c) => c.args[0] === 'ps' && c.args[1] === '-aq');
    /** `lookups` of the Run's. */
    const looksFor = (docker: FakeDocker, runId: string) =>
      lookups(docker).filter((c) => c.args.join(' ') === `ps -aq --filter name=ares1-${runId}-`)
        .length;

    it('looks for the containers once an agent ends only when it ran ares1-run', async () => {
      seen = new Map();
      paths = new Map();
      const docker = await inContainer({
        scripts: {
          coder: (ctx) => {
            callRun('coder', ctx, CODER);
            return done();
          },
          // It has ares1-run too, and never runs it.
          reviewer: (ctx) => {
            callRun('reviewer', ctx);
            return review();
          },
        },
      });
      const run = (h as Harness).run();
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      const dir = runScriptDir((h as Harness).master.paths.agentRunDir, run.id);
      expect(seen.get('coder')?.status).toBe(0);
      expect(paths.get('reviewer')?.split(delimiter)[0]).toBe(join(dir, 'bin'));
      // Once, after the coder: not after the reviewer.
      expect(looksFor(docker, run.id)).toBe(1);
      expect(lookups(docker)).toHaveLength(1);
      expect(existsSync(dir)).toBe(false);
    });

    it("after a restart, looks for them once the Run's next agent ends when the last Master left its mark", async () => {
      paths = new Map();
      let started = 0;
      const docker = await inContainer({
        scripts: {
          // Stopped with the Master the first time.
          coder: async (ctx) => {
            started += 1;
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
            return done();
          },
          reviewer: () => review(),
        },
      });
      const first = h as Harness;
      const run = first.run();
      const other = first.run('另一个目标');
      await waitFor(() => started === 1, 'the coder to start');
      const dir = runScriptDir(first.master.paths.agentRunDir, run.id);
      const otherDir = runScriptDir(first.master.paths.agentRunDir, other.id);
      // With the work switch off the next Master starts no agent until the test has looked at
      // what its start did.
      first.master.engine.setWorking(false);
      await first.close();
      h = undefined;
      // The coder never ran ares1-run: nothing looked for.
      expect(looksFor(docker, run.id)).toBe(0);
      // What a Master that died while ares1-run ran leaves: the directory, with the mark for the
      // first Run; without it for the second, whose ares1-run never started a container.
      for (const left of [dir, otherDir]) {
        mkdirSync(join(left, 'bin'), { recursive: true });
        writeFile(join(left, 'bin', 'ares1-run'), '#!/bin/sh\n');
      }
      writeFile(join(dir, 'used'), '');

      const coded: string[] = [];
      h = await harness({
        home: first.home,
        repoDir: first.repoDir,
        scripts: {
          coder: (ctx) => {
            callRun('coder', ctx);
            coded.push(ctx.input.workdir);
            writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
            return done();
          },
          reviewer: (ctx) => {
            callRun('reviewer', ctx);
            return review();
          },
        },
      });
      // Not at the start: docker is not asked for them then.
      expect(lookups(docker)).toEqual([]);
      expect(existsSync((h as Harness).master.paths.agentRunDir)).toBe(false);
      (h as Harness).master.engine.setWorking(true);
      await (h as Harness).waitStatus(run.id, 'waiting_approval');
      await (h as Harness).waitStatus(other.id, 'waiting_approval');
      expect(coded).toHaveLength(2);
      // Once for the Run the mark was left for, after its coder though it never ran ares1-run;
      // not after its reviewer, nor for the other Run.
      expect(looksFor(docker, run.id)).toBe(1);
      expect(looksFor(docker, other.id)).toBe(0);
      expect(lookups(docker)).toHaveLength(1);
    });

    it('adds nothing to the agents of a repo that registered no image', async () => {
      paths = new Map();
      h = await harness({
        scripts: {
          coder: (ctx) => {
            callRun('coder', ctx);
            writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
            return done();
          },
          reviewer: (ctx) => {
            callRun('reviewer', ctx);
            return review();
          },
        },
      });
      writeRepoEnv(h.master.paths, h.repo.id, { TOKEN: SECRET });
      const run = h.run();
      await h.waitStatus(run.id, 'waiting_approval');
      expect(paths.get('coder')).toBe(process.env.PATH);
      expect(paths.get('reviewer')).toBe(process.env.PATH);
      expect(existsSync(h.master.paths.agentRunDir)).toBe(false);
      for (const attempt of store().listRunAttempts(run.id)) {
        expect(attempt.prompt).not.toContain('ares1-run');
        expect(attempt.prompt).not.toContain('## 仓库的运行环境');
      }
    });
  });

  it('says so in English', async () => {
    setLang('en');
    try {
      // No docker at first, then one whose image lacks the verify command's program.
      const docker = fakeDocker();
      const at = notYet();
      await inContainer({
        fake: docker,
        docker: at,
        verifyCommands: [`${MISSING} --check`],
        config: 'language: en\n',
      });
      const { engine } = (h as Harness).master;
      const run = (h as Harness).run();
      const noDocker = await (h as Harness).waitStatus(run.id, 'blocked');
      expect(noDocker.blocked?.message).toContain(
        `docker (${at}) is not found on this machine: this repo registered the image ${IMAGE}, and the verify command \`${MISSING} --check\` runs in a container of it`,
      );
      expect(noDocker.blocked?.message).not.toMatch(/[一-鿿]/);

      installDocker(docker, at);
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await waitFor(
        () => store().getRun(run.id).blocked?.container === 'program',
        'the block on the program',
      );
      const noProgram = store().getRun(run.id).blocked?.message ?? '';
      expect(noProgram).toContain(
        `\`${MISSING}\` is not found in the image ${IMAGE}: the verify command \`${MISSING} --check\` exited with 127`,
      );
      expect(noProgram).not.toMatch(/[一-鿿]/);

      // An image docker cannot run.
      store().updateRepo((h as Harness).repo.id, {
        container: { image: FAKE_DOCKER_MISSING_IMAGE },
      });
      expect(engine.checkEnvironment()).toEqual([run.id]);
      await waitFor(
        () => store().getRun(run.id).blocked?.container === 'image',
        'the block on the image',
      );
      const noImage = store().getRun(run.id).blocked?.message ?? '';
      expect(noImage).toContain(
        `docker could not run a container of the image ${FAKE_DOCKER_MISSING_IMAGE} (exit code 125)`,
      );
      expect(noImage).not.toMatch(/[一-鿿]/);
      const titles = store()
        .listEvents(run.id)
        .filter((e) => e.type === 'run.blocked')
        .map((e) => noticeFor(e, run.goal)?.title);
      expect(titles).toEqual([
        `Run is stuck: docker (${at}) not found on this machine`,
        `Run is stuck: ${MISSING} not found in the image ${IMAGE}`,
        `Run is stuck: The image ${FAKE_DOCKER_MISSING_IMAGE} cannot be run`,
      ]);
    } finally {
      setLang('zh');
    }
  });
});

/** The discussion of a Run in short: 「assessor:ask」, 「human:dashboard」, 「timeout:24」. */
const discussionKinds = (run: Run) =>
  run.discussion.map(
    (e) =>
      `${e.role}:${e.role === 'assessor' ? e.verdict : e.role === 'human' ? e.source : e.hours}`,
  );

describe('engine: agent errors', () => {
  const failing =
    (error = '模型不存在'): Script =>
    () => ({ status: 'failed', error });
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Only a coding stage, so a Run that passes it completes on its own. */
  const implementOnly = (escalate: string) => `
id: dev
defaults:
  escalate: ${escalate}
stages:
  - id: implement
    agent: coder
`;

  it('waits longer before each retry, up to a limit', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffMs(AGENT_RETRY_BACKOFF, n))).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 600_000,
    ]);
  });

  it('retries an agent that errored after a backoff, and goes on once it succeeds', async () => {
    h = await harness({ master: { agentRetryBackoff: { firstMs: 5, maxMs: 8 } } });
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      if (calls <= 2) return { status: 'failed', error: `第 ${calls} 次出错` };
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'coder', 'reviewer']);
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([
      { taskId: task.id, agentId: 'coder', error: '第 1 次出错', attempt: 1, delayMs: 5 },
      { taskId: task.id, agentId: 'coder', error: '第 2 次出错', attempt: 2, delayMs: 8 },
    ]);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(h.master.store.listAttempts(task.id).map((a) => a.outcome)).toEqual([
      'agent_error',
      'agent_error',
      'passed',
    ]);
    // Errors are counted apart from reworks: none was used up.
    expect(task.retries).toBe(0);
  });

  it('a pause ends the wait before a retry at once; resuming retries', async () => {
    h = await harness({ master: { agentRetryBackoff: { firstMs: 600_000, maxMs: 600_000 } } });
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      if (calls === 1) return { status: 'failed', error: 'boom' };
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    await waitFor(() => eventData(run.id, 'task.retry_after_error').length === 1, 'the wait');
    expect(h.master.store.getRun(run.id).status).toBe('running');
    // Would take ten minutes if the wait went on.
    expect((await h.master.engine.pause(run.id)).status).toBe('paused');
    expect(calls).toBe(1);
    h.master.engine.resume(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
    expect(calls).toBe(2);
  });

  it('switches to another agent once the retries are used up (switch_agent)', async () => {
    h = await harness();
    h.scripts.coder = failing();
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    // 1 try + 2 retries (max_retries: 2), then coder2 takes over and passes.
    expect(h.fake.calls.map((c) => c.model)).toEqual([
      'coder',
      'coder',
      'coder',
      'coder2',
      'reviewer',
    ]);
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.agentId).toBe('coder2');
    expect(eventData(run.id, 'task.agent_switched')).toEqual([
      { taskId: task.id, from: 'coder', to: 'coder2', error: '模型不存在' },
    ]);
    expect(git(waiting.worktreePath as string, 'log', '-1', '--format=%b')).toContain(
      'Agent: coder2 (fake',
    );
  });

  it('ends the Run as failed, not blocked, when every agent kept erroring', async () => {
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder, tier: high, cost: high }
  cheap: { cli: fake, model: cheap, tier: low, cost: low }
  pricey: { cli: fake, model: pricey, tier: high, cost: high }
  coder2: { cli: fake, model: coder2, tier: high, cost: mid }
  reviewer: { cli: fake, model: reviewer }
  off: { cli: fake, model: off, tier: high, cost: low, enabled: false }
`,
      workflow: implementOnly('{ max_retries: 1, on_agent_error: switch_agent }'),
    });
    for (const model of ['coder', 'cheap', 'pricey', 'coder2', 'reviewer']) {
      h.scripts[model] = (ctx) => {
        writeFile(join(ctx.input.workdir, 'junk.txt'), `${model}\n`);
        return { status: 'failed', error: `${model} 出错` };
      };
    }
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    // Each agent: 1 try + 1 retry. Agents of the same tier or higher first, the cheaper first;
    // then the lower tiers, the cheaper first. The disabled one never.
    const order = ['coder', 'coder2', 'pricey', 'cheap', 'reviewer'];
    expect(h.fake.calls.map((c) => c.model)).toEqual(order.flatMap((m) => [m, m]));
    expect(eventData(run.id, 'task.agent_switched').map((d) => [d.from, d.to])).toEqual([
      ['coder', 'coder2'],
      ['coder2', 'pricey'],
      ['pricey', 'cheap'],
      ['cheap', 'reviewer'],
    ]);
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toContain(
      '试过的 Agent（coder、coder2、pricey、cheap、reviewer）都出错了',
    );
    expect(failed.error).toContain('每个都自动重试了 1 次');
    expect(failed.error).toContain('on_agent_error: switch_agent');
    expect(failed.error).toContain('Agent reviewer 运行出错：reviewer 出错');
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['failed']);
    // Rolled back to before the task, and kept for inspection.
    const worktree = failed.worktreePath as string;
    expect(existsSync(join(worktree, 'junk.txt'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(h.repoDir, 'branch', '--list', failed.branch as string)).not.toBe('');
    // Nothing waits for a human: the next Run starts.
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    await h.waitStatus(h.run('下一个').id, 'completed');
  });

  it('ends the Run as failed once the retries are used up with on_agent_error: retry', async () => {
    h = await harness({ workflow: implementOnly('{ max_retries: 1, on_agent_error: retry }') });
    h.scripts.coder = failing();
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(failed.error).toContain('自动重试 1 次后仍然出错，Run 结束（on_agent_error: retry）');
    expect(failed.error).toContain('Agent coder 运行出错：模型不存在');
    expect(failed.blocked).toBeNull();
  });

  it('with on_agent_error: human, retries first and then waits; a retry starts over', async () => {
    h = await harness({
      workflow: TEST_WORKFLOW_YAML.replace('on_agent_error: switch_agent', 'on_agent_error: human'),
    });
    h.scripts.coder = failing();
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('agent_error');
    expect(blocked.blocked?.message).toContain('Agent coder 运行出错：模型不存在');
    expect(blocked.blocked?.message).toContain('已自动重试 2 次，仍然出错');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'coder']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(() => h?.master.engine.approve(run.id)).toThrow();

    // A human's retry with the same agent gets all the retries again.
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'blocked');
    expect(h.fake.calls).toHaveLength(6);
    expect(eventData(run.id, 'task.retry_after_error').map((d) => d.attempt)).toEqual([1, 2, 1, 2]);
    // Or with another agent.
    await h.master.engine.retry(run.id, { agentId: 'coder2' });
    await h.waitStatus(run.id, 'waiting_approval');
  });

  it('switches an assessment only to an agent that can run read-only', async () => {
    const scripts: Record<string, Script> = {
      assessor: failing('评估出错'),
      writer: () => assessment('go'),
      backup: () => assessment('go'),
      coder: (ctx) => {
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      },
      reviewer: () => review(),
    };
    const fake = new FakeAdapter((ctx) => (scripts[ctx.input.model] as Script)(ctx));
    // A CLI that cannot run an agent read-only.
    const writeOnly: AgentAdapter = { cli: 'fake-rw', start: (input) => fake.start(input) };
    h = await harness({
      agents: `
agents:
  assessor: { cli: fake, model: assessor, tier: high }
  writer: { cli: fake-rw, model: writer, tier: high, cost: low }
  backup: { cli: fake, model: backup, tier: high }
  coder: { cli: fake, model: coder }
  reviewer: { cli: fake, model: reviewer }
`,
      workflow: ASSESS_WORKFLOW_YAML,
      scripts,
      master: { adapters: [fake, writeOnly] },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(eventData(run.id, 'task.agent_switched').map((d) => [d.from, d.to])).toEqual([
      ['assessor', 'backup'],
    ]);
    expect(fake.calls.map((c) => c.model)).toEqual([
      'assessor',
      'assessor',
      'assessor',
      'backup',
      'coder',
      'reviewer',
    ]);
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says why the Run ended without Chinese', async () => {
      h = await harness({
        config: 'language: en\n',
        workflow: implementOnly('{ max_retries: 1, on_agent_error: switch_agent }'),
      });
      h.scripts.coder = failing('model not found');
      h.scripts.coder2 = failing('model not found');
      h.scripts.reviewer = failing('model not found');
      const failed = await h.waitStatus(h.run('Add feature.txt').id, 'failed');
      expect(failed.error).toContain('every agent tried (coder, coder2, reviewer) failed');
      expect(failed.error).toContain('each after 1 retry');
      expect(failed.error).toContain('Agent reviewer failed: model not found');
      expect(failed.error).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('engine: unavailable agents', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Coding, review, then merging without approval: a Run that gets through completes. */
  const WORKFLOW = `
id: dev
defaults:
  escalate: { max_retries: 2, on_agent_error: switch_agent }
stages:
  - id: implement
    agent: coder
  - id: review
    kind: review
    agent: reviewer
    inputs: [diff]
    on_fail: implement
  - id: merge
    kind: merge
`;
  const AGENTS = `
agents:
  coder: { cli: fake, model: coder }
  reviewer: { cli: fake, model: reviewer }
  reviewer2: { cli: fake, model: reviewer2, cost: low }
`;
  /** agents.yaml once the reviewer is disabled, as when its entry fails validation. */
  const REVIEWER_DISABLED = AGENTS.replace(
    'model: reviewer }',
    'model: reviewer, enabled: false }',
  );
  /** agents.yaml once the reviewer is gone, as after a rename. */
  const REVIEWER_REMOVED = AGENTS.replace('  reviewer: { cli: fake, model: reviewer }\n', '');
  const scripts = (): Record<string, Script> => ({
    coder: (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    },
    reviewer: () => review(),
    reviewer2: () => review(),
  });
  /**
   * agents.yaml becomes `agents` while the coder works, so the review stage that comes next,
   * already part of the Run, finds its agent changed.
   */
  const coderChangesAgents = (t: Harness, agents: string) => {
    t.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(join(t.home, 'agents.yaml'), agents);
      t.master.configWatcher.reload();
      return done();
    };
  };
  const reviewTask = (runId: string) =>
    (h as Harness).master.store.listRunTasks(runId).find((t) => t.title === 'review') as Task;

  it.each([
    ['disabled', REVIEWER_DISABLED],
    ['gone from agents.yaml', REVIEWER_REMOVED],
  ])('switches to an available agent when the agent is %s, and completes', async (_, agents) => {
    h = await harness({ agents: AGENTS, workflow: WORKFLOW, scripts: scripts() });
    coderChangesAgents(h, agents);
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    // The unavailable reviewer never ran; the cheaper of the others took over.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer2']);
    const task = reviewTask(run.id);
    expect(task.agentId).toBe('reviewer2');
    expect(eventData(run.id, 'task.agent_switched')).toEqual([
      {
        taskId: task.id,
        from: 'reviewer',
        to: 'reviewer2',
        reason: 'unavailable',
        unavailable: 'missing',
        error: 'Agent reviewer 不存在、未启用或没有对应的 Adapter',
      },
    ]);
    // Nothing was executed for it: no retry used up, no error counted.
    expect(task.retries).toBe(0);
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([]);
    expect(h.master.store.listAttempts(task.id).map((a) => [a.agentId, a.outcome])).toEqual([
      ['reviewer2', 'passed'],
    ]);
    expect(completed.blocked).toBeNull();
  });

  it('ends the Run as failed, not blocked, when no agent can take over', async () => {
    h = await harness({
      agents: AGENTS.replace('  reviewer2: { cli: fake, model: reviewer2, cost: low }\n', ''),
      workflow: WORKFLOW,
      scripts: scripts(),
    });
    // The coder is disabled too, so nobody is left for the review.
    coderChangesAgents(h, 'agents:\n  coder: { cli: fake, model: coder, enabled: false }\n');
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe(
      'Task「review」无法执行：Agent reviewer 不存在、未启用或没有对应的 Adapter。没有别的可用 Agent 能接手，Run 结束（on_agent_error: switch_agent），工作目录和分支已保留。',
    );
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual([
      'passed',
      'cancelled',
    ]);
    expect(h.master.store.listAttempts(reviewTask(run.id).id)).toEqual([]);
    // The worktree keeps the coder's work and the branch stays, for inspection.
    const worktree = failed.worktreePath as string;
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(git(h.repoDir, 'branch', '--list', failed.branch as string)).not.toBe('');
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
  });

  it('with on_agent_error: retry, ends the Run at once instead of switching', async () => {
    h = await harness({ agents: AGENTS, workflow: WORKFLOW, scripts: scripts() });
    coderChangesAgents(h, REVIEWER_DISABLED);
    const run = h.run('添加 feature.txt', {
      stages: { review: { escalate: { on_agent_error: 'retry' } } },
    });
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.error).toContain('Agent reviewer 不存在、未启用或没有对应的 Adapter');
    expect(failed.error).toContain('Run 结束（on_agent_error: retry），工作目录和分支已保留');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
  });

  it('with on_agent_error: human, still waits for a human, who can switch the agent', async () => {
    h = await harness({ agents: AGENTS, workflow: WORKFLOW, scripts: scripts() });
    coderChangesAgents(h, REVIEWER_DISABLED);
    const run = h.run('添加 feature.txt', {
      stages: { review: { escalate: { on_agent_error: 'human' } } },
    });
    const blocked = await h.waitStatus(run.id, 'blocked');
    const task = reviewTask(run.id);
    expect(blocked.blocked).toEqual({
      kind: 'agent_unavailable',
      message: 'Agent reviewer 不存在、未启用或没有对应的 Adapter',
      taskId: task.id,
    });
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    await h.master.engine.retry(run.id, { agentId: 'reviewer2' });
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'reviewer2']);
  });

  it('switches an assessment that cannot run read-only only to an agent that can', async () => {
    const scripts: Record<string, Script> = {
      assessor: () => assessment('ask', { questions: ['要兼容旧格式吗？'] }),
      writer: () => assessment('go'),
      backup: () => assessment('go'),
      coder: (ctx) => {
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      },
      reviewer: () => review(),
    };
    const fake = new FakeAdapter((ctx) => (scripts[ctx.input.model] as Script)(ctx));
    // A CLI that cannot run an agent read-only.
    const writeOnly: AgentAdapter = { cli: 'fake-rw', start: (input) => fake.start(input) };
    const agents = (assessorCli: string) => `
agents:
  assessor: { cli: ${assessorCli}, model: assessor, tier: high }
  writer: { cli: fake-rw, model: writer, tier: high, cost: low }
  backup: { cli: fake, model: backup, tier: high }
  coder: { cli: fake, model: coder }
  reviewer: { cli: fake, model: reviewer }
`;
    h = await harness({
      agents: agents('fake'),
      workflow: ASSESS_WORKFLOW_YAML,
      scripts,
      master: { adapters: [fake, writeOnly] },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'blocked');
    // While the Run waits for a reply, the assessor moves to a CLI that cannot run read-only.
    writeFile(join(h.home, 'agents.yaml'), agents('fake-rw'));
    h.master.configWatcher.reload();
    h.master.engine.reply(run.id, ['要兼容'], 'dashboard');
    await h.waitStatus(run.id, 'completed');
    // The cheaper writer cannot run read-only, so the backup takes over.
    expect(fake.calls.map((c) => c.model)).toEqual(['assessor', 'backup', 'coder', 'reviewer']);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([
      {
        taskId: expect.any(String),
        from: 'assessor',
        to: 'backup',
        reason: 'unavailable',
        unavailable: 'read_only_unsupported',
        error: '需求评估要以只读方式运行，Agent assessor 的 CLI fake-rw 不支持',
      },
    ]);
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says why the Run ended without Chinese', async () => {
      h = await harness({
        config: 'language: en\n',
        agents: AGENTS.replace('  reviewer2: { cli: fake, model: reviewer2, cost: low }\n', ''),
        workflow: WORKFLOW,
        scripts: scripts(),
      });
      coderChangesAgents(h, 'agents:\n  coder: { cli: fake, model: coder, enabled: false }\n');
      const failed = await h.waitStatus(h.run('Add feature.txt').id, 'failed');
      expect(failed.error).toBe(
        'Task "review" cannot run. Agent reviewer does not exist, is disabled or has no adapter. No other agent can take over, so the Run ended (on_agent_error: switch_agent); the working directory and branch are kept.',
      );
      expect(failed.error).not.toMatch(/[一-鿿]/);
    });

    it('says why the Run ended with on_agent_error: retry without Chinese', async () => {
      h = await harness({
        config: 'language: en\n',
        agents: AGENTS,
        workflow: WORKFLOW,
        scripts: scripts(),
      });
      coderChangesAgents(h, REVIEWER_REMOVED);
      const run = h.run('Add feature.txt', {
        stages: { review: { escalate: { on_agent_error: 'retry' } } },
      });
      const failed = await h.waitStatus(run.id, 'failed');
      expect(failed.error).toContain('Retrying the same agent cannot succeed');
      expect(failed.error).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('engine: reworks and rollbacks used up', () => {
  const eventTypes = (runId: string) =>
    (h as Harness).master.store.listEvents(runId).map((e) => e.type);
  /** A coder whose work never passes the checks (feature.txt must say ok). */
  const wrongCoder: Script = (ctx) => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'wrong\n');
    writeFile(join(ctx.input.workdir, 'junk.txt'), 'junk\n');
    return done();
  };
  const goodCoder: Script = (ctx) => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    return done();
  };

  it('ends the Run as failed once the reworks are used up, with the last problems', async () => {
    h = await harness();
    h.scripts.coder = wrongCoder;
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    // 1 first try + 2 reworks (max_retries: 2)
    expect(h.fake.calls.filter((c) => c.model === 'coder')).toHaveLength(3);
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toContain(
      'Task「编码」返工 2 次后仍未通过验收，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次的问题：\n',
    );
    expect(failed.error).toContain('检查命令 `grep -q ok feature.txt` 未通过');
    expect(eventTypes(run.id)).not.toContain('run.blocked');
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['failed']);
    // The task is rolled back to before it started, and the worktree kept for inspection.
    const worktree = failed.worktreePath as string;
    expect(existsSync(join(worktree, 'junk.txt'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(h.repoDir, 'branch', '--list', failed.branch as string)).not.toBe('');
    // Nothing waits for a human: the next Run starts.
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
    h.scripts.coder = goodCoder;
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  it('ends the Run as failed once the rollbacks are used up, with the last reason', async () => {
    h = await harness();
    h.scripts.reviewer = () => review([{ severity: 'must', description: '还是不行' }]);
    // The stage's own setting does not apply to rollbacks: max_loops is the Run's.
    const run = h.run('目标', {
      max_loops: 1,
      stages: { review: { escalate: { on_exhausted: 'human' } } },
    });
    const failed = await h.waitStatus(run.id, 'failed');
    expect(h.master.store.countStageRounds(run.id, 'implement')).toBe(2);
    expect(failed.blocked).toBeNull();
    expect(failed.error).toContain(
      '阶段「编码」已执行 2 轮，超过回退上限 1，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次「评审」没有通过：\n',
    );
    expect(failed.error).toContain('还是不行');
    expect(eventTypes(run.id)).not.toContain('run.blocked');
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
  });

  it('counts rejected approvals toward max_loops too', async () => {
    h = await harness();
    const run = h.run('目标', { max_loops: 0 });
    await h.waitStatus(run.id, 'waiting_approval');
    h.master.engine.reject(run.id, '方向不对');
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toContain('超过回退上限 0');
    expect(failed.error).toContain('最后一次「合并」审批被驳回：\n方向不对');
    expect(existsSync(join(h.repoDir, 'feature.txt'))).toBe(false);
  });

  it('with on_exhausted: human in the defaults, a rework used up waits for a human', async () => {
    h = await harness({ workflow: WAIT_WHEN_EXHAUSTED });
    h.scripts.coder = wrongCoder;
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('task_failed');
    expect(blocked.blocked?.message).toContain('检查命令 `grep -q ok feature.txt` 未通过');
    // A retry gets all the reworks again.
    h.scripts.coder = goodCoder;
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'waiting_approval');
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    const englishWorkflow = TEST_WORKFLOW_YAML.replace('name: 测试流程', 'name: Test flow')
      .replace('name: 编码', 'name: Coding')
      .replace('name: 评审', 'name: Review')
      .replace('name: 合并', 'name: Merge');

    it('says why the Run ended without Chinese', async () => {
      h = await harness({ config: 'language: en\n', workflow: englishWorkflow });
      h.scripts.coder = wrongCoder;
      const reworked = await h.waitStatus(h.run('Add feature.txt').id, 'failed');
      expect(reworked.error).toContain(
        'Task "Coding" still does not pass after 2 reworks, so the Run ended (on_exhausted: fail); the working directory and branch are kept. The last problems:\n',
      );
      expect(reworked.error).not.toMatch(/[一-鿿]/);

      h.scripts.coder = goodCoder;
      const issues = [{ severity: 'must', description: 'still wrong' }];
      h.scripts.reviewer = (): FakeOutcome => ({
        finalMessage: `\`\`\`json\n${JSON.stringify({ summary: 'needs work', issues })}\n\`\`\``,
      });
      const looped = await h.waitStatus(h.run('Add feature.txt', { max_loops: 1 }).id, 'failed');
      expect(looped.error).toContain(
        'Stage "Coding" has run 2 rounds, over the rollback limit of 1, so the Run ended (on_exhausted: fail); the working directory and branch are kept. The last time, "Review" did not pass:\n',
      );
      expect(looped.error).toContain('still wrong');
      expect(looped.error).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('engine: Master internal errors', () => {
  /** Nothing of the Run is left executing: no task running or verifying, no attempt running. */
  const expectNothingRunning = (runId: string) => {
    const { store } = (h as Harness).master;
    for (const task of store.listRunTasks(runId)) {
      expect(['running', 'verifying']).not.toContain(task.status);
    }
    expect(store.listRunAttempts(runId, 'running')).toEqual([]);
  };
  /** A coder that writes its work, then finds the worktree's index locked by another git. */
  const lockingCoder: Script = (ctx) => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    const gitDir = git(ctx.input.workdir, 'rev-parse', '--absolute-git-dir');
    writeFile(join(gitDir, 'index.lock'), '');
    return done();
  };

  it('ends the Run as failed when something throws while the agent runs', async () => {
    h = await harness();
    h.scripts.coder = () => {
      throw new Error('磁盘满了');
    };
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe('Master 内部错误：磁盘满了\nRun 结束，工作目录和分支已保留。');
    const { store } = h.master;
    expect(store.listEvents(run.id).map((e) => e.type)).not.toContain('run.blocked');
    expectNothingRunning(run.id);
    expect(store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    const [attempt, ...more] = store.listRunAttempts(run.id);
    expect(more).toEqual([]);
    expect(attempt).toMatchObject({ status: 'interrupted', error: 'Master 内部错误：磁盘满了' });
    expect(attempt?.endedAt).toBeTruthy();
    // Not taken for an agent error: no retry, no other agent.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    expect(existsSync(failed.worktreePath as string)).toBe(true);
    // Nothing waits for a human: the next Run starts.
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  it('ends the Run as failed when git fails while the task is checked, keeping the worktree', async () => {
    h = await harness();
    h.scripts.coder = lockingCoder;
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toMatch(/^Master 内部错误：git add -A 失败：.*index\.lock/);
    expect(failed.error).toMatch(/\nRun 结束，工作目录和分支已保留。$/);
    expectNothingRunning(run.id);
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    // The agent itself had finished.
    expect(h.master.store.listRunAttempts(run.id).map((a) => a.status)).toEqual(['completed']);
    // The worktree stays as it was, uncommitted work included.
    const worktree = failed.worktreePath as string;
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('ok\n');
  });

  it('still retries Runs that an internal error or a failed setup blocked before', async () => {
    h = await harness({ setupCommands: ['test -f setup-ok'] });
    const { store, engine } = h.master;
    // A Run blocked on its setup before it ended as failed instead: nothing recorded yet.
    store.setWorking(false);
    const setup = h.run('准备');
    store.updateRun(setup.id, {
      status: 'blocked',
      queuePos: null,
      blocked: { kind: 'setup_failed', message: '准备命令失败' },
    });
    store.setWorking(true);
    writeFile(join(h.repoDir, 'setup-ok'), '1\n');
    git(h.repoDir, 'add', '-A');
    git(h.repoDir, 'commit', '-q', '-m', 'add setup-ok');
    await engine.retry(setup.id);
    await h.waitStatus(setup.id, 'waiting_approval');
    await engine.cancel(setup.id);

    // A Run blocked on an internal error in the middle of its task, its half-done work left in
    // the worktree: the retry starts the task over from its base.
    const calls = h.fake.calls.length;
    h.scripts.coder = () => new Promise<FakeOutcome>(() => {});
    const error = h.run('内部错误');
    await waitFor(() => h?.fake.calls.length === calls + 1, 'the coder of the second Run');
    await engine.pause(error.id);
    const worktree = store.getRun(error.id).worktreePath as string;
    writeFile(join(worktree, 'half-done.txt'), 'x\n');
    const [task] = store.listRunTasks(error.id);
    store.updateRun(error.id, {
      status: 'blocked',
      blocked: { kind: 'error', message: 'Master 内部错误：磁盘满了', taskId: task?.id },
    });
    let leftOver: boolean | undefined;
    h.scripts.coder = (ctx) => {
      leftOver = existsSync(join(ctx.input.workdir, 'half-done.txt'));
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    await engine.retry(error.id);
    await h.waitStatus(error.id, 'waiting_approval');
    expect(leftOver).toBe(false);
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says "Master internal error" without Chinese', async () => {
      h = await harness({ config: 'language: en\n' });
      // Not a git error: git's own messages follow the system's locale. Nor a full disk, which
      // sends the Run back to the queue instead.
      h.scripts.coder = () => {
        throw new Error('socket hang up');
      };
      const run = h.run('Add feature.txt');
      const failed = await h.waitStatus(run.id, 'failed');
      expect(failed.error).toBe(
        'Master internal error: socket hang up\nThe Run ended; the working directory and branch are kept.',
      );
      expect(h.master.store.listRunAttempts(run.id)[0]?.error).toBe(
        'Master internal error: socket hang up',
      );
      expectNothingRunning(run.id);

      h.master.store.updateRepo(h.repo.id, { setupCommands: ['echo no registry && false'] });
      const setup = await h.waitStatus(h.run('Add feature.txt').id, 'failed');
      expect(setup.error).toBe(
        'Setup command `echo no registry && false` failed (exit code 1). End of the output:\n```\nno registry\n\n```\nThe Run ended; the working directory and branch are kept.',
      );
    });
  });
});

describe('engine: rate limits', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Only a coding stage, where an agent error would wait for a human at once. */
  const WORKFLOW = `
id: dev
defaults:
  escalate: { max_retries: 0, on_agent_error: human }
stages:
  - id: implement
    agent: coder
`;
  const limited = (retryAt?: string): FakeOutcome => ({
    status: 'failed',
    error: '额度用尽或被限流',
    errorKind: 'rate_limited',
    ...(retryAt ? { retryAt } : {}),
  });
  const writeFeature = (ctx: FakeContext): FakeOutcome => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    return done();
  };

  it('waits 5, 10, 20, 40 minutes, then hourly; or until the reset time plus a minute', () => {
    expect(
      [1, 2, 3, 4, 5, 6].map((n) => rateLimitDelayMs(RATE_LIMIT_WAIT, 0, undefined, n)),
    ).toEqual([300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000]);
    expect(rateLimitDelayMs(RATE_LIMIT_WAIT, 1000, 1000 + 7_200_000, 1)).toBe(7_260_000);
    // A reset time already past says nothing about when the quota is back.
    expect(rateLimitDelayMs(RATE_LIMIT_WAIT, 1000, 500, 2)).toBe(600_000);
  });

  it('waits for the quota without using up retries or blocking, then completes', async () => {
    h = await harness({
      workflow: WORKFLOW,
      master: { rateLimitWait: { firstMs: 50, maxMs: 50, marginMs: 0 } },
    });
    const at: number[] = [];
    h.scripts.coder = (ctx) => {
      at.push(Date.now());
      return at.length === 1 ? limited() : writeFeature(ctx);
    };
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder']);
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(45);
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.retries).toBe(0);
    expect(task.agentId).toBe('coder');
    expect(h.master.store.listAttempts(task.id).map((a) => a.outcome)).toEqual([
      'rate_limited',
      'passed',
    ]);
    const events = eventData(run.id, 'task.rate_limited');
    const [first] = h.master.store.listAttempts(task.id);
    expect(events).toEqual([
      {
        taskId: task.id,
        agentId: 'coder',
        retryAt: expect.any(String),
        delayMs: 50,
        resetAt: null,
        since: first?.startedAt,
        error: '额度用尽或被限流',
      },
    ]);
    // Waited in the queue: no retry after an error, no other agent, nothing for a human.
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([]);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
    expect(eventData(run.id, 'run.status').map((d) => d.status)).toEqual([
      'running',
      'queued',
      'running',
      'completed',
    ]);
    expect(completed.blocked).toBeNull();
    expect(h.master.engine.rateLimited(completed)).toBeNull();
  });

  it('waits until the reset time the CLI gave, plus the margin', async () => {
    h = await harness({
      workflow: WORKFLOW,
      master: { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 100 } },
    });
    const at: number[] = [];
    let resetAt = 0;
    h.scripts.coder = (ctx) => {
      at.push(Date.now());
      if (at.length > 1) return writeFeature(ctx);
      resetAt = Date.now() + 200;
      return limited(new Date(resetAt).toISOString());
    };
    const run = h.run();
    // Not the ten-minute backoff.
    await h.waitStatus(run.id, 'completed');
    const [event] = eventData(run.id, 'task.rate_limited');
    expect(event?.resetAt).toBe(new Date(resetAt).toISOString());
    expect(event?.retryAt).toBe(new Date(resetAt + 100).toISOString());
    expect(at[1]).toBeGreaterThanOrEqual(resetAt + 100 - 5);
  });

  it('gives the execution slot to other Runs; pausing and resuming tries again at once', async () => {
    h = await harness({
      // A second candidate, for the other Run: a Run whose agent is known to be out of quota
      // would wait for it too.
      workflow: WORKFLOW.replace('agent: coder', 'agent_candidates: [coder, coder2]'),
      master: { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 0 } },
    });
    let quota = false;
    h.scripts.coder = (ctx) =>
      ctx.input.prompt.includes('第一个') && !quota ? limited() : writeFeature(ctx);
    h.scripts.coder2 = writeFeature;
    const first = h.run('第一个');
    await waitFor(() => eventData(first.id, 'task.rate_limited').length === 1, 'the rate limit');
    const waiting = await h.waitStatus(first.id, 'queued');
    expect(waiting.blocked).toBeNull();
    const wait = h.master.engine.rateLimited(waiting);
    expect(wait).toEqual({
      kind: 'rate_limited',
      agentId: 'coder',
      retryAt: eventData(first.id, 'task.rate_limited')[0]?.retryAt,
      since: h.master.store.listRunAttempts(first.id)[0]?.startedAt,
      error: '额度用尽或被限流',
    });
    expect(Date.parse(wait?.retryAt as string) - Date.now()).toBeGreaterThan(500_000);

    // Another Run goes ahead meanwhile, with the candidate whose quota is there; the waiting one
    // stays in the queue.
    const second = h.run('第二个');
    await h.waitStatus(second.id, 'completed');
    expect(h.master.store.getRun(first.id).status).toBe('queued');

    // A human asks to try again: coder starts once, though known to be out of quota.
    quota = true;
    expect((await h.master.engine.pause(first.id)).status).toBe('paused');
    expect(h.master.engine.rateLimited(h.master.store.getRun(first.id))).toBeNull();
    h.master.engine.resume(first.id);
    await h.waitStatus(first.id, 'completed');
    expect(h.fake.calls.map((c) => c.prompt.includes('第一个'))).toEqual([true, false, true]);
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder2', 'coder']);
  });

  it('waits longer for each limit in a row; limits neither count as errors nor reset their count', async () => {
    h = await harness({
      workflow: WORKFLOW.replace(
        'max_retries: 0, on_agent_error: human',
        'max_retries: 1, on_agent_error: retry',
      ),
      master: { rateLimitWait: { firstMs: 10, maxMs: 25, marginMs: 0 } },
    });
    const outcomes: FakeOutcome[] = [
      limited(),
      limited(),
      limited(),
      { status: 'failed', error: 'boom 1' },
      limited(),
      { status: 'failed', error: 'boom 2' },
    ];
    let calls = 0;
    h.scripts.coder = () => outcomes[calls++] ?? done();
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(calls).toBe(6);
    expect(eventData(run.id, 'task.rate_limited').map((d) => d.delayMs)).toEqual([10, 20, 25, 10]);
    // boom 1 used the one retry; the limit after it did not give another.
    expect(eventData(run.id, 'task.retry_after_error').map((d) => d.error)).toEqual(['boom 1']);
    expect(failed.error).toContain('boom 2');
  });

  describe('across a Master restart', () => {
    const HOUR = 3_600_000;
    const master = { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 60_000 } };

    /** A Run whose agent hit a limit the CLI says ends in an hour, waiting in the queue. */
    async function limitedRun(): Promise<{ first: Harness; run: Run; resetAt: number }> {
      const first = await harness({ workflow: WORKFLOW, master });
      h = first;
      const resetAt = Date.now() + HOUR;
      first.scripts.coder = () => limited(new Date(resetAt).toISOString());
      const run = first.run();
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the rate limit');
      await first.waitStatus(run.id, 'queued');
      await waitFor(() => first.master.engine.activeRunIds.length === 0, 'the engine to be idle');
      return { first, run, resetAt };
    }

    it('waits on until the time it was given, then goes on', async () => {
      const { first, run, resetAt } = await limitedRun();
      const retryAt = new Date(resetAt + 60_000).toISOString();
      expect(eventData(run.id, 'task.rate_limited')[0]?.retryAt).toBe(retryAt);
      await first.close();

      let now = Date.now();
      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: { ...master, now: () => now },
      });
      h.scripts.coder = writeFeature;
      // The dashboard still shows when it goes on, since when it waits and why.
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))).toEqual({
        kind: 'rate_limited',
        agentId: 'coder',
        retryAt,
        since: h.master.store.listRunAttempts(run.id)[0]?.startedAt,
        error: '额度用尽或被限流',
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.fake.calls).toEqual([]);
      expect(h.master.store.getRun(run.id).status).toBe('queued');

      // Not before the reset time plus the margin.
      now = Date.parse(retryAt) - 1000;
      h.master.engine.kick();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.fake.calls).toEqual([]);
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))?.retryAt).toBe(retryAt);

      now = Date.parse(retryAt) + 1000;
      h.master.engine.kick();
      const completed = await h.waitStatus(run.id, 'completed');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
      expect(h.master.engine.rateLimited(completed)).toBeNull();
    });

    it('no longer waits once the Run was paused and resumed', async () => {
      const { first, run } = await limitedRun();
      // With the work switch off the resumed Run stays in the queue until the restart.
      first.master.engine.setWorking(false);
      expect((await first.master.engine.pause(run.id)).status).toBe('paused');
      expect(first.master.engine.resume(run.id).status).toBe('queued');
      await first.close();

      h = await harness({ workflow: WORKFLOW, home: first.home, repoDir: first.repoDir, master });
      h.scripts.coder = writeFeature;
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))).toBeNull();
      h.master.engine.setWorking(true);
      await h.waitStatus(run.id, 'completed');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    });
  });

  describe("telling a human when the agent's quota holds work up", () => {
    /** The agent.quota_exhausted and agent.quota_restored events, oldest first. */
    const quotaEvents = (t: Harness = h as Harness) =>
      t.master.store
        .listGlobalEvents({ limit: 500 })
        .filter((e) => e.type === 'agent.quota_exhausted' || e.type === 'agent.quota_restored')
        .reverse();
    /** A Run waits ten minutes for each limit, so nothing tries again unless the test makes it. */
    const LONG = { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 0 } };

    it('tells it once when out of quota that long with a Run waiting, then once more when it is back', async () => {
      h = await harness({ workflow: WORKFLOW, master: { ...LONG, agentQuotaNotifyAfterMs: 100 } });
      let quota = false;
      h.scripts.coder = (ctx) => (quota ? writeFeature(ctx) : limited());
      const run = h.run();
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the rate limit');
      await h.waitStatus(run.id, 'queued');
      // Told by the engine's own timer once the Run has waited long enough: 100 ms here, 30
      // minutes by default.
      await waitFor(() => quotaEvents().length === 1, 'the quota to be told');
      const since = h.master.store.listRunAttempts(run.id)[0]?.endedAt;
      const [told] = quotaEvents();
      expect(told).toMatchObject({
        runId: null,
        type: 'agent.quota_exhausted',
        data: {
          agentId: 'coder',
          since,
          until: eventData(run.id, 'task.rate_limited')[0]?.retryAt,
          waitingRuns: 1,
          waitingScouts: 0,
        },
      });
      expect(Date.parse(told?.ts ?? '') - Date.parse(since ?? '')).toBeGreaterThan(99);
      expect(noticeFor(told as EventRow, undefined)).toMatchObject({
        kind: 'quota',
        title: expect.stringMatching(/^Agent coder 额度用尽，工作在等，预计 .*\d\d:\d\d 恢复$/),
        runId: null,
        about: 'agents',
      });

      // Limited again: the same time out of quota, not told again.
      expect((await h.master.engine.pause(run.id)).status).toBe('paused');
      h.master.engine.resume(run.id);
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 2, 'the next limit');
      await h.waitStatus(run.id, 'queued');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(quotaEvents().map((e) => e.type)).toEqual(['agent.quota_exhausted']);

      // The quota is back: told once more when an execution completes.
      quota = true;
      expect((await h.master.engine.pause(run.id)).status).toBe('paused');
      h.master.engine.resume(run.id);
      await h.waitStatus(run.id, 'completed');
      const attempts = h.master.store.listRunAttempts(run.id);
      expect(attempts.map((a) => a.outcome)).toEqual(['rate_limited', 'rate_limited', 'passed']);
      const [, restored, ...more] = quotaEvents();
      expect(more).toEqual([]);
      expect(restored).toMatchObject({
        runId: null,
        type: 'agent.quota_restored',
        data: { agentId: 'coder', since, restoredAt: attempts[2]?.endedAt },
      });
      expect(noticeFor(restored as EventRow, undefined)).toMatchObject({
        kind: 'quota',
        title: 'Agent coder 额度已恢复',
        about: 'agents',
      });
    });

    it('tells nothing while no work waits for the quota', async () => {
      h = await harness({ workflow: WORKFLOW, master: { ...LONG, agentQuotaNotifyAfterMs: 100 } });
      h.scripts.coder = () => limited();
      const run = h.run();
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the rate limit');
      await h.waitStatus(run.id, 'queued');
      // Nothing waits for the agent any more: the work did not stop for it.
      expect((await h.master.engine.cancel(run.id)).status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 250));
      // Out of quota all the same, and long enough.
      expect(h.master.engine.quotas.limit('coder')).not.toBeNull();
      h.master.engine.checkQuotas();
      expect(quotaEvents()).toEqual([]);
    });

    it('tells nothing of a quota back before work waited that long', async () => {
      h = await harness({
        workflow: WORKFLOW,
        master: { rateLimitWait: { firstMs: 50, maxMs: 50, marginMs: 0 } },
      });
      let calls = 0;
      h.scripts.coder = (ctx) => (++calls === 1 ? limited() : writeFeature(ctx));
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(calls).toBe(2);
      expect(quotaEvents()).toEqual([]);
    });

    it('is the same time out of quota after a Master restart: told once, and once more when it is back', async () => {
      const told = { ...LONG, agentQuotaNotifyAfterMs: 0 };
      const first = await harness({ workflow: WORKFLOW, master: told });
      h = first;
      first.scripts.coder = () => limited();
      const run = first.run();
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the rate limit');
      await first.waitStatus(run.id, 'queued');
      await waitFor(() => quotaEvents(first).length === 1, 'the quota to be told');
      const since = first.master.store.listRunAttempts(run.id)[0]?.endedAt;
      expect(quotaEvents(first).map((e) => [e.type, e.data.since])).toEqual([
        ['agent.quota_exhausted', since],
      ]);
      await first.close();

      let now = Date.now();
      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: { ...told, now: () => now },
      });
      let quota = false;
      h.scripts.coder = (ctx) => (quota ? writeFeature(ctx) : limited());
      // The start looked again and found it told already.
      expect(quotaEvents().map((e) => e.type)).toEqual(['agent.quota_exhausted']);
      now = Date.parse(eventData(run.id, 'task.rate_limited')[0]?.retryAt as string) + 1000;
      h.master.engine.kick();
      await waitFor(
        () => eventData(run.id, 'task.rate_limited').length === 2,
        'the limit after the restart',
      );
      await h.waitStatus(run.id, 'queued');
      // Still the time out of quota told before the restart: not told again.
      expect(quotaEvents().map((e) => e.type)).toEqual(['agent.quota_exhausted']);

      quota = true;
      now = Date.parse(eventData(run.id, 'task.rate_limited')[1]?.retryAt as string) + 1000;
      h.master.engine.kick();
      await h.waitStatus(run.id, 'completed');
      const attempts = h.master.store.listRunAttempts(run.id);
      expect(quotaEvents().map((e) => [e.type, e.data.since, e.data.restoredAt])).toEqual([
        ['agent.quota_exhausted', since, undefined],
        ['agent.quota_restored', since, attempts[2]?.endedAt],
      ]);
    });

    it('tells it when the Master starts, once the Run it left waiting has waited long enough', async () => {
      const first = await harness({ workflow: WORKFLOW, master: { ...LONG } });
      h = first;
      first.scripts.coder = () => limited();
      const run = first.run();
      await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the rate limit');
      await first.waitStatus(run.id, 'queued');
      // 30 minutes by default: not yet.
      expect(quotaEvents(first)).toEqual([]);
      await first.close();

      // A minute later, with a minute's threshold: told as the new Master starts.
      const now = Date.now() + 61_000;
      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: { ...LONG, agentQuotaNotifyAfterMs: 60_000, now: () => now },
      });
      expect(quotaEvents().map((e) => [e.type, e.data.waitingRuns, e.data.waitingScouts])).toEqual([
        ['agent.quota_exhausted', 1, 0],
      ]);
    });
  });
});

describe('engine: on_rate_limit and agents known to be out of quota', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Only a coding stage, where an agent error would wait for a human at once. */
  const WORKFLOW = `
id: dev
defaults:
  escalate: { max_retries: 1, on_agent_error: human, on_rate_limit: switch_agent }
stages:
  - id: implement
    agent: coder
`;
  /** Two agents that can code: neither would be switched to an agent of another job. */
  const AGENTS = `
agents:
  coder: { cli: fake, model: coder }
  coder2: { cli: fake, model: coder2 }
`;
  /** WORKFLOW waiting for the quota in place (on_rate_limit left out), `more` replacements made. */
  const waiting = (...more: [string, string][]) =>
    more.reduce(
      (yaml, [from, to]) => yaml.replace(from, to),
      WORKFLOW.replace(', on_rate_limit: switch_agent', ''),
    );
  const LIMIT_ERROR = '额度用尽或被限流';
  const limited = (): FakeOutcome => ({
    status: 'failed',
    error: LIMIT_ERROR,
    errorKind: 'rate_limited',
  });
  const writeFeature = (ctx: FakeContext): FakeOutcome => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    return done();
  };
  const statuses = (runId: string) => eventData(runId, 'run.status').map((d) => d.status);
  /** A wait long enough that nothing tries again unless the test makes it. */
  const LONG = { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 0 } };
  /** An adapter whose CLI cannot run an agent read-only, running the fake's scripts. */
  const writeOnly = (fake: FakeAdapter): AgentAdapter => ({
    cli: 'fake-rw',
    start: (input) => fake.start(input),
  });

  it('hands a task whose agent hit its limit to another agent, which goes on from there; nothing is used up', async () => {
    h = await harness({ agents: AGENTS, workflow: WORKFLOW, master: LONG });
    let coderCalls = 0;
    h.scripts.coder = (ctx) => {
      // The verify command sends the first execution back; the rework hits the limit midway.
      if (++coderCalls === 1) return done();
      writeFile(join(ctx.input.workdir, 'partial.txt'), 'half done\n');
      return limited();
    };
    let seen: { partial: boolean; prompt: string } | undefined;
    h.scripts.coder2 = (ctx) => {
      seen = {
        partial: existsSync(join(ctx.input.workdir, 'partial.txt')),
        prompt: ctx.input.prompt,
      };
      return writeFeature(ctx);
    };
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'coder2']);
    // The rework resumed coder's session; coder2 starts a session of its own, with the feedback
    // and the changes so far.
    expect(h.fake.calls.map((c) => c.resumeSessionId !== undefined)).toEqual([false, true, false]);
    expect(seen?.partial).toBe(true);
    expect(seen?.prompt).toContain('grep -q ok feature.txt');
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.agentId).toBe('coder2');
    // Only the rework used one up.
    expect(task.retries).toBe(1);
    const attempts = h.master.store.listAttempts(task.id);
    expect(attempts.map((a) => [a.agentId, a.outcome])).toEqual([
      ['coder', 'rework'],
      ['coder', 'rate_limited'],
      ['coder2', 'passed'],
    ]);
    const [switched] = eventData(run.id, 'task.agent_switched');
    expect(eventData(run.id, 'task.agent_switched')).toEqual([
      {
        taskId: task.id,
        from: 'coder',
        to: 'coder2',
        reason: 'rate_limited',
        retryAt: expect.any(String),
        delayMs: 600_000,
        resetAt: null,
        error: LIMIT_ERROR,
      },
    ]);
    // Went on at once: no wait, no retry after an error, nothing for a human.
    expect(eventData(run.id, 'task.rate_limited')).toEqual([]);
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([]);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
    expect(statuses(run.id)).toEqual(['running', 'completed']);
    expect(completed.error).toBeNull();
    // coder's quota is known to be used up until it is expected back.
    expect(h.master.engine.quotas.limit('coder')).toEqual({
      since: attempts[1]?.endedAt,
      until: switched?.retryAt,
    });
    expect(h.master.engine.quotas.limit('coder2')).toBeNull();

    // A later Run's task goes to coder2 before coder is started at all.
    const later = h.run('再加一个');
    await h.waitStatus(later.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'coder2', 'coder2']);
    const laterTask = h.master.store.listRunTasks(later.id)[0] as Task;
    expect(eventData(later.id, 'task.agent_switched')).toEqual([
      {
        taskId: laterTask.id,
        from: 'coder',
        to: 'coder2',
        reason: 'rate_limited',
        retryAt: switched?.retryAt,
        since: attempts[1]?.endedAt,
        quotaKnown: true,
      },
    ]);
    expect(h.master.store.listAttempts(laterTask.id).map((a) => a.agentId)).toEqual(['coder2']);
  });

  it("hands a claude-code agent's task, out of quota, to an opencode agent among its candidates", async () => {
    // Stand-ins for the two CLIs: the Run sees their agents as claude-code's and opencode's.
    const claude = new FakeAdapter((ctx) => {
      writeFile(join(ctx.input.workdir, 'partial.txt'), 'half done\n');
      return limited();
    }, 'claude-code');
    let seen: { partial: boolean; prompt: string } | undefined;
    const opencode = new FakeAdapter((ctx) => {
      seen = {
        partial: existsSync(join(ctx.input.workdir, 'partial.txt')),
        prompt: ctx.input.prompt,
      };
      return writeFeature(ctx);
    }, 'opencode');
    h = await harness({
      agents: `
agents:
  claude-coder: { cli: claude-code, model: opus, tier: high, cost: high }
  opencode-coder: { cli: opencode, model: openrouter/qwen/qwen3-coder, tier: high, cost: mid }
`,
      workflow: `
id: dev
defaults:
  escalate: { max_retries: 1, on_agent_error: human, on_rate_limit: switch_agent }
stages:
  - id: implement
    agent_candidates: [claude-coder, opencode-coder]
`,
      master: { ...LONG, adapters: [claude, opencode] },
    });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    // No difficulty: the first candidate coded, until claude-code's quota ran out.
    expect(claude.calls.map((c) => c.model)).toEqual(['opus']);
    // The opencode agent went on with the same task, its model passed as written, in a session
    // of its own, with the work so far and the goal.
    expect(opencode.calls.map((c) => [c.model, c.resumeSessionId])).toEqual([
      ['openrouter/qwen/qwen3-coder', undefined],
    ]);
    expect(opencode.calls[0]?.workdir).toBe(claude.calls[0]?.workdir);
    expect(seen?.partial).toBe(true);
    expect(seen?.prompt).toContain('添加 feature.txt');
    const tasks = h.master.store.listRunTasks(run.id);
    expect(tasks.map((task) => task.agentId)).toEqual(['opencode-coder']);
    const task = tasks[0] as Task;
    expect(h.master.store.listAttempts(task.id).map((a) => [a.agentId, a.outcome])).toEqual([
      ['claude-coder', 'rate_limited'],
      ['opencode-coder', 'passed'],
    ]);
    expect(eventData(run.id, 'task.agent_switched')).toMatchObject([
      { taskId: task.id, from: 'claude-coder', to: 'opencode-coder', reason: 'rate_limited' },
    ]);
    // Went on at once: no wait for claude-code's quota, nothing for a human.
    expect(eventData(run.id, 'task.rate_limited')).toEqual([]);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
    expect(completed.error).toBeNull();
    expect(h.master.engine.quotas.limit('claude-coder')).not.toBeNull();
    expect(h.master.engine.quotas.limit('opencode-coder')).toBeNull();
  });

  it('waits in place when the agent it switched to hits its limit too', async () => {
    h = await harness({ agents: AGENTS, workflow: WORKFLOW, master: LONG });
    h.scripts.coder = limited;
    h.scripts.coder2 = limited;
    const run = h.run();
    await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the wait');
    const waiting = await h.waitStatus(run.id, 'queued');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder2']);
    expect(eventData(run.id, 'task.agent_switched').map((d) => [d.from, d.to])).toEqual([
      ['coder', 'coder2'],
    ]);
    // Neither agent has quota: the task waits for coder2, its agent now.
    expect(eventData(run.id, 'task.rate_limited')).toMatchObject([{ agentId: 'coder2' }]);
    expect(h.master.engine.rateLimited(waiting)).toMatchObject({
      kind: 'rate_limited',
      agentId: 'coder2',
    });
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.retries).toBe(0);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
  });

  it("tells nothing of an agent's quota when its task went on with another agent", async () => {
    h = await harness({
      agents: AGENTS,
      workflow: WORKFLOW,
      master: { ...LONG, agentQuotaNotifyAfterMs: 0 },
    });
    h.scripts.coder = limited;
    h.scripts.coder2 = writeFeature;
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder2']);
    // coder is out of quota, long enough, but no work stopped for it.
    expect(h.master.engine.quotas.limit('coder')).not.toBeNull();
    h.master.engine.checkQuotas();
    const told = h.master.store
      .listGlobalEvents({ limit: 500 })
      .filter((e) => e.type === 'agent.quota_exhausted' || e.type === 'agent.quota_restored');
    expect(told).toEqual([]);
  });

  it('switches a read-only stage only to an agent that can run read-only', async () => {
    const scripts: Record<string, Script> = {
      assessor: limited,
      writer: () => {
        throw new Error('writer cannot run read-only');
      },
      backup: () => assessment('go'),
      coder: writeFeature,
    };
    const fake = new FakeAdapter((ctx) => (scripts[ctx.input.model] as Script)(ctx));
    h = await harness({
      // writer is the cheapest, but its CLI cannot run read-only.
      agents: `
agents:
  assessor: { cli: fake, model: assessor, tier: high }
  writer: { cli: fake-rw, model: writer, tier: high, cost: low }
  backup: { cli: fake, model: backup, tier: high }
  coder: { cli: fake, model: coder }
`,
      workflow: `
id: dev
defaults:
  escalate: { max_retries: 0, on_agent_error: human, on_rate_limit: switch_agent }
stages:
  - id: assess
    kind: assess
    agent: assessor
  - id: implement
    agent: coder
    inputs: [assessment]
`,
      scripts,
      master: { ...LONG, adapters: [fake, writeOnly(fake)] },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(fake.calls.map((c) => c.model)).toEqual(['assessor', 'backup', 'coder']);
    expect(eventData(run.id, 'task.agent_switched')).toMatchObject([
      { from: 'assessor', to: 'backup', reason: 'rate_limited' },
    ]);
  });

  it('waits in place, as before, when no other agent can take a read-only stage over', async () => {
    const scripts: Record<string, Script> = {
      coder: (ctx) => (ctx.input.readOnly ? limited() : writeFeature(ctx)),
      writer: () => {
        throw new Error('writer cannot run read-only');
      },
    };
    const fake = new FakeAdapter((ctx) => (scripts[ctx.input.model] as Script)(ctx));
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder }
  writer: { cli: fake-rw, model: writer }
`,
      workflow: WORKFLOW.replace('    agent: coder\n', '    agent: coder\n    planning: llm\n'),
      scripts,
      master: { ...LONG, adapters: [fake, writeOnly(fake)] },
    });
    const run = h.run();
    await waitFor(() => eventData(run.id, 'task.rate_limited').length === 1, 'the wait');
    const waiting = await h.waitStatus(run.id, 'queued');
    expect(fake.calls.map((c) => [c.model, c.readOnly])).toEqual([['coder', true]]);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    const [task] = h.master.store.listRunTasks(run.id) as [Task];
    expect(task.kind).toBe('plan');
    expect(eventData(run.id, 'task.rate_limited')).toEqual([
      {
        taskId: task.id,
        agentId: 'coder',
        retryAt: expect.any(String),
        delayMs: 600_000,
        resetAt: null,
        since: h.master.store.listAttempts(task.id)[0]?.startedAt,
        error: LIMIT_ERROR,
      },
    ]);
    expect(h.master.engine.rateLimited(waiting)).toMatchObject({
      kind: 'rate_limited',
      agentId: 'coder',
    });
  });

  it('without on_rate_limit, waits for the agent in place as before, with another agent free', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: waiting(['on_agent_error: human', 'on_agent_error: switch_agent']),
      master: { rateLimitWait: { firstMs: 50, maxMs: 50, marginMs: 0 } },
    });
    let calls = 0;
    h.scripts.coder = (ctx) => (++calls === 1 ? limited() : writeFeature(ctx));
    h.scripts.coder2 = () => {
      throw new Error('coder2 should not run');
    };
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder']);
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.agentId).toBe('coder');
    expect(task.retries).toBe(0);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(eventData(run.id, 'task.rate_limited')).toEqual([
      {
        taskId: task.id,
        agentId: 'coder',
        retryAt: expect.any(String),
        delayMs: 50,
        resetAt: null,
        since: h.master.store.listAttempts(task.id)[0]?.startedAt,
        error: LIMIT_ERROR,
      },
    ]);
    expect(statuses(run.id)).toEqual(['running', 'queued', 'running', 'completed']);
  });

  it('a round with agent_candidates passes over a candidate known to be out of quota', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: waiting(['agent: coder', 'agent_candidates: [coder, coder2]']),
      master: LONG,
    });
    h.scripts.coder = (ctx) =>
      ctx.input.prompt.includes('第一个') ? limited() : writeFeature(ctx);
    h.scripts.coder2 = writeFeature;
    const first = h.run('第一个');
    await waitFor(() => eventData(first.id, 'task.rate_limited').length === 1, 'the limit');
    await h.waitStatus(first.id, 'queued');

    const second = h.run('第二个');
    await h.waitStatus(second.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder2']);
    const [task] = h.master.store.listRunTasks(second.id) as [Task];
    expect(eventData(second.id, 'agent.selected')).toEqual([
      {
        stageId: 'implement',
        round: 1,
        taskId: task.id,
        agentId: 'coder2',
        difficulty: null,
        reason: 'first',
        candidates: ['coder', 'coder2'],
        outOfQuota: ['coder'],
      },
    ]);
    // The first Run still waits for coder, its task's agent.
    expect(h.master.engine.rateLimited(h.master.store.getRun(first.id))).toMatchObject({
      agentId: 'coder',
    });
  });

  describe('a queued Run whose agent is known to be out of quota', () => {
    /**
     * A harness whose first Run ("第一个") waits LONG for coder's quota, which ran out: when coder
     * is expected back (`until`) and since when it has been out of quota (`since`). coder does
     * the work of any other Run.
     */
    async function limitedCoder(
      opts: HarnessOptions = {},
    ): Promise<{ hh: Harness; first: Run; until: string; since: string }> {
      const hh = await harness({ agents: AGENTS, workflow: waiting(), ...opts });
      h = hh;
      hh.scripts.coder = (ctx) =>
        ctx.input.prompt.includes('第一个') ? limited() : writeFeature(ctx);
      const first = hh.run('第一个');
      await waitFor(() => eventData(first.id, 'task.rate_limited').length === 1, 'the limit');
      await hh.waitStatus(first.id, 'queued');
      const until = eventData(first.id, 'task.rate_limited')[0]?.retryAt as string;
      const since = hh.master.store.listRunAttempts(first.id)[0]?.endedAt as string;
      return { hh, first, until, since };
    }
    /** Starts a second Run and returns once it waits for the quota in the queue. */
    async function waitingRun(hh: Harness, workflow?: string): Promise<Run> {
      if (workflow) writeFile(join(hh.home, 'workflows', 'dev.yaml'), workflow);
      if (workflow) hh.master.configWatcher.reload();
      const second = hh.run('第二个');
      await waitFor(() => eventData(second.id, 'task.rate_limited').length === 1, 'the wait');
      await hh.waitStatus(second.id, 'queued');
      await waitFor(() => hh.master.engine.activeRunIds.length === 0, 'the engine to be idle');
      return second;
    }

    it('waits until the agent is expected back without starting it, then goes on', async () => {
      let now = Date.now();
      const { hh, until, since } = await limitedCoder({ master: { ...LONG, now: () => now } });
      const second = await waitingRun(hh);
      // coder was not started for the second Run.
      expect(hh.fake.calls.map((c) => c.prompt.includes('第二个'))).toEqual([false]);
      const [task] = hh.master.store.listRunTasks(second.id) as [Task];
      expect(hh.master.store.listAttempts(task.id)).toEqual([]);
      expect(eventData(second.id, 'task.rate_limited')).toEqual([
        { taskId: task.id, agentId: 'coder', retryAt: until, since, error: null, quotaKnown: true },
      ]);
      expect(eventData(second.id, 'task.agent_switched')).toEqual([]);
      expect(statuses(second.id)).toEqual(['running', 'queued']);
      // The dashboard shows the wait as any wait for the quota.
      expect(hh.master.engine.rateLimited(hh.master.store.getRun(second.id))).toEqual({
        kind: 'rate_limited',
        agentId: 'coder',
        retryAt: until,
        since,
        error: null,
      });

      // Not before coder is expected back.
      now = Date.parse(until) - 1000;
      hh.master.engine.kick();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(hh.master.store.getRun(second.id).status).toBe('queued');

      // coder's quota is back for both Runs.
      hh.scripts.coder = writeFeature;
      now = Date.parse(until) + 1000;
      hh.master.engine.kick();
      await hh.waitStatus(second.id, 'completed');
      expect(hh.master.store.listAttempts(task.id).map((a) => a.outcome)).toEqual(['passed']);
    });

    it('waits so too with agent_candidates when every candidate is out of quota', async () => {
      const { hh, until } = await limitedCoder({ master: LONG });
      // coder2 runs out of quota on a Run of its own.
      hh.scripts.coder2 = limited;
      const candidates = waiting(['agent: coder', 'agent_candidates: [coder, coder2]']);
      const other = await waitingRun(hh, candidates);
      expect(hh.master.store.listRunTasks(other.id).map((t) => t.agentId)).toEqual(['coder2']);
      expect(eventData(other.id, 'task.rate_limited')).toMatchObject([{ agentId: 'coder2' }]);

      // Chosen as if no candidate were out of quota (the first, without a difficulty), and not
      // started.
      const third = hh.run('第三个');
      await waitFor(() => eventData(third.id, 'task.rate_limited').length === 1, 'the wait');
      await hh.waitStatus(third.id, 'queued');
      expect(hh.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder2']);
      const [task] = hh.master.store.listRunTasks(third.id) as [Task];
      expect(eventData(third.id, 'agent.selected')).toEqual([
        {
          stageId: 'implement',
          round: 1,
          taskId: task.id,
          agentId: 'coder',
          difficulty: null,
          reason: 'first',
          candidates: ['coder', 'coder2'],
          outOfQuota: ['coder', 'coder2'],
        },
      ]);
      expect(eventData(third.id, 'task.rate_limited')).toMatchObject([
        { agentId: 'coder', retryAt: until, quotaKnown: true },
      ]);
    });

    it('keeps the wait across a Master restart', async () => {
      const { hh: first, until, since } = await limitedCoder({ master: LONG });
      const second = await waitingRun(first);
      await first.close();

      let now = Date.now();
      h = await harness({
        agents: AGENTS,
        workflow: waiting(),
        home: first.home,
        repoDir: first.repoDir,
        master: { ...LONG, now: () => now },
      });
      h.scripts.coder = writeFeature;
      expect(h.master.engine.rateLimited(h.master.store.getRun(second.id))).toEqual({
        kind: 'rate_limited',
        agentId: 'coder',
        retryAt: until,
        since,
        error: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.fake.calls).toEqual([]);

      now = Date.parse(until) + 1000;
      h.master.engine.kick();
      await h.waitStatus(second.id, 'completed');
    });

    it('a human pausing and resuming it starts the agent once all the same', async () => {
      const { hh } = await limitedCoder({ master: LONG });
      const second = await waitingRun(hh);
      expect((await hh.master.engine.pause(second.id)).status).toBe('paused');
      hh.master.engine.resume(second.id);
      await hh.waitStatus(second.id, 'completed');
      expect(hh.fake.calls.map((c) => c.prompt.includes('第二个'))).toEqual([false, true]);
      expect(eventData(second.id, 'task.rate_limited')).toHaveLength(1);
    });

    it('a pause before it ever waited for the quota does not start the agent', async () => {
      const { hh, until } = await limitedCoder({ master: LONG });
      // Queued with work switched off, paused and resumed before its first attempt: the human
      // asked nothing of coder's quota then.
      hh.master.engine.setWorking(false);
      const second = hh.run('第二个');
      expect((await hh.master.engine.pause(second.id)).status).toBe('paused');
      hh.master.engine.resume(second.id);
      hh.master.engine.setWorking(true);
      await waitFor(() => eventData(second.id, 'task.rate_limited').length === 1, 'the wait');
      await hh.waitStatus(second.id, 'queued');
      expect(hh.fake.calls.map((c) => c.prompt.includes('第二个'))).toEqual([false]);
      expect(eventData(second.id, 'task.rate_limited')).toMatchObject([
        { agentId: 'coder', retryAt: until, quotaKnown: true },
      ]);
    });

    it('is work waiting for the quota, which a human is told of once it lasts', async () => {
      let now = Date.now();
      const { hh, until, since } = await limitedCoder({
        master: { ...LONG, agentQuotaNotifyAfterMs: 60_000, now: () => now },
      });
      const told = () =>
        hh.master.store
          .listGlobalEvents({ limit: 500 })
          .filter((e) => e.type === 'agent.quota_exhausted');
      expect(told()).toEqual([]);
      // Out of quota long enough as the second Run starts waiting for it, without starting coder:
      // told then, with both Runs waiting.
      now = Date.parse(since) + 61_000;
      await waitingRun(hh);
      expect(told().map((e) => e.data)).toEqual([
        { agentId: 'coder', since, until, waitingRuns: 2, waitingScouts: 0 },
      ]);
    });

    it('is told of once work has waited that long, not at once when the agent ran out long before', async () => {
      let now = Date.now();
      const { hh, first, until, since } = await limitedCoder({
        master: { ...LONG, agentQuotaNotifyAfterMs: 60_000, now: () => now },
      });
      const told = () =>
        hh.master.store
          .listGlobalEvents({ limit: 500 })
          .filter((e) => e.type === 'agent.quota_exhausted');
      // Paused: nothing waits for coder's quota, which stays out.
      await hh.master.engine.pause(first.id);
      // Out of quota for 5 minutes when the second Run begins to wait for it: not told then.
      now = Date.parse(since) + 5 * 60_000;
      await waitingRun(hh);
      hh.master.engine.checkQuotas();
      expect(told()).toEqual([]);
      now += 59_000;
      hh.master.engine.checkQuotas();
      expect(told()).toEqual([]);
      // Once it has waited that long.
      now += 2_000;
      hh.master.engine.checkQuotas();
      expect(told().map((e) => e.data)).toEqual([
        { agentId: 'coder', since, until, waitingRuns: 1, waitingScouts: 0 },
      ]);
    });
  });
});

describe('engine: agent API unreachable', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Only a coding stage, where an agent error would hand the task to coder2 at once. */
  const WORKFLOW = `
id: dev
defaults:
  escalate: { max_retries: 0, on_agent_error: switch_agent }
stages:
  - id: implement
    agent: coder
`;
  const BLOCKED =
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed";
  const unreachable = (error = BLOCKED): FakeOutcome => ({
    status: 'failed',
    error,
    errorKind: 'unreachable',
  });
  const writeFeature = (ctx: FakeContext): FakeOutcome => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    return done();
  };
  /** A wait long enough that nothing tries again unless the test makes it. */
  const LONG = { unreachableWait: { firstMs: 600_000, maxMs: 600_000 } };

  it('waits and tries the same task again, using up no retry and switching no agent, then completes', async () => {
    h = await harness({
      workflow: WORKFLOW,
      master: { unreachableWait: { firstMs: 10, maxMs: 25 } },
    });
    let calls = 0;
    h.scripts.coder = (ctx) => (++calls <= 4 ? unreachable() : writeFeature(ctx));
    h.scripts.coder2 = () => {
      throw new Error('coder2 should not run');
    };
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder', 'coder', 'coder', 'coder']);
    const task = h.master.store.listRunTasks(run.id)[0] as Task;
    expect(task.retries).toBe(0);
    expect(task.agentId).toBe('coder');
    const attempts = h.master.store.listAttempts(task.id);
    expect(attempts.map((a) => a.outcome)).toEqual([
      'unreachable',
      'unreachable',
      'unreachable',
      'unreachable',
      'passed',
    ]);
    // 10, 20, then at most 25 ms; each wait since the first attempt that could not reach the API.
    const since = attempts[0]?.startedAt;
    const events = eventData(run.id, 'task.unreachable');
    expect(events.map((d) => d.delayMs)).toEqual([10, 20, 25, 25]);
    expect(events[0]).toEqual({
      taskId: task.id,
      agentId: 'coder',
      retryAt: expect.any(String),
      delayMs: 10,
      since,
      error: BLOCKED,
    });
    expect(events.map((d) => d.since)).toEqual([since, since, since, since]);
    // Waited in the queue: no retry after an error, no other agent, nothing for a human.
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([]);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(eventData(run.id, 'task.rate_limited')).toEqual([]);
    expect(eventData(run.id, 'run.blocked')).toEqual([]);
    expect(eventData(run.id, 'run.status').map((d) => d.status)).toEqual([
      'running',
      'queued',
      'running',
      'queued',
      'running',
      'queued',
      'running',
      'queued',
      'running',
      'completed',
    ]);
    expect(completed.blocked).toBeNull();
    expect(completed.error).toBeNull();
    expect(h.master.engine.rateLimited(completed)).toBeNull();
  });

  it('neither counts as an agent error nor starts the count again; a new series waits from the start', async () => {
    h = await harness({
      workflow: WORKFLOW.replace(
        'max_retries: 0, on_agent_error: switch_agent',
        'max_retries: 1, on_agent_error: retry',
      ),
      master: { unreachableWait: { firstMs: 10, maxMs: 25 } },
    });
    const outcomes: FakeOutcome[] = [
      unreachable(),
      { status: 'failed', error: 'boom 1' },
      unreachable(),
      unreachable(),
      { status: 'failed', error: 'boom 2' },
    ];
    let calls = 0;
    h.scripts.coder = () => outcomes[calls++] ?? done();
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(calls).toBe(5);
    expect(eventData(run.id, 'task.unreachable').map((d) => d.delayMs)).toEqual([10, 10, 20]);
    // boom 1 used the one retry; the unreachable API after it did not give another.
    expect(eventData(run.id, 'task.retry_after_error').map((d) => d.error)).toEqual(['boom 1']);
    expect(failed.error).toContain('boom 2');
    // The second series waits since its own first attempt.
    const attempts = h.master.store.listRunAttempts(run.id);
    expect(eventData(run.id, 'task.unreachable').map((d) => d.since)).toEqual([
      attempts[0]?.startedAt,
      attempts[2]?.startedAt,
      attempts[2]?.startedAt,
    ]);
  });

  it('waits in the queue, not executing, while other Runs go on; pausing and resuming tries again at once', async () => {
    h = await harness({ workflow: WORKFLOW, master: LONG });
    let reachable = false;
    h.scripts.coder = (ctx) =>
      ctx.input.prompt.includes('第一个') && !reachable ? unreachable() : writeFeature(ctx);
    const first = h.run('第一个');
    await waitFor(() => eventData(first.id, 'task.unreachable').length === 1, 'the API outage');
    const waiting = await h.waitStatus(first.id, 'queued');
    await waitFor(() => h?.master.engine.activeRunIds.length === 0, 'the engine to be idle');
    expect(waiting.blocked).toBeNull();
    const wait = h.master.engine.rateLimited(waiting);
    expect(wait).toEqual({
      kind: 'unreachable',
      agentId: 'coder',
      retryAt: eventData(first.id, 'task.unreachable')[0]?.retryAt,
      since: h.master.store.listRunAttempts(first.id)[0]?.startedAt,
      error: BLOCKED,
    });
    expect(Date.parse(wait?.retryAt as string) - Date.now()).toBeGreaterThan(500_000);
    expect(h.master.engine.waitingForMaxRuns(waiting)).toBe(false);

    // Another Run goes ahead meanwhile; the waiting one stays in the queue.
    const second = h.run('第二个');
    await h.waitStatus(second.id, 'completed');
    expect(h.master.store.getRun(first.id).status).toBe('queued');

    reachable = true;
    expect((await h.master.engine.pause(first.id)).status).toBe('paused');
    expect(h.master.engine.rateLimited(h.master.store.getRun(first.id))).toBeNull();
    h.master.engine.resume(first.id);
    const completed = await h.waitStatus(first.id, 'completed');
    expect(h.fake.calls.map((c) => c.prompt.includes('第一个'))).toEqual([true, false, true]);
    expect(completed.error).toBeNull();
    expect(eventData(first.id, 'task.agent_switched')).toEqual([]);
  });

  it('a Run cancelled while it waits ends there and tries no more', async () => {
    h = await harness({ workflow: WORKFLOW, master: LONG });
    h.scripts.coder = () => unreachable();
    const run = h.run();
    await waitFor(() => eventData(run.id, 'task.unreachable').length === 1, 'the API outage');
    await h.waitStatus(run.id, 'queued');
    expect((await h.master.engine.cancel(run.id)).status).toBe('cancelled');
    expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))).toBeNull();
    h.master.engine.kick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.fake.calls).toHaveLength(1);
    expect(h.master.store.getRun(run.id).status).toBe('cancelled');
  });

  it("keeps an issue's Run going: no failure, the issue stays at its first attempt", async () => {
    const gh = new FakeGitHub();
    h = await harness({
      config: 'github:\n  repos:\n    demo:\n      template: dev\n',
      github: gh,
      workflow: WORKFLOW,
      master: { unreachableWait: { firstMs: 10, maxMs: 10 } },
    });
    let calls = 0;
    h.scripts.coder = (ctx) => (++calls <= 3 ? unreachable() : writeFeature(ctx));
    gh.add({ title: '加 feature', body: '写 feature.txt', labels: [LABELS.ready] });
    await h.master.issues.poll();
    const [run] = h.master.store.listRuns().filter((r) => r.issue?.number === 1);
    expect(run).toBeDefined();
    const completed = await h.waitStatus((run as Run).id, 'completed');
    expect(calls).toBe(4);
    expect(completed.issue?.attempt).toBe(1);
    await h.master.issues.sync();
    expect(h.master.store.listRuns().filter((r) => r.issue?.number === 1)).toHaveLength(1);
    expect(gh.get(1).labels).not.toContain(LABELS.failed);
  });

  describe("telling a human of the agent's outage", () => {
    /** The agent.unreachable and agent.reachable events, oldest first. */
    const outageEvents = (t: Harness = h as Harness) =>
      t.master.store
        .listGlobalEvents({ limit: 500 })
        .filter((e) => e.type === 'agent.unreachable' || e.type === 'agent.reachable')
        .reverse();

    it('tells it once when it has lasted, then once more when it is over', async () => {
      h = await harness({
        workflow: WORKFLOW,
        master: { unreachableWait: { firstMs: 10, maxMs: 25 }, agentUnreachableNotifyAfterMs: 50 },
      });
      let calls = 0;
      h.scripts.coder = (ctx) => (++calls <= 5 ? unreachable() : writeFeature(ctx));
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      const attempts = h.master.store.listRunAttempts(run.id);
      expect(attempts.map((a) => a.outcome)).toEqual([...Array(5).fill('unreachable'), 'passed']);
      // Since the end of the first attempt that could not reach the API; over with the one that
      // got an answer.
      const since = attempts[0]?.endedAt;
      const [unreachableEvent, reachableEvent, ...more] = outageEvents();
      expect(more).toEqual([]);
      expect(unreachableEvent).toMatchObject({
        runId: null,
        type: 'agent.unreachable',
        data: { agentId: 'coder', since, error: BLOCKED, scope: 'run' },
      });
      expect(reachableEvent).toMatchObject({
        runId: null,
        type: 'agent.reachable',
        data: { agentId: 'coder', since, reachableAt: attempts[5]?.endedAt },
      });
      // Not before it had lasted: 50 ms here, 30 minutes by default.
      expect(Date.parse(unreachableEvent?.ts ?? '') - Date.parse(since ?? '')).toBeGreaterThan(49);
      // Both notify, with the agent in the title.
      expect(noticeFor(unreachableEvent as EventRow, undefined)).toMatchObject({
        kind: 'unreachable',
        title: 'Agent 连不上 API：coder',
        runId: null,
      });
      expect(noticeFor(reachableEvent as EventRow, undefined)).toMatchObject({
        kind: 'unreachable',
        title: 'Agent 又连上了 API：coder',
      });
    });

    it('tells nothing of an outage over before it lasted', async () => {
      h = await harness({
        workflow: WORKFLOW,
        master: { unreachableWait: { firstMs: 10, maxMs: 25 } },
      });
      let calls = 0;
      h.scripts.coder = (ctx) => (++calls <= 3 ? unreachable() : writeFeature(ctx));
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(calls).toBe(4);
      expect(outageEvents()).toEqual([]);
    });

    it('is the same outage after a Master restart: told once, and once more when it is over', async () => {
      const told = { ...LONG, agentUnreachableNotifyAfterMs: 0 };
      const first = await harness({ workflow: WORKFLOW, master: told });
      h = first;
      first.scripts.coder = () => unreachable();
      const run = first.run();
      await waitFor(() => eventData(run.id, 'task.unreachable').length === 1, 'the API outage');
      await first.waitStatus(run.id, 'queued');
      const since = first.master.store.listRunAttempts(run.id)[0]?.endedAt;
      expect(outageEvents(first).map((e) => [e.type, e.data.since])).toEqual([
        ['agent.unreachable', since],
      ]);
      await first.close();

      let now = Date.now();
      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: { ...told, now: () => now },
      });
      let reachable = false;
      h.scripts.coder = (ctx) => (reachable ? writeFeature(ctx) : unreachable());
      now = Date.parse(eventData(run.id, 'task.unreachable')[0]?.retryAt as string) + 1000;
      h.master.engine.kick();
      await waitFor(
        () => eventData(run.id, 'task.unreachable').length === 2,
        'the API outage after the restart',
      );
      // Still the outage told before the restart: not told again.
      expect(outageEvents().map((e) => e.type)).toEqual(['agent.unreachable']);

      reachable = true;
      now = Date.parse(eventData(run.id, 'task.unreachable')[1]?.retryAt as string) + 1000;
      h.master.engine.kick();
      await h.waitStatus(run.id, 'completed');
      const attempts = h.master.store.listRunAttempts(run.id);
      expect(outageEvents().map((e) => [e.type, e.data])).toEqual([
        ['agent.unreachable', { agentId: 'coder', since, error: BLOCKED, scope: 'run' }],
        ['agent.reachable', { agentId: 'coder', since, reachableAt: attempts[2]?.endedAt }],
      ]);
    });
  });

  describe('across a Master restart', () => {
    /** A Run whose agent could not reach its API, waiting in the queue for ten minutes. */
    async function waitingRun(): Promise<{ first: Harness; run: Run }> {
      const first = await harness({ workflow: WORKFLOW, master: LONG });
      h = first;
      first.scripts.coder = () => unreachable();
      const run = first.run();
      await waitFor(() => eventData(run.id, 'task.unreachable').length === 1, 'the API outage');
      await first.waitStatus(run.id, 'queued');
      await waitFor(() => first.master.engine.activeRunIds.length === 0, 'the engine to be idle');
      return { first, run };
    }

    it('waits on until the time it was given, since when it began, then goes on', async () => {
      const { first, run } = await waitingRun();
      const [event] = eventData(run.id, 'task.unreachable');
      const retryAt = event?.retryAt as string;
      const since = first.master.store.listRunAttempts(run.id)[0]?.startedAt;
      expect(event?.since).toBe(since);
      await first.close();

      let now = Date.now();
      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: { ...LONG, now: () => now },
      });
      let reachable = false;
      h.scripts.coder = (ctx) => (reachable ? writeFeature(ctx) : unreachable());
      // The dashboard still shows what it waits for, since when and until when.
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))).toEqual({
        kind: 'unreachable',
        agentId: 'coder',
        retryAt,
        since,
        error: BLOCKED,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.fake.calls).toEqual([]);
      expect(h.master.store.getRun(run.id).status).toBe('queued');

      // Not before its time.
      now = Date.parse(retryAt) - 1000;
      h.master.engine.kick();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.fake.calls).toEqual([]);

      // Still unreachable after the restart: the same series, waiting since its first attempt.
      now = Date.parse(retryAt) + 1000;
      h.master.engine.kick();
      await waitFor(
        () => eventData(run.id, 'task.unreachable').length === 2,
        'the second API outage',
      );
      const second = eventData(run.id, 'task.unreachable')[1];
      expect(second?.since).toBe(since);
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))?.since).toBe(since);

      reachable = true;
      now = Date.parse(second?.retryAt as string) + 1000;
      h.master.engine.kick();
      const completed = await h.waitStatus(run.id, 'completed');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder']);
      expect(h.master.engine.rateLimited(completed)).toBeNull();
      expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    });

    it('no longer waits once the Run was paused and resumed', async () => {
      const { first, run } = await waitingRun();
      // With the work switch off the resumed Run stays in the queue until the restart.
      first.master.engine.setWorking(false);
      expect((await first.master.engine.pause(run.id)).status).toBe('paused');
      expect(first.master.engine.resume(run.id).status).toBe('queued');
      await first.close();

      h = await harness({
        workflow: WORKFLOW,
        home: first.home,
        repoDir: first.repoDir,
        master: LONG,
      });
      h.scripts.coder = writeFeature;
      expect(h.master.engine.rateLimited(h.master.store.getRun(run.id))).toBeNull();
      h.master.engine.setWorking(true);
      await h.waitStatus(run.id, 'completed');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['coder']);
    });
  });
});

describe('engine: requirement assessment', () => {
  const start = () => harness({ agents: ASSESS_AGENTS_YAML, workflow: ASSESS_WORKFLOW_YAML });
  const prompts = (t: Harness, model: string) =>
    t.fake.calls.filter((c) => c.model === model).map((c) => c.prompt);

  it('goes ahead on go: coding starts and its prompt carries the assessment', async () => {
    h = await start();
    h.scripts.assessor = () => assessment('go', { summary: '需求清楚，和已有功能不冲突' });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    const store = h.master.store;

    // Read-only, in the Run's worktree, before anything else.
    const call = h.fake.calls[0];
    expect(call?.model).toBe('assessor');
    expect(call?.readOnly).toBe(true);
    expect(call?.permission).toBe('safe');
    expect(call?.prompt).toContain('添加 feature.txt');
    expect(call?.prompt).toContain('README 里写的目标是判断一切的依据');
    expect(call?.prompt).toContain('还没有和人讨论过，不能给出 drop');
    expect(call?.prompt).not.toContain('## 讨论记录');

    expect(store.listStageRuns(run.id).map((sr) => `${sr.stageId}:${sr.status}`)).toEqual([
      'assess:passed',
      'implement:passed',
      'review:passed',
      'merge:passed',
    ]);
    expect(completed.discussion).toMatchObject([
      { role: 'assessor', verdict: 'go', summary: '需求清楚，和已有功能不冲突', revisedGoal: null },
    ]);
    expect(store.listChecks(run.id)[0]).toMatchObject({ kind: 'assess', passed: true });
    expect(store.latestArtifact(run.id, 'assessment')).toBeTruthy();

    // Coding and review read the assessment through `inputs: [assessment]`.
    for (const model of ['coder', 'reviewer']) {
      const [prompt] = prompts(h, model);
      expect(prompt).toContain('### assessment');
      expect(prompt).toContain('需求评估结论：按原需求开工');
      expect(prompt).toContain('需求清楚，和已有功能不冲突');
    }
  });

  it('records the touches of a go cleaned up, dropping paths outside the repo', async () => {
    h = await start();
    h.scripts.assessor = () =>
      assessment('go', {
        summary: '改引擎和文档',
        touches: [
          './src/engine/',
          'docs\\running.md',
          '../other-repo',
          '/etc/hosts',
          '',
          'src/engine',
        ],
      });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.discussion).toMatchObject([
      { role: 'assessor', verdict: 'go', touches: ['src/engine', 'docs/running.md'] },
    ]);
    // The check shows them with the rest of the assessment.
    expect(h.master.store.listChecks(run.id)[0]?.detail).toBe(
      '改引擎和文档\n\n预计会改：src/engine、docs/running.md',
    );
  });

  it('records no touches when none names a path in the repo', async () => {
    h = await start();
    h.scripts.assessor = () => assessment('go', { touches: ['..', '/', 'C:\\x'] });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.discussion).toHaveLength(1);
    expect(completed.discussion[0]).not.toHaveProperty('touches');
  });

  it('blocks on ask, and a reply sends it back to assess; go with a revised goal', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = (ctx) => {
      n++;
      if (n === 1) {
        return assessment('ask', {
          summary: '没说 feature.txt 写什么',
          questions: ['feature.txt 的内容是什么？'],
          suggestions: ['写 ok'],
        });
      }
      // The second round reads the whole discussion.
      expect(ctx.input.prompt).toContain('## 讨论记录');
      expect(ctx.input.prompt).toContain('feature.txt 的内容是什么？');
      expect(ctx.input.prompt).toContain('### 人的回复（看板上）\n\n写 ok，再加一行 B');
      return assessment('go', {
        summary: '按回复修改了需求',
        revisedGoal: '添加 feature.txt，第一行 ok，第二行 B',
      });
    };
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('discussion');
    expect(blocked.blocked?.message).toContain('需求评估有疑问，等你回复');
    expect(blocked.blocked?.message).toContain('1. feature.txt 的内容是什么？');
    // Nothing else ran, and a human is told.
    expect(h.fake.calls).toHaveLength(1);
    const event = h.master.store.listEvents(run.id).findLast((e) => e.type === 'run.blocked');
    expect(event && noticeFor(event, blocked.goal)?.title).toBe('需求待讨论，等你回复');

    // A reply is required to go on.
    await expect(h.master.engine.retry(run.id, {})).rejects.toThrow('请填写回复');
    await h.master.engine.retry(run.id, { note: '写 ok，再加一行 B' });
    const completed = await h.waitStatus(run.id, 'completed');

    expect(discussionKinds(completed)).toEqual(['assessor:ask', 'human:dashboard', 'assessor:go']);
    expect(completed.discussion[2]).toMatchObject({
      revisedGoal: '添加 feature.txt，第一行 ok，第二行 B',
    });
    // One stage round: the reply runs the same assessment task again.
    expect(h.master.store.countStageRounds(run.id, 'assess')).toBe(1);
    expect(
      h.master.store.listRunAttempts(run.id).filter((a) => a.agentId === 'assessor'),
    ).toHaveLength(2);

    // The coder works from the revised requirement and sees the discussion.
    const [coder] = prompts(h, 'coder');
    expect(coder).toContain('需求评估结论：按讨论后修改的需求开工');
    expect(coder).toContain('修改后的需求（以它为准，替代「目标」中的原需求）');
    expect(coder).toContain('添加 feature.txt，第一行 ok，第二行 B');
    expect(coder).toContain('写 ok，再加一行 B');
  });

  it('ends the Run as dropped, not failed, once a human agreed not to do it', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = (ctx) => {
      if (++n === 1) {
        return assessment('ask', { questions: ['和已有的 X 重复，还要做吗？'] });
      }
      expect(ctx.input.prompt).toContain('同意，不做了');
      return assessment('drop', { summary: '和 X 重复，人已同意不做' });
    };
    const run = h.run();
    await h.waitStatus(run.id, 'blocked');
    const worktree = h.master.store.getRun(run.id).worktreePath as string;
    await h.master.engine.retry(run.id, { note: '同意，不做了' });
    const dropped = await h.waitStatus(run.id, 'dropped');

    expect(dropped.error).toBeNull();
    expect(dropped.finishedAt).toBeTruthy();
    expect(dropped.discussion.at(-1)).toMatchObject({
      verdict: 'drop',
      summary: '和 X 重复，人已同意不做',
    });
    // No code was written; nothing is kept.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['assessor', 'assessor']);
    expect(h.master.store.listStageRuns(run.id).map((sr) => `${sr.stageId}:${sr.status}`)).toEqual([
      'assess:passed',
    ]);
    const store = h.master.store;
    await waitFor(
      () => store.listEvents(run.id).some((e) => e.type === 'workspace.removed'),
      'the workspace to be removed',
    );
    expect(existsSync(worktree)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', `ares1/${run.id}`)).toBe('');
    // Not announced as a failure; it is over.
    const events = h.master.store.listEvents(run.id);
    expect(events.map((e) => noticeFor(e, run.goal)?.kind)).not.toContain('failed');
    await expect(h.master.engine.cancel(run.id)).rejects.toThrow('已经结束');
  });

  it('takes a drop in the first round as ask, to be confirmed by a human', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = (ctx) => {
      if (++n === 1) {
        return assessment('drop', {
          summary: '和 README 的「不做的事」冲突',
          // The agent also tried to change the goal on its own: ignored.
          revisedGoal: '别的需求',
        });
      }
      expect(ctx.input.prompt).toContain('### 第 1 轮评估：认为不该做，请人确认');
      return assessment('go', { revisedGoal: '只做不冲突的部分：添加 feature.txt' });
    };
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('discussion');
    expect(blocked.blocked?.message).toContain('需求评估认为不该做，请确认');
    expect(blocked.discussion).toMatchObject([
      { verdict: 'ask', proposedDrop: true, revisedGoal: null },
    ]);
    expect(h.master.store.listChecks(run.id)[0]).toMatchObject({ kind: 'assess', passed: false });

    await h.master.engine.retry(run.id, { note: '还是要做，只做不冲突的部分' });
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.discussion.at(-1)).toMatchObject({
      verdict: 'go',
      revisedGoal: '只做不冲突的部分：添加 feature.txt',
    });
  });

  it('reassesses when the output has the wrong format', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = () =>
      ++n === 1 ? assessment('ask', { questions: [] }) : assessment('go');
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const [, second] = prompts(h, 'assessor');
    expect(second).toContain('## 上一次评估没有完成');
    expect(second).toContain('verdict 为 ask 时要在 questions 里列出疑问或顾虑');
    expect(h.master.store.getRun(run.id).discussion.map((e) => e.role)).toEqual(['assessor']);
  });
});

describe('engine: requirement assessment without a reply', () => {
  const HOUR = 3_600_000;
  /** The assess stage of ASSESS_WORKFLOW_YAML with `reply_timeout_hours: <value>`. */
  const withTimeout = (value: string) =>
    ASSESS_WORKFLOW_YAML.replace(
      '    kind: assess\n    agent: assessor\n',
      `    kind: assess\n    agent: assessor\n    reply_timeout_hours: ${value}\n`,
    );
  /** A Master whose clock is `offset` ms ahead of the real one. */
  const clock = { offset: 0 };
  const start = (workflow = ASSESS_WORKFLOW_YAML) => {
    clock.offset = 0;
    return harness({
      agents: ASSESS_AGENTS_YAML,
      workflow,
      master: { now: () => Date.now() + clock.offset },
    });
  };
  const prompts = (t: Harness) =>
    t.fake.calls.filter((c) => c.model === 'assessor').map((c) => c.prompt);
  const ask = () =>
    assessment('ask', { summary: '没说 feature.txt 写什么', questions: ['feature.txt 写什么？'] });

  it('decides on its own once nobody replied within the default 24 hours, then goes ahead', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = (ctx) => {
      if (++n === 1) return ask();
      // The round after the timeout sees the questions and may only conclude.
      expect(ctx.input.prompt).toContain('feature.txt 写什么？');
      expect(ctx.input.prompt).toContain('### 24 小时内没有人回复');
      expect(ctx.input.prompt).toContain('上面的疑问 24 小时内没有人回复，这一轮由你自己决定');
      expect(ctx.input.prompt).toContain('不能再给 ask');
      expect(ctx.input.prompt).toContain('不要写 revisedGoal');
      return assessment('go', {
        summary: '没人回复，假设 feature.txt 写 ok',
        // Not taken: assumptions go into the summary.
        revisedGoal: '别的需求',
      });
    };
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('discussion');
    expect(blocked.blocked?.message).toContain('24 小时内没有人回复的话，评估会自己决定');
    const engine = h.master.engine;

    // Not yet: it keeps waiting.
    clock.offset = 23 * HOUR;
    expect(engine.checkReplyTimeouts()).toEqual([]);
    expect(h.master.store.getRun(run.id).status).toBe('blocked');

    // Over the deadline but with the work switch off: a human may still reply.
    clock.offset = 24 * HOUR + 1000;
    engine.setWorking(false);
    expect(engine.checkReplyTimeouts()).toEqual([]);
    expect(h.master.store.getRun(run.id).status).toBe('blocked');

    // Switching it on times the discussion out, and the Run goes on by itself.
    engine.setWorking(true);
    const completed = await h.waitStatus(run.id, 'completed');
    expect(discussionKinds(completed)).toEqual(['assessor:ask', 'timeout:24', 'assessor:go']);
    expect(completed.discussion.at(-1)).toMatchObject({
      verdict: 'go',
      summary: '没人回复，假设 feature.txt 写 ok',
      revisedGoal: null,
      decidedAlone: true,
    });
    const events = h.master.store.listEvents(run.id);
    expect(events.filter((e) => e.type === 'discussion.timed_out').map((e) => e.data)).toEqual([
      { hours: 24 },
    ]);
    // The same assessment task ran again, in the same stage round.
    expect(h.master.store.countStageRounds(run.id, 'assess')).toBe(1);
    expect(prompts(h)).toHaveLength(2);

    // The coder works on the assessment's assumptions and sees the discussion.
    const [coder] = h.fake.calls.filter((c) => c.model === 'coder').map((c) => c.prompt);
    expect(coder).toContain('需求评估结论：没人回复，按评估的假设开工');
    expect(coder).toContain('没人回复，假设 feature.txt 写 ok');
    expect(coder).toContain('feature.txt 写什么？');
    expect(coder).not.toContain('别的需求');
  });

  it('ends the Run as dropped when the assessment decides so after the timeout', async () => {
    // A timeout of about a second, run by the engine's own timer.
    h = await start(withTimeout('0.0003'));
    let n = 0;
    h.scripts.assessor = () =>
      ++n === 1
        ? assessment('drop', { summary: '和已有的 X 重复' })
        : assessment('drop', { summary: '没人确认，和 X 重复，不做' });
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    // Before the timeout a drop still waits for a human to confirm.
    expect(blocked.discussion).toMatchObject([{ verdict: 'ask', proposedDrop: true }]);
    const dropped = await h.waitStatus(run.id, 'dropped');

    expect(dropped.error).toBeNull();
    expect(discussionKinds(dropped)).toEqual(['assessor:ask', 'timeout:0.0003', 'assessor:drop']);
    expect(dropped.discussion.at(-1)).toMatchObject({
      verdict: 'drop',
      summary: '没人确认，和 X 重复，不做',
      proposedDrop: false,
      decidedAlone: true,
    });
    expect(h.fake.calls.map((c) => c.model)).toEqual(['assessor', 'assessor']);
    const events = h.master.store.listEvents(run.id);
    expect(events.map((e) => noticeFor(e, run.goal)?.kind)).not.toContain('failed');
  });

  it('does not wait at all with 0, and refuses another ask in the round that decides', async () => {
    h = await start(withTimeout('0'));
    let n = 0;
    h.scripts.assessor = () => (++n <= 2 ? ask() : assessment('go', { summary: '假设写 ok' }));
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');

    // Never blocked: nobody was asked to reply.
    const events = h.master.store.listEvents(run.id);
    expect(events.some((e) => e.type === 'run.blocked')).toBe(false);
    expect(discussionKinds(completed)).toEqual(['assessor:ask', 'timeout:0', 'assessor:go']);
    const [, second, third] = prompts(h);
    expect(second).toContain('这个阶段不等人回复，这一轮由你自己决定');
    // The second round asked again: sent back as a result that does not pass.
    expect(third).toContain('## 上一次评估没有完成');
    expect(third).toContain('这一轮不能再给 ask');
    expect(
      h.master.store
        .listRunAttempts(run.id)
        .filter((a) => a.agentId === 'assessor')
        .map((a) => a.outcome),
    ).toEqual(['passed', 'rework', 'passed']);
  });

  it('a reply before the timeout is followed as before, and nothing times out after it', async () => {
    h = await start();
    let n = 0;
    h.scripts.assessor = (ctx) => {
      if (++n === 1) return ask();
      // The usual round after a reply: the human's answer, and a revised goal is allowed.
      expect(ctx.input.prompt).toContain('### 人的回复（看板上）\n\n写 ok');
      expect(ctx.input.prompt).toContain('在 revisedGoal 里写修改后的完整需求');
      expect(ctx.input.prompt).not.toContain('不能再给 ask');
      return assessment('go', { summary: '按回复', revisedGoal: '添加 feature.txt，内容 ok' });
    };
    const run = h.run();
    await h.waitStatus(run.id, 'blocked');
    clock.offset = 23 * HOUR;
    expect(h.master.engine.checkReplyTimeouts()).toEqual([]);
    await h.master.engine.retry(run.id, { note: '写 ok' });
    const completed = await h.waitStatus(run.id, 'completed');

    clock.offset = 48 * HOUR;
    expect(h.master.engine.checkReplyTimeouts()).toEqual([]);
    expect(discussionKinds(h.master.store.getRun(run.id))).toEqual([
      'assessor:ask',
      'human:dashboard',
      'assessor:go',
    ]);
    expect(completed.discussion.at(-1)).toMatchObject({
      revisedGoal: '添加 feature.txt，内容 ok',
    });
    expect(completed.discussion.at(-1)).not.toHaveProperty('decidedAlone');
    const events = h.master.store.listEvents(run.id);
    expect(events.some((e) => e.type === 'discussion.timed_out')).toBe(false);
  });

  it('waits however long it takes with null', async () => {
    h = await start(withTimeout('null'));
    h.scripts.assessor = ask;
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.message).not.toContain('没有人回复');
    clock.offset = 1000 * HOUR;
    expect(h.master.engine.checkReplyTimeouts()).toEqual([]);
    expect(h.master.store.getRun(run.id).status).toBe('blocked');
  });
});

describe('engine: budget', () => {
  const withBudget = (defaults: string) =>
    TEST_WORKFLOW_YAML.replace('  max_loops: 3\n', `  max_loops: 3\n${defaults}`);
  /** A Run over its budget waits for a human to raise it, instead of ending (the default). */
  const pausing = (workflow: string) =>
    workflow.replace(
      '    on_agent_error: switch_agent\n',
      '    on_agent_error: switch_agent\n    on_budget_exceeded: pause\n',
    );

  /** Every execution costs `cost`; the coder's first result fails the verify command. */
  function costly(target: Harness, cost: number): void {
    let coderRuns = 0;
    target.scripts.coder = (ctx) => {
      coderRuns++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), coderRuns === 1 ? 'wrong\n' : 'ok\n');
      return { ...done(), costUsd: cost };
    };
    target.scripts.reviewer = () => ({ ...review(), costUsd: cost });
  }

  it('ends the Run as failed by default once the budget is spent, without waiting for anyone', async () => {
    h = await harness({ workflow: withBudget('  budget_usd: 1\n') });
    costly(h, 1.2);
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe(
      '已花费 $1.20，超过预算 $1.00，Run 结束（on_budget_exceeded: abort），工作目录和分支已保留。',
    );
    // Soft limit: the execution that crossed the budget was checked; the rework never started.
    expect(h.fake.calls).toHaveLength(1);
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    const events = h.master.store.listEvents(run.id);
    const exceeded = events.filter((e) => e.type === 'run.budget_exceeded');
    expect(exceeded.map((e) => e.data)).toEqual([
      { costUsd: expect.closeTo(1.2), budgetUsd: 1, action: 'abort' },
    ]);
    expect(events.some((e) => e.type === 'run.blocked')).toBe(false);
    // Kept for inspection, like a cancelled Run; nothing to raise the budget of.
    expect(existsSync(failed.worktreePath as string)).toBe(true);
    await expect(h.master.engine.retry(run.id, { budgetUsd: 5 })).rejects.toThrow(/blocked/);
    // Nothing waits for a human: the next Run starts.
    await h.waitStatus(h.run('下一个', { budget_usd: 10 }).id, 'waiting_approval');
  });

  it('blocks before the next execution once the budget is spent with on_budget_exceeded: pause; a higher budget continues', async () => {
    h = await harness({ workflow: pausing(withBudget('  budget_usd: 1\n')) });
    costly(h, 1.2);
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('budget');
    expect(blocked.blocked?.message).toContain('已花费 $1.20，超过预算 $1.00');
    expect(blocked.blocked?.taskId).toBeUndefined();
    // Soft limit: the execution that crossed the budget was checked; the rework never started.
    expect(h.fake.calls).toHaveLength(1);
    expect(blocked.costUsd).toBeCloseTo(1.2);
    const task = h.master.store.listRunTasks(run.id)[0];
    expect(task).toMatchObject({ status: 'pending', retries: 1 });
    expect(task?.pendingFeedback).toContain('grep -q ok feature.txt');
    const types = h.master.store.listEvents(run.id).map((e) => e.type);
    expect(types).toContain('run.budget_exceeded');

    const engine = h.master.engine;
    await expect(engine.retry(run.id)).rejects.toThrow(/新的预算/);
    await expect(engine.retry(run.id, { budgetUsd: 1.2 })).rejects.toThrow(/必须大于已花费/);
    await expect(engine.retry(run.id, { budgetUsd: 5, agentId: 'coder2' })).rejects.toThrow(
      /不能换 Agent/,
    );
    expect(h.master.store.getRun(run.id).status).toBe('blocked');

    const resumed = await engine.retry(run.id, { budgetUsd: 5 });
    expect(resumed.overrides.budget_usd).toBe(5);
    await h.waitStatus(run.id, 'waiting_approval');
    // The task went on where it stopped: the rework resumed the session with the feedback.
    const coderCalls = h.fake.calls.filter((c) => c.model === 'coder');
    expect(coderCalls).toHaveLength(2);
    expect(coderCalls[1]?.resumeSessionId).toBeTruthy();
    expect(coderCalls[1]?.prompt).toContain('grep -q ok feature.txt');
    const changed = h.master.store.listEvents(run.id).find((e) => e.type === 'run.budget_changed');
    expect(changed?.data).toMatchObject({ from: 1, to: 5 });

    engine.approve(run.id);
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.costUsd).toBeCloseTo(3.6);
  });

  it('keeps going while under budget and checks before every execution', async () => {
    h = await harness({ workflow: pausing(withBudget('  budget_usd: 1\n')) });
    costly(h, 0.8);
    const run = h.run();
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('budget');
    // $0.80 < $1: the rework ran; $1.60 ≥ $1: the review did not.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['coder', 'coder']);
    expect(blocked.blocked?.message).toContain('已花费 $1.60，超过预算 $1.00');
    const current = h.master.store.getStageRun(blocked.currentStageRunId as string);
    expect(current.stageId).toBe('review');
  });

  it('fails the Run when on_budget_exceeded is set to abort', async () => {
    h = await harness({
      workflow: withBudget('  budget_usd: 1\n').replace(
        '    on_agent_error: switch_agent\n',
        '    on_agent_error: switch_agent\n    on_budget_exceeded: abort\n',
      ),
    });
    costly(h, 1.2);
    const run = h.run();
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toContain('超过预算 $1.00');
    expect(failed.error).toContain('on_budget_exceeded: abort');
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.blocked).toBeNull();
    expect(h.fake.calls).toHaveLength(1);
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    // Kept for inspection, like a cancelled Run.
    expect(existsSync(failed.worktreePath as string)).toBe(true);
    await expect(h.master.engine.retry(run.id, { budgetUsd: 5 })).rejects.toThrow(/blocked/);
  });

  it('a budget given when creating the Run overrides the template default', async () => {
    h = await harness({ workflow: withBudget('  budget_usd: 1\n') });
    costly(h, 1.2);
    const run = h.run('目标', { budget_usd: 10 });
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(waiting.costUsd).toBeCloseTo(3.6);

    // A lower one applies as well.
    costly(h, 0.3);
    const tight = h.run('目标', { budget_usd: 0.25 });
    const failed = await h.waitStatus(tight.id, 'failed');
    expect(failed.error).toContain('预算 $0.25');
  });

  it('a stage set to pause in the Run overrides waits there even though the default ends it', async () => {
    h = await harness({ workflow: withBudget('  budget_usd: 1\n') });
    costly(h, 1.2);
    const run = h.run('目标', {
      stages: { implement: { escalate: { on_budget_exceeded: 'pause' } } },
    });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('budget');
    expect(h.master.store.getStageRun(blocked.currentStageRunId as string).stageId).toBe(
      'implement',
    );
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says why a Run over budget ended without Chinese', async () => {
      h = await harness({ config: 'language: en\n', workflow: withBudget('  budget_usd: 1\n') });
      costly(h, 1.2);
      const failed = await h.waitStatus(h.run('Add feature.txt').id, 'failed');
      expect(failed.error).toBe(
        'Spent $1.20, over the budget of $1.00, so the Run ended (on_budget_exceeded: abort); the working directory and branch are kept.',
      );
      expect(failed.error).not.toMatch(/[一-鿿]/);
    });
  });

  it('does not check anything without a budget', async () => {
    h = await harness();
    costly(h, 100);
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(waiting.costUsd).toBe(300);
    await expect(h.master.engine.retry(run.id, { budgetUsd: 5 })).rejects.toThrow(/blocked/);
  });
});

describe('engine: merge conflicts', () => {
  /** Another Run's work lands on main: commit `content` to `file` there; returns the commit. */
  const commitOnMain = (repoDir: string, file: string, content: string): string => {
    writeFile(join(repoDir, file), content);
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', `main changes ${file}`);
    return git(repoDir, 'rev-parse', 'main');
  };
  const merging = (worktree: string) => {
    try {
      git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
      return true;
    } catch {
      return false;
    }
  };
  const coderCalls = () => (h as Harness).fake.calls.filter((c) => c.model === 'coder');
  const eventsOf = (runId: string, type: string) =>
    (h as Harness).master.store.listEvents(runId).filter((e) => e.type === type);
  /** Merges without approval, so a Run goes from coding to merging on its own. */
  const noGate = { stages: { merge: { gate: false } } };
  /**
   * Once the Run waits for its merge approval, main moves on without touching the Run's files and
   * the worktree's index is locked, as by a git that got stuck: syncing main then fails with no
   * conflicted file.
   */
  const lockBeforeMerge = async (runId: string) => {
    const waiting = await (h as Harness).waitStatus(runId, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runHead = git(worktree, 'rev-parse', 'HEAD');
    const mainHead = commitOnMain((h as Harness).repoDir, 'other.txt', 'other\n');
    writeFile(join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');
    return { worktree, runHead, mainHead };
  };
  /** The merge stage goes back to the review stage, which cannot change files. */
  const toReview = () =>
    TEST_WORKFLOW_YAML.replace(
      '    gate: true\n    on_reject: implement\n',
      '    gate: true\n    on_reject: implement\n    on_fail: review\n',
    );
  /**
   * Once the Run waits for its merge approval, main adds feature.txt with other content: merging
   * main into the Run's branch then conflicts.
   */
  const conflictBeforeMerge = async (runId: string) => {
    const waiting = await (h as Harness).waitStatus(runId, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runHead = git(worktree, 'rev-parse', 'HEAD');
    const mainHead = commitOnMain((h as Harness).repoDir, 'feature.txt', 'from main\n');
    return { worktree, branch: waiting.branch as string, runHead, mainHead };
  };
  /**
   * A Run an older Master blocked on a merge conflict no agent stage could resolve, as it did
   * before such a Run ended: approved for merging, then blocked before it went on.
   */
  const blockedOnConflict = async () => {
    const { engine, store } = (h as Harness).master;
    const run = (h as Harness).run();
    const ready = await conflictBeforeMerge(run.id);
    store.setWorking(false);
    engine.approve(run.id);
    store.updateRun(run.id, {
      status: 'blocked',
      queuePos: null,
      blocked: {
        kind: 'merge_conflict',
        message: '合并 main 的最新代码失败，Master 已放弃这次合并，工作目录保持原样。',
        stageRunId: store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge')?.id,
      },
    });
    store.setWorking(true);
    return { run, ...ready };
  };

  it('goes back to coding, where the agent resolves the conflict, then merges both sides', async () => {
    h = await harness();
    const store = h.master.store;
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    const runHead = git(worktree, 'rev-parse', 'HEAD');
    // Another Run merged into main while this one waited for its approval.
    const mainHead = commitOnMain(h.repoDir, 'feature.txt', 'from main\n');
    const seen: string[] = [];
    h.scripts.coder = (ctx) => {
      const file = join(ctx.input.workdir, 'feature.txt');
      seen.push(readFileSync(file, 'utf8'));
      writeFile(file, 'ok\nfrom main\n');
      return done('解决了冲突');
    };

    h.master.engine.approve(run.id);
    const mergeRounds = () => store.listStageRuns(run.id).filter((s) => s.stageId === 'merge');
    await waitFor(
      () => mergeRounds().length === 2 && store.getRun(run.id).status === 'waiting_approval',
      'the second merge approval',
    );
    expect(store.listStageRuns(run.id).map((s) => [s.stageId, s.status, s.failReason])).toEqual([
      ['implement', 'passed', null],
      ['review', 'passed', null],
      ['merge', 'failed', 'conflict'],
      ['implement', 'passed', null],
      ['review', 'passed', null],
      ['merge', 'waiting_approval', null],
    ]);
    const failedMerge = mergeRounds()[0];
    expect(failedMerge?.failFeedback).toContain('这些文件有冲突：\n- feature.txt');
    expect(failedMerge?.failFeedback).toContain('同时保留本需求的改动');
    const rerun = store.listStageRuns(run.id)[3];
    expect(rerun?.feedback).toContain('- feature.txt');

    // The coding agent got the conflicts in the file, and was told about the merge.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^<<<<<<< /m);
    expect(seen[0]).toMatch(/^>>>>>>> /m);
    const call = coderCalls()[1];
    expect(call?.resumeSessionId).toBeUndefined();
    expect(call?.prompt).toContain('## 未完成的合并');
    expect(call?.prompt).toContain('- `feature.txt`');
    expect(call?.prompt).toContain('不要执行 git commit、git merge --abort、git reset');
    const checks = store.listChecks(run.id).filter((c) => c.stageRunId === rerun?.id);
    expect(checks.map((c) => [c.kind, c.name, c.passed, c.detail])).toContainEqual([
      'merge',
      '合并 main',
      true,
      '冲突已解决：feature.txt',
    ]);

    // The coding round's commit is the merge commit; the review compares against main's commit.
    expect(git(worktree, 'rev-parse', 'HEAD^1', 'HEAD^2').split('\n')).toEqual([runHead, mainHead]);
    expect(merging(worktree)).toBe(false);
    const reviewCall = h.fake.calls.filter((c) => c.model === 'reviewer')[1];
    expect(reviewCall?.prompt).toContain(`git diff ${mainHead}...HEAD`);
    expect(eventsOf(run.id, 'merge.synced').map((e) => e.data.targetHead)).toEqual([mainHead]);
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);

    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok\nfrom main');
    expect(git(h.repoDir, 'rev-parse', 'main^2')).toBe(mainHead);
  });

  it('reworks while conflict markers are left in the files', async () => {
    h = await harness();
    const repoDir = h.repoDir;
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      const file = join(ctx.input.workdir, 'feature.txt');
      if (calls === 1) {
        writeFile(file, 'ok\n');
        commitOnMain(repoDir, 'feature.txt', 'from main\n');
      }
      // The second call leaves the conflict as it is: its markers still pass the check command.
      if (calls === 3) writeFile(file, 'ok\nfrom main\n');
      return done();
    };
    const run = h.run('目标', noGate);
    await h.waitStatus(run.id, 'completed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok\nfrom main');

    const [, left, fixed] = coderCalls();
    // The rework goes on in the same session with the merge still in progress.
    expect(fixed?.resumeSessionId).toBeTruthy();
    expect(fixed?.prompt).toContain('这些文件里还有冲突标记');
    expect(fixed?.prompt).toContain('feature.txt');
    const store = h.master.store;
    const attempts = store.listRunAttempts(run.id).filter((a) => a.agentId === 'coder');
    expect(attempts.map((a) => a.outcome)).toEqual(['passed', 'rework', 'passed']);
    const leftCheck = store
      .listChecks(run.id)
      .find((c) => c.attemptId === attempts[1]?.id && c.kind === 'merge');
    expect(leftCheck?.passed).toBe(false);
    expect(left?.prompt).toContain('## 未完成的合并');
    // Only one merge was started: the rework did not start it again.
    expect(eventsOf(run.id, 'merge.started')).toHaveLength(1);
  });

  it('ends the Run once the conflicts keep coming back past max_loops', async () => {
    h = await harness();
    const repoDir = h.repoDir;
    let n = 0;
    // Each round resolves the conflict, and each time another Run changes the same line on main.
    h.scripts.coder = (ctx) => {
      n++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), `ok ${n}\n`);
      commitOnMain(repoDir, 'feature.txt', `from main ${n}\n`);
      return done();
    };
    const run = h.run('目标', { ...noGate, max_loops: 1 });
    const failed = await h.waitStatus(run.id, 'failed');
    const store = h.master.store;
    expect(store.countStageRounds(run.id, 'implement')).toBe(2);
    const merges = store.listStageRuns(run.id).filter((s) => s.stageId === 'merge');
    expect(merges.map((s) => s.failReason)).toEqual(['conflict', 'conflict']);
    expect(failed.error).toContain(
      '阶段「编码」已执行 2 轮，超过回退上限 1，Run 结束（on_exhausted: fail），工作目录和分支已保留。最后一次「合并」没有通过：\n',
    );
    expect(failed.error).toContain('- feature.txt');
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);
    // No merge is left half done in the kept worktree.
    const worktree = failed.worktreePath as string;
    expect(merging(worktree)).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  it('with on_exhausted: human, waits at max_loops and a retry resolves the conflict again', async () => {
    h = await harness({ workflow: WAIT_WHEN_EXHAUSTED });
    const repoDir = h.repoDir;
    let n = 0;
    h.scripts.coder = (ctx) => {
      n++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), `ok ${n}\n`);
      commitOnMain(repoDir, 'feature.txt', `from main ${n}\n`);
      return done();
    };
    const run = h.run('目标', { ...noGate, max_loops: 1 });
    const blocked = await h.waitStatus(run.id, 'blocked');
    expect(blocked.blocked?.kind).toBe('max_loops');
    expect(blocked.blocked?.message).toContain('- feature.txt');

    // main stops moving; the extra round merges it and resolves the conflict.
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(h.master.store.countStageRounds(run.id, 'implement')).toBe(3);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(h.repoDir, 'log', '-1', '--format=%P', 'main').split(' ')).toHaveLength(2);
  });

  it('a pause gives the merge up; the resumed round merges the latest main again', async () => {
    h = await harness();
    const repoDir = h.repoDir;
    let calls = 0;
    h.scripts.coder = async (ctx) => {
      calls++;
      const file = join(ctx.input.workdir, 'feature.txt');
      if (calls === 1) {
        writeFile(file, 'ok\n');
        commitOnMain(repoDir, 'feature.txt', 'from main\n');
        return done();
      }
      if (calls === 2) {
        writeFile(file, 'half resolved\n');
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        return done();
      }
      expect(readFileSync(file, 'utf8')).toMatch(/^<<<<<<< /m);
      writeFile(file, 'ok\nfrom main\n');
      return done();
    };
    const run = h.run('目标', noGate);
    await waitFor(() => calls === 2, 'the coding agent to resolve the conflict');
    const worktree = h.master.store.getRun(run.id).worktreePath as string;
    expect(merging(worktree)).toBe(true);
    const task = h.master.store.listRunTasks(run.id).findLast((t) => t.title === '编码') as Task;

    await h.master.engine.pause(run.id);
    // Back to before the merge: no MERGE_HEAD, nothing uncommitted.
    expect(merging(worktree)).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(task.baseCommit);

    // main moves on meanwhile; resuming merges what it is now.
    const latest = commitOnMain(repoDir, 'other.txt', 'other\n');
    h.master.engine.resume(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok\nfrom main');
    expect(git(h.repoDir, 'show', 'main:other.txt')).toBe('other');
    const started = eventsOf(run.id, 'merge.started');
    expect(started).toHaveLength(2);
    expect(started[1]?.data.targetHead).toBe(latest);
    // The redo starts a fresh session: the worktree no longer has the stopped one's work.
    expect(coderCalls()[2]?.resumeSessionId).toBeUndefined();
  });

  it('a restart gives the merge up and the new Master merges and resolves it again', async () => {
    const first = await harness();
    const repoDir = first.repoDir;
    let calls = 0;
    first.scripts.coder = async (ctx) => {
      calls++;
      if (calls === 1) {
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        commitOnMain(repoDir, 'feature.txt', 'from main\n');
        return done();
      }
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const run = first.run('目标', noGate);
    await waitFor(() => calls === 2, 'the coding agent to resolve the conflict');
    const worktree = first.master.store.getRun(run.id).worktreePath as string;
    expect(merging(worktree)).toBe(true);
    await first.close();
    expect(merging(worktree)).toBe(false);
    expect(git(worktree, 'status', '--porcelain')).toBe('');

    const resolve: Script = (ctx) => {
      const file = join(ctx.input.workdir, 'feature.txt');
      if (!/^<<<<<<< /m.test(readFileSync(file, 'utf8'))) throw new Error('no conflict to resolve');
      writeFile(file, 'ok\nfrom main\n');
      return done();
    };
    h = await harness({
      home: first.home,
      repoDir,
      scripts: { coder: resolve, reviewer: () => review() },
    });
    await h.waitStatus(run.id, 'completed');
    expect(git(repoDir, 'show', 'main:feature.txt')).toBe('ok\nfrom main');
  });

  it('ends the Run as failed when git fails to merge main without a conflict', async () => {
    h = await harness();
    const store = h.master.store;
    const run = h.run();
    const { worktree, runHead, mainHead } = await lockBeforeMerge(run.id);

    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toMatch(/^合并 main 的最新代码失败：git .*merge .*失败：.*index\.lock/s);
    expect(failed.error).toMatch(/\nRun 结束，工作目录和分支已保留。$/);
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);
    const check = store.listChecks(run.id).find((c) => c.kind === 'merge');
    expect(check).toMatchObject({ name: '同步 main', passed: false });
    expect(check?.detail).toContain('index.lock');
    // Nothing went back to another stage, and nothing was merged.
    expect(store.listStageRuns(run.id).some((sr) => sr.failReason === 'conflict')).toBe(false);
    expect(git(h.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(runHead);
    expect(existsSync(worktree)).toBe(true);
    // Nothing waits for a human: the next Run starts.
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  it('ends the Run as failed on a conflict no agent stage can resolve, waiting for nobody', async () => {
    h = await harness({ workflow: toReview() });
    const store = h.master.store;
    const run = h.run();
    const { worktree, branch, runHead, mainHead } = await conflictBeforeMerge(run.id);

    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe(
      `合并 main 的最新代码（${mainHead.slice(0, 8)}）时，这些文件有冲突：\n- feature.txt\n合并阶段回退到的不是 Agent 阶段，没有 Agent 能解决这些冲突。\nRun 结束，工作目录和分支已保留；重做时会基于 main 的最新代码。`,
    );
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);
    const check = store.listChecks(run.id).find((c) => c.kind === 'merge');
    expect(check).toMatchObject({ name: '同步 main', passed: false });
    expect(check?.detail).toContain('- feature.txt');
    // Nothing went back to another stage, and the merge was given up: main did not move, and the
    // worktree is clean on the Run's commit, kept with its branch.
    expect(store.listStageRuns(run.id).some((sr) => sr.failReason === 'conflict')).toBe(false);
    expect(git(h.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('from main');
    expect(existsSync(worktree)).toBe(true);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(runHead);
    expect(merging(worktree)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', branch)).not.toBe('');
    // Nothing to retry, and nothing waits for a human: the next Run starts.
    await expect(h.master.engine.retry(run.id)).rejects.toThrow(/blocked/);
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  it('still retries a Run an older Master blocked on a merge conflict, once merged by hand', async () => {
    h = await harness({ workflow: toReview() });
    const store = h.master.store;
    const { run, worktree } = await blockedOnConflict();
    expect(() => git(worktree, 'merge', '-q', 'main')).toThrow();
    writeFile(join(worktree, 'feature.txt'), 'ok\nfrom main\n');
    git(worktree, 'add', 'feature.txt');
    git(worktree, 'commit', '-q', '--no-edit');

    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.retry').map((e) => e.data.kind)).toEqual(['merge_conflict']);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok\nfrom main');
    // The merge checked the human's commit before taking it.
    const mergeStage = store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge');
    const checks = store.listChecks(run.id).filter((c) => c.stageRunId === mergeStage?.id);
    expect(checks.map((c) => [c.kind, c.passed])).toEqual([
      ['command', true],
      ['merge', true],
    ]);
  });

  it('ends a Run an older Master blocked on a merge conflict once a retry conflicts again', async () => {
    h = await harness({ workflow: toReview() });
    const { run, worktree, runHead, mainHead } = await blockedOnConflict();
    await h.master.engine.retry(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.error).toContain('这些文件有冲突：\n- feature.txt\n');
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);
    expect(git(h.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(runHead);
  });

  it('still cancels a Run an older Master blocked on a merge conflict', async () => {
    h = await harness({ workflow: toReview() });
    const { run, worktree, mainHead } = await blockedOnConflict();
    const cancelled = await h.master.engine.cancel(run.id);
    expect(cancelled.status).toBe('cancelled');
    expect(existsSync(worktree)).toBe(true);
    expect(git(h.repoDir, 'rev-parse', 'main')).toBe(mainHead);
    await h.waitStatus(h.run('下一个').id, 'waiting_approval');
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says what conflicted when no agent stage can resolve it without Chinese', async () => {
      h = await harness({ config: 'language: en\n', workflow: toReview() });
      const run = h.run('Add feature.txt');
      const { mainHead } = await conflictBeforeMerge(run.id);
      h.master.engine.approve(run.id);
      const failed = await h.waitStatus(run.id, 'failed');
      expect(failed.error).toBe(
        `Merging the latest main (${mainHead.slice(0, 8)}) ran into conflicts in these files:\n- feature.txt\nThe merge stage does not go back to an agent stage, so no agent can resolve them.\nThe Run ended; the working directory and branch are kept, and a redo starts from the latest main.`,
      );
      expect(failed.error).not.toMatch(/[一-鿿]/);
      const check = h.master.store.listChecks(run.id).find((c) => c.kind === 'merge');
      expect(check?.name).toBe('Sync main');
      expect(check?.detail).not.toMatch(/[一-鿿]/);
    });

    it('says why syncing main failed without Chinese of its own', async () => {
      h = await harness({ config: 'language: en\n' });
      const run = h.run('Add feature.txt');
      await lockBeforeMerge(run.id);
      h.master.engine.approve(run.id);
      const failed = await h.waitStatus(run.id, 'failed');
      const error = failed.error as string;
      const match =
        /^Merging the latest main failed: git .*? failed: ([\s\S]*)\nThe Run ended; the working directory and branch are kept\.$/.exec(
          error,
        );
      expect(match).not.toBeNull();
      // git's own message comes in the system's language; what the Master says around it is English.
      const gitSays = match?.[1] as string;
      expect(gitSays).toContain('index.lock');
      expect(error.replace(gitSays, '')).not.toMatch(/[一-鿿]/);
      const check = h.master.store.listChecks(run.id).find((c) => c.kind === 'merge');
      expect(check?.name).toBe('Sync main');
      expect(check?.detail?.replace(gitSays, '')).not.toMatch(/[一-鿿]/);
    });

    it('tells the agent about the merge and says what conflicted without Chinese', async () => {
      const englishWorkflow = TEST_WORKFLOW_YAML.replace('name: 测试流程', 'name: Test flow')
        .replace('name: 编码', 'name: Coding')
        .replace('name: 评审', 'name: Review')
        .replace('name: 合并', 'name: Merge');
      h = await harness({ config: 'language: en\n', workflow: englishWorkflow });
      const repoDir = h.repoDir;
      let calls = 0;
      h.scripts.coder = (ctx) => {
        calls++;
        const file = join(ctx.input.workdir, 'feature.txt');
        if (calls === 1) {
          writeFile(file, 'ok\n');
          commitOnMain(repoDir, 'feature.txt', 'from main\n');
        }
        if (calls === 3) writeFile(file, 'ok\nfrom main\n');
        return done('resolved');
      };
      const run = h.run('Add feature.txt', noGate);
      await h.waitStatus(run.id, 'completed');
      const store = h.master.store;
      const rounds = store.listStageRuns(run.id);
      const texts = [
        rounds.find((s) => s.failReason === 'conflict')?.failFeedback,
        rounds[3]?.feedback,
        coderCalls()[1]?.prompt,
        coderCalls()[2]?.prompt,
        ...store
          .listChecks(run.id)
          .filter((c) => c.kind === 'merge')
          .map((c) => `${c.name}: ${c.detail}`),
      ];
      expect(texts[0]).toContain('ran into conflicts in these files:\n- feature.txt');
      expect(texts[2]).toContain('## A merge in progress');
      expect(texts[3]).toContain('These files still have conflict markers');
      for (const text of texts) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/[一-鿿]/);
      }
    });
  });
});

describe('engine: a Run that merges a commit from GitHub', () => {
  /** MERGE_HEAD of the worktree; null when no merge is in progress. */
  const mergeHead = (worktree: string): string | null => {
    try {
      return git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    } catch {
      return null;
    }
  };
  const commit = (repoDir: string, file: string, content: string, message: string): string => {
    writeFile(join(repoDir, file), content);
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', message);
    return git(repoDir, 'rev-parse', 'HEAD');
  };
  /**
   * A repo whose main and GitHub's main diverged from one commit: `remote`, as fetched from
   * GitHub (kept on a branch of its own), and `local` on main. With `conflict` both change the one
   * line of shared.txt; otherwise each adds a file of its own.
   */
  const diverged = (conflict = true) => {
    const repoDir = initRepo();
    commit(repoDir, 'shared.txt', 'base\n', 'base');
    git(repoDir, 'checkout', '-q', '-b', 'github');
    const remote = conflict
      ? commit(repoDir, 'shared.txt', 'from github\n', 'on GitHub')
      : commit(repoDir, 'remote.txt', 'from github\n', 'on GitHub');
    git(repoDir, 'checkout', '-q', 'main');
    const local = conflict
      ? commit(repoDir, 'shared.txt', 'local\n', 'local')
      : commit(repoDir, 'local.txt', 'local\n', 'local');
    return { repoDir, remote, local };
  };
  /** Checks that pass once shared.txt keeps both sides; conflict markers do not fail them. */
  const BOTH_SIDES = ['grep -q local shared.txt', 'grep -q github shared.txt'];
  const resolve = (workdir: string) =>
    writeFile(join(workdir, 'shared.txt'), 'local\nfrom github\n');
  const noGate = { stages: { merge: { gate: false } } };
  const mergeRun = (remote: string, goal = '合并 GitHub 上的提交') =>
    (h as Harness).master.engine.createRun({
      repo: 'demo',
      template: 'dev',
      goal,
      overrides: noGate,
      mergeRemote: remote,
    });
  const coderCalls = () => (h as Harness).fake.calls.filter((c) => c.model === 'coder');
  const eventsOf = (runId: string, type: string) =>
    (h as Harness).master.store.listEvents(runId).filter((e) => e.type === type);
  /** The merge checks of agents' attempts, without the merge stage's own. */
  const agentMergeChecks = (runId: string) =>
    (h as Harness).master.store
      .listChecks(runId)
      .filter((c) => c.kind === 'merge' && c.attemptId !== null);
  const parents = (repoDir: string, sha: string) =>
    git(repoDir, 'rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
  const contains = (repoDir: string, ancestor: string, ref: string) => {
    try {
      git(repoDir, 'merge-base', '--is-ancestor', ancestor, ref);
      return true;
    } catch {
      return false;
    }
  };

  it('starts merging it in the first coding task, whose commit is the merge, and merges it into main', async () => {
    const { repoDir, remote, local } = diverged();
    const seen: { head: string | null; content: string }[] = [];
    h = await harness({
      repoDir,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          const content = readFileSync(join(ctx.input.workdir, 'shared.txt'), 'utf8');
          seen.push({ head: mergeHead(ctx.input.workdir), content });
          resolve(ctx.input.workdir);
          return done('合并了 GitHub 上的提交');
        },
        reviewer: () => review(),
      },
    });
    const store = h.master.store;
    const run = mergeRun(remote);
    expect(run.mergeRemote).toBe(remote);
    expect(run.issue).toBeNull();
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.created')[0]?.data.mergeRemote).toBe(remote);

    // The coding agent found the merge in progress, with the conflict in the file.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.head).toBe(remote);
    expect(seen[0]?.content).toMatch(/^<<<<<<< /m);
    expect(seen[0]?.content).toMatch(/^>>>>>>> /m);
    const short = remote.slice(0, 7);
    const prompt = coderCalls()[0]?.prompt;
    expect(prompt).toContain('## 未完成的合并');
    expect(prompt).toContain(`这个 Run 要把 GitHub 上 main 的提交 ${short} 合并进本地的 main`);
    expect(prompt).toContain('- `shared.txt`');
    expect(prompt).toContain('不要执行 git commit、git merge --abort、git reset');

    // The task's commit is the merge, and main has GitHub's commit now.
    const task = store.listRunTasks(run.id).find((t) => t.title === '编码') as Task;
    expect(parents(repoDir, task.commitSha as string)).toEqual([local, remote]);
    expect(contains(repoDir, remote, 'main')).toBe(true);
    expect(git(repoDir, 'show', 'main:shared.txt')).toBe('local\nfrom github');
    expect(agentMergeChecks(run.id).map((c) => [c.name, c.passed, c.detail])).toEqual([
      [`合并 GitHub 上 main 的提交 ${short}`, true, '冲突已解决：shared.txt'],
    ]);

    // Started once, on GitHub's commit; no sync recorded on it, so it is part of the Run's changes.
    expect(eventsOf(run.id, 'merge.started').map((e) => e.data)).toEqual([
      {
        taskId: task.id,
        source: 'remote',
        target: 'main',
        targetHead: remote,
        files: ['shared.txt'],
      },
    ]);
    expect(eventsOf(run.id, 'merge.synced').map((e) => e.data.targetHead)).not.toContain(remote);
    expect(h.fake.calls.find((c) => c.model === 'reviewer')?.prompt).toContain(
      `git diff ${local}...HEAD`,
    );
    // Merged by the Run itself: not taken for a merge done elsewhere.
    expect(eventsOf(run.id, 'merge.done')).toHaveLength(1);
    expect(eventsOf(run.id, 'run.merge_remote_obsolete')).toEqual([]);
  });

  it('reworks while conflict markers are left, going on with the same merge', async () => {
    const { repoDir, remote } = diverged();
    const heads: (string | null)[] = [];
    let calls = 0;
    h = await harness({
      repoDir,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          calls++;
          heads.push(mergeHead(ctx.input.workdir));
          // The first call leaves the conflict as it is: its markers still pass the checks.
          if (calls === 2) resolve(ctx.input.workdir);
          return done();
        },
        reviewer: () => review(),
      },
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(git(repoDir, 'show', 'main:shared.txt')).toBe('local\nfrom github');

    expect(heads).toEqual([remote, remote]);
    const [, fixed] = coderCalls();
    expect(fixed?.resumeSessionId).toBeTruthy();
    expect(fixed?.prompt).toContain('这些文件里还有冲突标记');
    expect(fixed?.prompt).toContain(
      `同时保留本地 main 的改动和 GitHub 上 main 的提交 ${remote.slice(0, 7)} 带来的改动`,
    );
    const store = h.master.store;
    const attempts = store.listRunAttempts(run.id).filter((a) => a.agentId === 'coder');
    expect(attempts.map((a) => a.outcome)).toEqual(['rework', 'passed']);
    const leftCheck = store
      .listChecks(run.id)
      .find((c) => c.attemptId === attempts[0]?.id && c.kind === 'merge');
    expect(leftCheck?.passed).toBe(false);
    expect(eventsOf(run.id, 'merge.started')).toHaveLength(1);
    expect(contains(repoDir, remote, 'main')).toBe(true);
  });

  it('merges a commit without conflicts too, for the agent to make the checks pass', async () => {
    const { repoDir, remote, local } = diverged(false);
    const heads: (string | null)[] = [];
    h = await harness({
      repoDir,
      scripts: {
        coder: (ctx) => {
          heads.push(mergeHead(ctx.input.workdir));
          // The check looks for feature.txt, which neither side has.
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done('修好了检查');
        },
        reviewer: () => review(),
      },
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(heads).toEqual([remote]);
    const prompt = coderCalls()[0]?.prompt;
    expect(prompt).toContain('## 未完成的合并');
    expect(prompt).toContain('这次合并没有冲突，但合并后的代码通不过检查');
    expect(prompt).not.toContain('冲突的地方');
    const store = h.master.store;
    expect(eventsOf(run.id, 'merge.started').map((e) => e.data.files)).toEqual([[]]);
    expect(agentMergeChecks(run.id).map((c) => c.detail)).toEqual(['合并没有冲突']);
    const task = store.listRunTasks(run.id).find((t) => t.title === '编码') as Task;
    expect(parents(repoDir, task.commitSha as string)).toEqual([local, remote]);
    expect(git(repoDir, 'show', 'main:remote.txt')).toBe('from github');
    expect(git(repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('does not merge it again in the rounds after it is in', async () => {
    const { repoDir, remote } = diverged();
    const heads: (string | null)[] = [];
    let reviews = 0;
    h = await harness({
      repoDir,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          heads.push(mergeHead(ctx.input.workdir));
          if (heads.length === 1) resolve(ctx.input.workdir);
          else writeFile(join(ctx.input.workdir, 'notes.txt'), 'reviewed\n');
          return done();
        },
        reviewer: () => {
          reviews++;
          return reviews === 1
            ? review([{ severity: 'must', description: '补上 notes.txt' }])
            : review();
        },
      },
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    const store = h.master.store;
    expect(store.listStageRuns(run.id).map((s) => [s.stageId, s.round, s.status])).toEqual([
      ['implement', 1, 'passed'],
      ['review', 1, 'failed'],
      ['implement', 2, 'passed'],
      ['review', 2, 'passed'],
      ['merge', 1, 'passed'],
    ]);
    // The second round's agent found no merge, was told of none, and made an ordinary commit.
    expect(heads).toEqual([remote, null]);
    expect(coderCalls()[1]?.prompt).not.toContain('未完成的合并');
    expect(eventsOf(run.id, 'merge.started')).toHaveLength(1);
    const [first, second] = store.listRunTasks(run.id).filter((t) => t.title === '编码') as [
      Task,
      Task,
    ];
    expect(parents(repoDir, first.commitSha as string)).toHaveLength(2);
    expect(parents(repoDir, second.commitSha as string)).toEqual([first.commitSha]);
    expect(agentMergeChecks(run.id)).toHaveLength(1);
    expect(git(repoDir, 'show', 'main:notes.txt')).toBe('reviewed');
    expect(contains(repoDir, remote, 'main')).toBe(true);
  });

  it('merges it only in the first step of a planned stage, not while planning', async () => {
    const { repoDir, remote } = diverged();
    const workflow = TEST_WORKFLOW_YAML.replace(
      '    agent: coder\n',
      '    agent: coder\n    planning: llm\n',
    );
    const heads: [boolean, string | null][] = [];
    h = await harness({
      repoDir,
      workflow,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          heads.push([ctx.input.readOnly === true, mergeHead(ctx.input.workdir)]);
          if (ctx.input.readOnly) {
            return {
              finalMessage: `\`\`\`json\n${JSON.stringify({
                tasks: [
                  { title: 'a', instructions: '解决冲突' },
                  { title: 'b', instructions: '写 b.txt' },
                ],
              })}\n\`\`\``,
            };
          }
          if (ctx.input.prompt.includes('这次只做这一步：\n\n解决冲突')) resolve(ctx.input.workdir);
          else writeFile(join(ctx.input.workdir, 'b.txt'), 'b\n');
          return done();
        },
        reviewer: () => review(),
      },
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(heads).toEqual([
      [true, null],
      [false, remote],
      [false, null],
    ]);
    const store = h.master.store;
    const [plan, a, b] = store.listRunTasks(run.id) as [Task, Task, Task];
    expect([plan.kind, a.title, b.title]).toEqual(['plan', 'a', 'b']);
    expect(eventsOf(run.id, 'merge.started').map((e) => e.data.taskId)).toEqual([a.id]);
    expect(coderCalls()[0]?.prompt).not.toContain('未完成的合并');
    expect(coderCalls()[1]?.prompt).toContain('## 未完成的合并');
    expect(coderCalls()[2]?.prompt).not.toContain('未完成的合并');
    expect(parents(repoDir, b.commitSha as string)).toEqual([a.commitSha]);
    expect(git(repoDir, 'show', 'main:b.txt')).toBe('b');
    expect(contains(repoDir, remote, 'main')).toBe(true);
  });

  it('a pause gives the merge up; the resumed task merges the commit again', async () => {
    const { repoDir, remote } = diverged();
    let calls = 0;
    h = await harness({
      repoDir,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: async (ctx) => {
          calls++;
          if (calls === 1) {
            writeFile(join(ctx.input.workdir, 'shared.txt'), 'half resolved\n');
            await new Promise((r) => ctx.signal.addEventListener('abort', r));
            return done();
          }
          expect(mergeHead(ctx.input.workdir)).toBe(remote);
          expect(readFileSync(join(ctx.input.workdir, 'shared.txt'), 'utf8')).toMatch(/^<<<<<<< /m);
          resolve(ctx.input.workdir);
          return done();
        },
        reviewer: () => review(),
      },
    });
    const run = mergeRun(remote);
    await waitFor(() => calls === 1, 'the coding agent to start');
    const worktree = h.master.store.getRun(run.id).worktreePath as string;
    expect(mergeHead(worktree)).toBe(remote);
    const task = h.master.store.listRunTasks(run.id).find((t) => t.title === '编码') as Task;

    await h.master.engine.pause(run.id);
    // Back to before the merge: no MERGE_HEAD, nothing uncommitted.
    expect(mergeHead(worktree)).toBeNull();
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(task.baseCommit);

    h.master.engine.resume(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(calls).toBe(2);
    const started = eventsOf(run.id, 'merge.started');
    expect(started.map((e) => e.data.targetHead)).toEqual([remote, remote]);
    expect(contains(repoDir, remote, 'main')).toBe(true);
  });

  it('completes without merging when main got the commit while it waited for the approval to merge', async () => {
    const { repoDir, remote } = diverged();
    h = await harness({
      repoDir,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          resolve(ctx.input.workdir);
          return done('合并了 GitHub 上的提交');
        },
        reviewer: () => review(),
      },
    });
    const store = h.master.store;
    // The merge stage waits for its approval (the template's gate).
    const run = h.master.engine.createRun({
      repo: 'demo',
      template: 'dev',
      goal: '合并 GitHub 上的提交',
      mergeRemote: remote,
    });
    await h.waitStatus(run.id, 'waiting_approval');
    // Its coding task merged the commit on its own branch.
    const worktree = store.getRun(run.id).worktreePath as string;
    expect(contains(worktree, remote, 'HEAD')).toBe(true);

    const runTmp = join(h.master.paths.tmpDir, run.id);
    expect(existsSync(runTmp)).toBe(true);

    // Meanwhile main gets GitHub's commit without the Run (the Master merged it, say).
    git(repoDir, 'merge', '-q', '--no-edit', '-X', 'ours', remote);
    const mainHead = git(repoDir, 'rev-parse', 'main');
    h.master.engine.approve(run.id);
    const completed = await h.waitStatus(run.id, 'completed');
    expect(completed.error).toBeNull();
    expect(eventsOf(run.id, 'run.merge_remote_obsolete').map((e) => e.data)).toEqual([
      { remote, target: 'main', targetHead: mainHead, stageId: 'merge' },
    ]);
    // Nothing merged: main is as it was, the Run's own merge of the commit is not in it.
    expect(git(repoDir, 'rev-parse', 'main')).toBe(mainHead);
    expect(eventsOf(run.id, 'merge.done')).toEqual([]);
    expect(store.listChecks(run.id).filter((c) => c.kind === 'merge' && !c.attemptId)).toEqual([]);
    expect(coderCalls()).toHaveLength(1);
    // The merge stage's round ended with the Run, with no stage.passed of its own.
    const merge = store.listStageRuns(run.id).find((s) => s.stageId === 'merge');
    expect([merge?.status, Boolean(merge?.endedAt)]).toEqual(['passed', true]);
    expect(eventsOf(run.id, 'stage.passed').map((e) => e.data.stageId)).toEqual([
      'implement',
      'review',
    ]);
    await waitFor(() => eventsOf(run.id, 'workspace.removed').length === 1, 'the removal');
    expect(existsSync(worktree)).toBe(false);
    expect(git(repoDir, 'branch', '--list', `ares1/${run.id}`)).toBe('');
    // Its temporary directory went with the worktree.
    expect(existsSync(runTmp)).toBe(false);
  });

  it('completes before its worktree is created when main has the commit already', async () => {
    const { repoDir, remote } = diverged();
    h = await harness({ repoDir });
    git(repoDir, 'merge', '-q', '--no-edit', '-X', 'ours', remote);
    const mainHead = git(repoDir, 'rev-parse', 'main');
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.merge_remote_obsolete').map((e) => e.data)).toEqual([
      { remote, target: 'main', targetHead: mainHead, stageId: null },
    ]);
    expect(eventsOf(run.id, 'workspace.created')).toEqual([]);
    expect(h.fake.calls).toEqual([]);
    expect(h.master.store.getRun(run.id).worktreePath).toBeNull();
  });

  it('completes without an agent when its worktree started from a main that had the commit', async () => {
    const { repoDir, remote } = diverged();
    h = await harness({
      repoDir,
      scripts: { coder: () => done(), reviewer: () => review() },
    });
    // The Master merges GitHub's commit right after the check before the worktree is created,
    // so the worktree starts from a main that has it: its HEAD has the commit and is in main.
    const engine = h.master.engine as unknown as {
      skipMergedRemote(run: unknown, sr: unknown, signal: unknown): Promise<boolean>;
    };
    const skip = engine.skipMergedRemote.bind(engine);
    let mainHead = '';
    vi.spyOn(engine, 'skipMergedRemote').mockImplementation(async (run, sr, signal) => {
      const skipped = await skip(run, sr, signal);
      if (sr === null && !skipped && !mainHead) {
        git(repoDir, 'merge', '-q', '--no-edit', '-X', 'ours', remote);
        mainHead = git(repoDir, 'rev-parse', 'main');
      }
      return skipped;
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'workspace.created').map((e) => e.data.base)).toEqual([mainHead]);
    expect(eventsOf(run.id, 'run.merge_remote_obsolete').map((e) => e.data)).toEqual([
      { remote, target: 'main', targetHead: mainHead, stageId: 'implement' },
    ]);
    expect(h.fake.calls).toEqual([]);
    const store = h.master.store;
    expect(store.listRunAttempts(run.id)).toEqual([]);
    expect(store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    const rounds = store.listStageRuns(run.id);
    expect(rounds.map((s) => [s.stageId, s.round, s.status])).toEqual([['implement', 1, 'passed']]);
    expect(rounds[0]?.endedAt).toBeTruthy();
    expect(eventsOf(run.id, 'stage.passed')).toEqual([]);
    await waitFor(() => eventsOf(run.id, 'workspace.removed').length === 1, 'the removal');
    expect(git(repoDir, 'rev-parse', 'main')).toBe(mainHead);
  });

  it('ends the round it stopped in when main got the commit between two tasks of it', async () => {
    const { repoDir, remote } = diverged();
    const workflow = TEST_WORKFLOW_YAML.replace(
      '    agent: coder\n',
      '    agent: coder\n    planning: llm\n',
    );
    let mainHead = '';
    h = await harness({
      repoDir,
      workflow,
      verifyCommands: BOTH_SIDES,
      scripts: {
        coder: (ctx) => {
          if (ctx.input.readOnly) {
            return {
              finalMessage: `\`\`\`json\n${JSON.stringify({
                tasks: [
                  { title: 'a', instructions: '解决冲突' },
                  { title: 'b', instructions: '写 b.txt' },
                ],
              })}\n\`\`\``,
            };
          }
          resolve(ctx.input.workdir);
          // Meanwhile main gets GitHub's commit without the Run (the Master merged it, say).
          git(repoDir, 'merge', '-q', '--no-edit', '-X', 'ours', remote);
          mainHead = git(repoDir, 'rev-parse', 'main');
          return done();
        },
        reviewer: () => review(),
      },
    });
    const run = mergeRun(remote);
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.merge_remote_obsolete').map((e) => e.data)).toEqual([
      { remote, target: 'main', targetHead: mainHead, stageId: 'implement' },
    ]);
    // The plan and step a ran; step b did not start, nor did the review.
    expect(coderCalls()).toHaveLength(2);
    expect(h.fake.calls.filter((c) => c.model === 'reviewer')).toEqual([]);
    const store = h.master.store;
    expect(store.listRunTasks(run.id).map((t) => [t.title, t.status])).toEqual([
      [expect.any(String), 'passed'],
      ['a', 'passed'],
      ['b', 'cancelled'],
    ]);
    // The round is over: not shown as still executing, and with its end.
    const rounds = store.listStageRuns(run.id);
    expect(rounds.map((s) => [s.stageId, s.round, s.status])).toEqual([['implement', 1, 'passed']]);
    expect(rounds[0]?.endedAt).toBeTruthy();
    expect(eventsOf(run.id, 'stage.passed')).toEqual([]);
    expect(git(repoDir, 'rev-parse', 'main')).toBe(mainHead);
  });

  it('ends the Run with an error saying so when the commit is not in the repo', async () => {
    h = await harness();
    const missing = '0123456789abcdef0123456789abcdef01234567';
    const run = mergeRun(missing);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toContain(`要合并的 GitHub 上 main 的提交 ${missing} 在仓库里找不到`);
    expect(failed.error).not.toContain('Master 内部错误');
    expect(coderCalls()).toHaveLength(0);
    expect(h.master.store.listRunTasks(run.id).map((t) => t.status)).toEqual(['cancelled']);
    expect(eventsOf(run.id, 'merge.started')).toEqual([]);
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));
    const englishWorkflow = () =>
      TEST_WORKFLOW_YAML.replace('name: 测试流程', 'name: Test flow')
        .replace('name: 编码', 'name: Coding')
        .replace('name: 评审', 'name: Review')
        .replace('name: 合并', 'name: Merge');

    it('tells the agent about the merge and checks it without Chinese', async () => {
      const { repoDir, remote } = diverged();
      let calls = 0;
      h = await harness({
        config: 'language: en\n',
        workflow: englishWorkflow(),
        repoDir,
        verifyCommands: BOTH_SIDES,
        scripts: {
          coder: (ctx) => {
            calls++;
            if (calls === 2) resolve(ctx.input.workdir);
            return done('merged');
          },
          reviewer: () => review(),
        },
      });
      const run = mergeRun(remote, 'Merge the commit from GitHub');
      await h.waitStatus(run.id, 'completed');
      const short = remote.slice(0, 7);
      const [first, second] = coderCalls();
      expect(first?.prompt).toContain(
        `This Run merges commit ${short} from main on GitHub into the local main`,
      );
      expect(second?.prompt).toContain('These files still have conflict markers');
      const checks = agentMergeChecks(run.id).map((c) => `${c.name}: ${c.detail}`);
      expect(checks[0]).toContain(`Merge commit ${short} from main on GitHub: These files still`);
      expect(checks[1]).toBe(
        `Merge commit ${short} from main on GitHub: Conflicts resolved: shared.txt`,
      );
      for (const text of [first?.prompt, second?.prompt, ...checks]) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/[一-鿿]/);
      }
    });

    it('says the commit is not in the repo without Chinese', async () => {
      h = await harness({ config: 'language: en\n', workflow: englishWorkflow() });
      const missing = '0123456789abcdef0123456789abcdef01234567';
      const failed = await h.waitStatus(mergeRun(missing, 'Merge it').id, 'failed');
      expect(failed.error).toContain(`Commit ${missing} from main on GitHub`);
      expect(failed.error).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('engine: restart', () => {
  it('a graceful stop requeues the active run and a new Master finishes it', async () => {
    const first = await harness();
    first.scripts.coder = async (ctx) => {
      writeFile(join(ctx.input.workdir, 'partial.txt'), 'half\n');
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const run = first.run();
    await waitFor(() => first.fake.calls.length === 1, 'agent to start');
    await first.close();

    h = await harness({ home: first.home, repoDir: first.repoDir });
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    expect(existsSync(join(waiting.worktreePath as string, 'partial.txt'))).toBe(false);
    const statuses = h.master.store.listRunAttempts(run.id).map((a) => a.status);
    expect(statuses).toEqual(['stopped', 'completed', 'completed']);
  });

  it('redoes a merge interrupted after syncing the target, checks included', async () => {
    const first = await harness();
    const run = first.run();
    await first.waitStatus(run.id, 'waiting_approval');
    // main moves on, so the merge must sync and re-run the checks; make the checks hang.
    writeFile(join(first.repoDir, 'other.txt'), 'other\n');
    git(first.repoDir, 'add', '-A');
    git(first.repoDir, 'commit', '-q', '-m', 'other');
    const marker = join(first.home, 'checks-may-finish');
    first.master.store.updateRepo(first.repo.id, {
      verifyCommands: [`test -f ${marker} || sleep 30; grep -q ok feature.txt`],
    });
    first.master.engine.approve(run.id);
    const synced = () =>
      first.master.store.listEvents(run.id).some((e) => e.type === 'merge.synced');
    await waitFor(synced, 'merge to sync main');
    const accepted = first.master.store.getRun(run.id).headCommit;
    // Stopped in the middle of the checks (a crash goes through the same recovery).
    await first.close();

    writeFile(marker, '1\n');
    h = await harness({ home: first.home, repoDir: first.repoDir });
    const store = h.master.store;
    expect(store.listEvents(run.id).map((e) => e.type)).toContain('merge.unchecked_discarded');
    const done = await h.waitStatus(run.id, 'completed');
    expect(done.headCommit).not.toBe(accepted);
    // The checks ran on the synced code before merging.
    const mergeStage = store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge');
    const checks = store.listChecks(run.id).filter((c) => c.stageRunId === mergeStage?.id);
    expect(checks.some((c) => c.kind === 'command' && c.passed)).toBe(true);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(h.repoDir, 'show', 'main:other.txt')).toBe('other');
  });

  it('recovers a run left "running" by a crash', async () => {
    const first = await harness();
    first.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const run = first.run();
    await waitFor(() => first.fake.calls.length === 1, 'agent to start');
    // Simulate a crash: the database still says "running" when the next Master opens it.
    const store = first.master.store;
    expect(store.getRun(run.id).status).toBe('running');

    h = await harness({ home: first.home, repoDir: first.repoDir });
    await h.waitStatus(run.id, 'waiting_approval');
    const attempts = h.master.store.listRunAttempts(run.id);
    expect(attempts[0]?.status).toBe('interrupted');
    expect(h.master.store.listEvents(run.id).some((e) => e.type === 'run.recovered')).toBe(true);
    // The "crashed" first Master is left as is; its hanging fake agent never resolves.
  });
});

describe('engine: Runs of different repos', () => {
  /** Merges without waiting for an approval, so a Run that goes ahead completes on its own. */
  const NO_GATE = { stages: { merge: { gate: false } } };

  /** Registers another repo, on a new git repo unless `path` is given. */
  const addRepo = (t: Harness, name: string, path = initRepo(), targetBranch = 'main') =>
    t.master.store.createRepo({
      name,
      path,
      targetBranch,
      verifyCommands: ['grep -q ok feature.txt'],
      setupCommands: [],
      mergeMode: 'direct',
    });

  const runIn = (t: Harness, repo: string, goal = '添加 feature.txt') =>
    t.master.engine.createRun({ repo, template: 'dev', goal, overrides: NO_GATE });

  /**
   * Writes feature.txt and a file of its own Run, so that a Run of a repo where an earlier Run
   * already merged feature.txt still changes something.
   */
  const coder: Script = (ctx) => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    writeFile(join(ctx.input.workdir, `${basename(ctx.input.workdir)}.txt`), 'ok\n');
    return done();
  };

  /** Coders wait until the returned function is called (or they are stopped), then `coder`. */
  function slowCoder(t: Harness): () => void {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.scripts.coder = async (ctx) => {
      const stopped = new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      await Promise.race([released, stopped]);
      return ctx.signal.aborted ? done() : coder(ctx);
    };
    return release;
  }

  const status = (t: Harness, run: Run) => t.master.store.getRun(run.id).status;

  /** `run.status` changes as they happen, as `<runId>:<status>`. */
  function statusLog(t: Harness): string[] {
    const log: string[] = [];
    t.master.store.bus.on('event', (e) => {
      if (e.type === 'run.status') log.push(`${e.runId}:${e.data.status}`);
    });
    return log;
  }

  it('executes Runs of two repos at the same time, and both complete and merge', async () => {
    h = await harness();
    const t = h;
    const other = addRepo(t, 'other');
    const release = slowCoder(t);
    const first = runIn(t, 'demo');
    const second = runIn(t, 'other');
    await waitFor(() => t.fake.calls.length === 2, 'both coders to start');
    expect([status(t, first), status(t, second)]).toEqual(['running', 'running']);
    expect(t.master.engine.activeRunIds).toEqual([first.id, second.id]);

    release();
    await t.waitStatus(first.id, 'completed');
    await t.waitStatus(second.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(other.path, 'show', 'main:feature.txt')).toBe('ok');
    await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the slots to be free');
  });

  it('still executes one Run of a repo at a time', async () => {
    h = await harness();
    const t = h;
    addRepo(t, 'other');
    const log = statusLog(t);
    const release = slowCoder(t);
    const first = runIn(t, 'demo');
    const second = runIn(t, 'demo', '第二个');
    const third = runIn(t, 'other');
    await waitFor(() => t.fake.calls.length === 2, 'two coders to start');
    expect(t.master.engine.activeRunIds).toEqual([first.id, third.id]);
    expect(status(t, second)).toBe('queued');

    release();
    await t.waitStatus(second.id, 'completed');
    await t.waitStatus(third.id, 'completed');
    // The second started only once the first of its repo was done.
    expect(log.indexOf(`${second.id}:running`)).toBeGreaterThan(
      log.indexOf(`${first.id}:completed`),
    );
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('shares one execution slot between repos registered on the same path', async () => {
    h = await harness();
    const t = h;
    git(t.repoDir, 'branch', 'release');
    // The same git repository through a symlink, merging into another branch.
    const link = join(tmpDir(), 'link');
    symlinkSync(t.repoDir, link);
    addRepo(t, 'release', link, 'release');
    const log = statusLog(t);
    const release = slowCoder(t);
    const first = runIn(t, 'demo');
    const second = runIn(t, 'release');
    await waitFor(() => t.fake.calls.length === 1, 'the first coder to start');
    // Kicking again starts nothing: the second waits for the slot of the same path.
    t.master.engine.kick();
    expect(status(t, second)).toBe('queued');
    expect(t.master.engine.activeRunIds).toEqual([first.id]);

    release();
    await t.waitStatus(first.id, 'completed');
    await t.waitStatus(second.id, 'completed');
    expect(log.indexOf(`${second.id}:running`)).toBeGreaterThan(
      log.indexOf(`${first.id}:completed`),
    );
    expect(git(t.repoDir, 'show', 'release:feature.txt')).toBe('ok');
  });

  it("pausing or cancelling a Run leaves the other repo's executing Run alone", async () => {
    h = await harness();
    const t = h;
    addRepo(t, 'other');
    const release = slowCoder(t);
    const first = runIn(t, 'demo');
    const second = runIn(t, 'other');
    await waitFor(() => t.fake.calls.length === 2, 'both coders to start');
    const attempts = (run: Run) => t.master.store.listRunAttempts(run.id).map((a) => a.status);

    await t.master.engine.pause(first.id);
    expect(status(t, first)).toBe('paused');
    expect(attempts(first)).toEqual(['stopped']);
    expect(status(t, second)).toBe('running');
    expect(attempts(second)).toEqual(['running']);
    expect(t.master.engine.activeRunIds).toEqual([second.id]);

    // Resumed, it gets its repo's slot back at once while the other still executes.
    t.master.engine.resume(first.id);
    await waitFor(() => t.fake.calls.length === 3, 'the resumed coder to start');
    expect(t.master.engine.activeRunIds).toEqual([second.id, first.id]);

    await t.master.engine.cancel(second.id);
    expect(status(t, second)).toBe('cancelled');
    expect(status(t, first)).toBe('running');
    expect(attempts(first)).toEqual(['stopped', 'running']);
    expect(t.master.engine.activeRunIds).toEqual([first.id]);

    release();
    await t.waitStatus(first.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('a graceful stop requeues every executing Run at the head of the queue in order', async () => {
    const first = await harness();
    const otherPath = initRepo();
    addRepo(first, 'other', otherPath);
    slowCoder(first);
    const a = runIn(first, 'demo', '第一个');
    const b = runIn(first, 'other', '第二个');
    // Queued behind the first, in the slot of its repo.
    const c = runIn(first, 'demo', '第三个');
    await waitFor(() => first.fake.calls.length === 2, 'both coders to start');
    // Nothing starts when the next Master opens, so that its queue can be looked at.
    first.master.engine.setWorking(false);
    await first.close();

    h = await harness({
      home: first.home,
      repoDir: first.repoDir,
      scripts: { coder, reviewer: () => review() },
    });
    const t = h;
    expect(t.master.store.queuedRuns().map((r) => r.id)).toEqual([a.id, b.id, c.id]);
    for (const run of [a, b]) {
      const events = t.master.store.listEvents(run.id).map((e) => e.type);
      expect(events).toContain('run.interrupted');
      expect(t.master.store.listRunAttempts(run.id).map((x) => x.status)).toEqual(['stopped']);
    }

    t.master.engine.setWorking(true);
    expect(t.master.engine.activeRunIds).toEqual([a.id, b.id]);
    for (const run of [a, b, c]) await t.waitStatus(run.id, 'completed');
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
    expect(git(otherPath, 'show', 'main:feature.txt')).toBe('ok');
  });

  describe('a limit across repos (concurrency.max_runs)', () => {
    const waiting = (t: Harness, run: Run) =>
      t.master.engine.waitingForMaxRuns(t.master.store.getRun(run.id));

    it('executes one Run at a time with max_runs: 1, the next in queue order', async () => {
      h = await harness({ config: 'concurrency: { per_repo: 1, max_runs: 1 }\n' });
      const t = h;
      const other = addRepo(t, 'other');
      const log = statusLog(t);
      const release = slowCoder(t);
      const first = runIn(t, 'demo', '第一个');
      const second = runIn(t, 'other', '第二个');
      const third = runIn(t, 'demo', '第三个');
      await waitFor(() => t.fake.calls.length === 1, 'the first coder to start');
      // Kicking again starts nothing: the other repo has room, the total does not.
      t.master.engine.kick();
      expect(t.master.engine.activeRunIds).toEqual([first.id]);
      expect([status(t, second), status(t, third)]).toEqual(['queued', 'queued']);
      expect([waiting(t, first), waiting(t, second), waiting(t, third)]).toEqual([
        false,
        true,
        true,
      ]);

      release();
      for (const run of [first, second, third]) await t.waitStatus(run.id, 'completed');
      // One after the other, in queue order: the demo repo's second Run did not get ahead of
      // the other repo's, although its turn in the demo repo came at the same time.
      const started = (run: Run) => log.indexOf(`${run.id}:running`);
      const ended = (run: Run) => log.indexOf(`${run.id}:completed`);
      expect(started(second)).toBeGreaterThan(ended(first));
      expect(started(third)).toBeGreaterThan(ended(second));
      expect(git(t.repoDir, 'show', `main:${third.id}.txt`)).toBe('ok');
      expect(git(other.path, 'show', 'main:feature.txt')).toBe('ok');
      expect(waiting(t, third)).toBe(false);
    });

    it('starts queued Runs at once when max_runs is raised', async () => {
      h = await harness({ config: 'concurrency: { max_runs: 1 }\n' });
      const t = h;
      addRepo(t, 'other');
      const release = slowCoder(t);
      const first = runIn(t, 'demo');
      const second = runIn(t, 'other');
      await waitFor(() => t.fake.calls.length === 1, 'the first coder to start');
      t.master.engine.kick();
      expect(status(t, second)).toBe('queued');

      writeFile(join(t.home, 'config.yaml'), 'concurrency: { max_runs: 2 }\n');
      await waitFor(() => t.fake.calls.length === 2, 'the second coder to start on reload');
      expect(t.master.engine.activeRunIds).toEqual([first.id, second.id]);
      expect(waiting(t, second)).toBe(false);
      release();
      await t.waitStatus(first.id, 'completed');
      await t.waitStatus(second.id, 'completed');
    });

    it('lowering max_runs stops no executing Run, and starts none until fewer execute', async () => {
      h = await harness();
      const t = h;
      addRepo(t, 'other');
      addRepo(t, 'third');
      const log = statusLog(t);
      const release = slowCoder(t);
      const a = runIn(t, 'demo');
      const b = runIn(t, 'other');
      await waitFor(() => t.fake.calls.length === 2, 'both coders to start');

      writeFile(join(t.home, 'config.yaml'), 'concurrency: { max_runs: 1 }\n');
      await waitFor(
        () => t.master.config.master.concurrency.max_runs === 1,
        'the lower limit to load',
      );
      expect(t.master.engine.activeRunIds).toEqual([a.id, b.id]);
      const c = runIn(t, 'third');
      t.master.engine.kick();
      expect(status(t, c)).toBe('queued');
      expect(waiting(t, c)).toBe(true);
      expect(t.fake.calls).toHaveLength(2);

      release();
      for (const run of [a, b, c]) await t.waitStatus(run.id, 'completed');
      // Two executed, over the new limit: the third waited until both had ended.
      const started = log.indexOf(`${c.id}:running`);
      expect(started).toBeGreaterThan(log.indexOf(`${a.id}:completed`));
      expect(started).toBeGreaterThan(log.indexOf(`${b.id}:completed`));
    });
  });
});

describe('engine: Runs of one repo side by side (concurrency.per_repo)', () => {
  const PER_REPO_2 = 'concurrency: { per_repo: 2 }\n';

  /**
   * Coding → review → merge without approval, so that a Run completes on its own. `mergeCheck`
   * is the merge stage's own check command when given (the repo's otherwise).
   */
  const flow = (mergeCheck?: string) => `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 2
    on_agent_error: switch_agent
  max_loops: 3
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
    on_fail: implement
  - id: merge
    name: 合并
    kind: merge
    on_reject: implement
${mergeCheck ? `    verify:\n      commands:\n        - ${JSON.stringify(mergeCheck)}\n` : ''}`;

  /** A merge check that logs when it starts and ends, by Run id (its worktree's name). */
  const loggedCheck = (log: string) =>
    `echo "start $(basename "$PWD")" >> '${log}'; sleep 0.3; echo "end $(basename "$PWD")" >> '${log}'; grep -q ok feature.txt`;

  /** Writes feature.txt and a file of its own Run, so that two Runs merge without a conflict. */
  const coder: Script = (ctx) => {
    writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
    writeFile(join(ctx.input.workdir, `${basename(ctx.input.workdir)}.txt`), 'ok\n');
    return done();
  };

  /**
   * A coder that waits until `release` is called (or it is stopped), then does `work`; `started`
   * counts its executions. Released once, it no longer waits.
   */
  const heldCoder = (work: Script) => {
    let open = () => {};
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    const held = {
      started: 0,
      release: () => open(),
      script: (async (ctx) => {
        held.started++;
        const stopped = new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        await Promise.race([released, stopped]);
        return ctx.signal.aborted ? done() : work(ctx);
      }) as Script,
    };
    return held;
  };

  /** Another Run's work lands on main. */
  const commitOnMain = (repoDir: string, file: string, content: string) => {
    writeFile(join(repoDir, file), content);
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', `main changes ${file}`);
  };

  const eventsOf = (t: Harness, run: Run, type: string) =>
    t.master.store.listEvents(run.id).filter((e) => e.type === type);
  const status = (t: Harness, run: Run) => t.master.store.getRun(run.id).status;
  /** When the Run's first coding attempt started and ended, in epoch ms. */
  const codingSpan = (t: Harness, run: Run) => {
    const attempt = t.master.store.listRunAttempts(run.id).find((a) => a.agentId === 'coder');
    return { start: Date.parse(attempt?.startedAt ?? ''), end: Date.parse(attempt?.endedAt ?? '') };
  };
  const mergedHead = (t: Harness, run: Run) => eventsOf(t, run, 'merge.done')[0]?.data.head;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('codes two Runs of a repo at the same time, and merges them one at a time', async () => {
    const log = join(tmpDir(), 'merge-checks.log');
    h = await harness({ config: PER_REPO_2, workflow: flow(loggedCheck(log)) });
    const t = h;
    const held = heldCoder(coder);
    t.scripts.coder = held.script;
    const a = t.run('第一个');
    const b = t.run('第二个');
    await waitFor(() => held.started === 2, 'both coders to start');
    expect([status(t, a), status(t, b)]).toEqual(['running', 'running']);
    expect(t.master.engine.activeRunIds).toEqual([a.id, b.id]);
    // main moves on meanwhile, so that both merges sync it and run their check.
    commitOnMain(t.repoDir, 'other.txt', 'other\n');
    held.release();
    await t.waitStatus(a.id, 'completed');
    await t.waitStatus(b.id, 'completed');

    // The coding agents executed at the same time.
    const [spanA, spanB] = [codingSpan(t, a), codingSpan(t, b)];
    expect(spanA.start).toBeLessThan(spanB.end);
    expect(spanB.start).toBeLessThan(spanA.end);

    // The merges did not: one's check ended before the other's started.
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    const [first, second] = [lines[0]?.split(' ')[1], lines[2]?.split(' ')[1]];
    expect(lines).toEqual([`start ${first}`, `end ${first}`, `start ${second}`, `end ${second}`]);
    expect([first, second].sort()).toEqual([a.id, b.id].sort());
    const [earlier, later] = first === a.id ? [a, b] : [b, a];

    // The later one merged in what the earlier one merged, without a conflict.
    expect(eventsOf(t, later, 'merge.synced').at(-1)?.data.targetHead).toBe(mergedHead(t, earlier));
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(mergedHead(t, later));
    git(t.repoDir, 'merge-base', '--is-ancestor', String(mergedHead(t, earlier)), 'main');
    for (const run of [a, b]) {
      expect(git(t.repoDir, 'show', `main:${run.id}.txt`)).toBe('ok');
      expect(t.master.store.listStageRuns(run.id).map((s) => s.failReason)).toEqual([
        null,
        null,
        null,
      ]);
    }
    expect(git(t.repoDir, 'show', 'main:other.txt')).toBe('other');
    await waitFor(() => t.master.engine.activeRunIds.length === 0, 'both Runs to be done');
  });

  it('sends the Run that merges second back to resolve a conflict with the first', async () => {
    h = await harness({ config: PER_REPO_2, workflow: flow() });
    const t = h;
    const held = heldCoder((ctx) => {
      const file = join(ctx.input.workdir, 'feature.txt');
      if (existsSync(file) && /^<<<<<<< /m.test(readFileSync(file, 'utf8'))) {
        writeFile(file, 'ok\nresolved\n');
        return done('解决了冲突');
      }
      // Both Runs add feature.txt, each with lines of its own.
      writeFile(file, `ok\n${basename(ctx.input.workdir)}\n`);
      return done();
    });
    t.scripts.coder = held.script;
    const a = t.run('第一个');
    const b = t.run('第二个');
    await waitFor(() => held.started === 2, 'both coders to start');
    held.release();
    await t.waitStatus(a.id, 'completed');
    await t.waitStatus(b.id, 'completed');

    const conflicted = (run: Run) =>
      t.master.store.listStageRuns(run.id).some((s) => s.failReason === 'conflict');
    expect([a, b].filter(conflicted)).toHaveLength(1);
    const [earlier, later] = conflicted(b) ? [a, b] : [b, a];
    expect(
      t.master.store.listStageRuns(later.id).map((s) => [s.stageId, s.status, s.failReason]),
    ).toEqual([
      ['implement', 'passed', null],
      ['review', 'passed', null],
      ['merge', 'failed', 'conflict'],
      ['implement', 'passed', null],
      ['review', 'passed', null],
      ['merge', 'passed', null],
    ]);
    // The coding agent resolved the merge with what the earlier Run had merged.
    expect(eventsOf(t, later, 'merge.started').map((e) => e.data.targetHead)).toEqual([
      mergedHead(t, earlier),
    ]);
    // main lost nothing: the earlier Run's commit is in it, with the resolution on top.
    git(t.repoDir, 'merge-base', '--is-ancestor', String(mergedHead(t, earlier)), 'main');
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(mergedHead(t, later));
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok\nresolved');
  });

  it('creates a worktree only after the merge in progress; a pause ends the wait', async () => {
    const gate = join(tmpDir(), 'go');
    const check = `while [ ! -f '${gate}' ]; do sleep 0.05; done; grep -q ok feature.txt`;
    h = await harness({ config: PER_REPO_2, workflow: flow(check) });
    const t = h;
    const held = heldCoder(coder);
    t.scripts.coder = held.script;
    const a = t.run('第一个');
    await waitFor(() => held.started === 1, 'the first coder to start');
    // main moves on, so that the merge syncs it and runs its check, which waits for the gate.
    commitOnMain(t.repoDir, 'other.txt', 'other\n');
    held.release();
    await waitFor(() => eventsOf(t, a, 'merge.synced').length === 1, 'the first to merge');

    // The second starts executing at once, but its worktree waits for the merge.
    const b = t.run('第二个');
    expect(status(t, b)).toBe('running');
    await sleep(200);
    expect(eventsOf(t, b, 'workspace.created')).toEqual([]);
    expect(held.started).toBe(1);

    // Paused while waiting, it stops at once; the merge goes on.
    await t.master.engine.pause(b.id);
    expect(status(t, b)).toBe('paused');
    expect(status(t, a)).toBe('running');
    expect(eventsOf(t, a, 'merge.done')).toEqual([]);
    // Resumed, it waits for the same merge again.
    t.master.engine.resume(b.id);
    expect(status(t, b)).toBe('running');
    await sleep(100);
    expect(eventsOf(t, b, 'workspace.created')).toEqual([]);

    writeFile(gate, '');
    await t.waitStatus(a.id, 'completed');
    await t.waitStatus(b.id, 'completed');
    const [merged] = eventsOf(t, a, 'merge.done');
    const [created] = eventsOf(t, b, 'workspace.created');
    expect(created?.id).toBeGreaterThan(merged?.id ?? Number.POSITIVE_INFINITY);
    // So it started on main with the first Run's work in it.
    expect(created?.data.base).toBe(merged?.data.head);
    expect(git(t.repoDir, 'show', `main:${a.id}.txt`)).toBe('ok');
    expect(git(t.repoDir, 'show', `main:${b.id}.txt`)).toBe('ok');
  });

  it('starts the Runs it recovers after a crash side by side again', async () => {
    const first = await harness({ config: PER_REPO_2, workflow: flow() });
    first.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return done();
    };
    const a = first.run('第一个');
    const b = first.run('第二个');
    await waitFor(() => first.fake.calls.length === 2, 'both coders to start');
    // A crash: the database still says both are running when the next Master opens it.
    expect([status(first, a), status(first, b)]).toEqual(['running', 'running']);

    const held = heldCoder(coder);
    h = await harness({
      home: first.home,
      repoDir: first.repoDir,
      workflow: flow(),
      scripts: { coder: held.script, reviewer: () => review() },
    });
    const t = h;
    await waitFor(() => held.started === 2, 'both recovered coders to start');
    expect([status(t, a), status(t, b)]).toEqual(['running', 'running']);
    expect([...t.master.engine.activeRunIds].sort()).toEqual([a.id, b.id].sort());
    for (const run of [a, b]) {
      expect(eventsOf(t, run, 'run.recovered')).toHaveLength(1);
      expect(t.master.store.listRunAttempts(run.id)[0]?.status).toBe('interrupted');
    }
    held.release();
    await t.waitStatus(a.id, 'completed');
    await t.waitStatus(b.id, 'completed');
    expect(git(t.repoDir, 'show', `main:${a.id}.txt`)).toBe('ok');
    expect(git(t.repoDir, 'show', `main:${b.id}.txt`)).toBe('ok');
    // The "crashed" first Master is left as is; its hanging fake agents never resolve.
  });

  it('starts more Runs at once when concurrency.per_repo is raised', async () => {
    h = await harness({ workflow: flow() });
    const t = h;
    const held = heldCoder(coder);
    t.scripts.coder = held.script;
    const a = t.run('第一个');
    const b = t.run('第二个');
    await waitFor(() => held.started === 1, 'the first coder to start');
    t.master.engine.kick();
    expect(status(t, b)).toBe('queued');

    writeFile(join(t.home, 'config.yaml'), PER_REPO_2);
    await waitFor(() => held.started === 2, 'the second coder to start once the config reloads');
    expect(t.master.engine.activeRunIds).toEqual([a.id, b.id]);
    held.release();
    await t.waitStatus(a.id, 'completed');
    await t.waitStatus(b.id, 'completed');
  });

  describe('Runs whose assessments expect to change the same place (touches)', () => {
    /** Assessment → coding → review → merge without approval. */
    const start = (config = PER_REPO_2, more: HarnessOptions = {}) =>
      harness({ config, agents: ASSESS_AGENTS_YAML, workflow: ASSESS_WORKFLOW_YAML, ...more });
    /** The repo delivers through pull requests: a Run waits for its pull request to be merged. */
    const DELIVER_PR =
      'github:\n  repos:\n    demo:\n      template: dev\n      push: true\n      deliver: pr\n';

    /**
     * An assessor that goes ahead with the touches of the Run's goal (found in its prompt), none
     * for null, after `before` when given.
     */
    const assessor =
      (
        touchesByGoal: Record<string, string[] | null>,
        before?: (goal: string) => Promise<void>,
      ): Script =>
      async (ctx) => {
        const goal = Object.keys(touchesByGoal).find((g) => ctx.input.prompt.includes(g));
        if (goal === undefined) throw new Error('the assessor does not know this goal');
        await before?.(goal);
        const touches = touchesByGoal[goal];
        return assessment('go', touches ? { touches } : {});
      };

    /** The id of the Run's first event of `type` whose data has `data`. */
    const firstEventId = (t: Harness, run: Run, type: string, data: Record<string, unknown> = {}) =>
      t.master.store
        .listEvents(run.id)
        .find((e) => e.type === type && Object.entries(data).every(([k, v]) => e.data[k] === v))
        ?.id ?? Number.NaN;
    const codingStarted = (t: Harness, run: Run) =>
      firstEventId(t, run, 'stage.started', { stageId: 'implement' });
    const waits = (t: Harness, run: Run) =>
      eventsOf(t, run, 'run.waiting_conflict').map((e) => e.data);
    const assessments = (t: Harness, run: Run) =>
      t.master.store.listRunAttempts(run.id).filter((a) => a.agentId === 'assessor');
    const waitingFor = (t: Harness, run: Run) =>
      t.master.engine.waitingForConflict(t.master.store.getRun(run.id));
    const stages = (t: Harness, run: Run) =>
      t.master.store.listStageRuns(run.id).map((s) => `${s.stageId}:${s.status}`);

    it('holds the later of two overlapping Runs back after its assessment until the first merged', async () => {
      h = await start();
      const t = h;
      const held = heldCoder(coder);
      t.scripts.coder = held.script;
      t.scripts.assessor = assessor(
        { 目标甲: ['src/engine'], 目标乙: ['src', 'docs'] },
        async (goal) => {
          // Assessed once the first codes, so that the first goes ahead.
          if (goal === '目标乙') await waitFor(() => held.started === 1, 'the first coder');
        },
      );
      const a = t.run('目标甲');
      const b = t.run('目标乙');
      await waitFor(() => waits(t, b).length === 1, 'the second to wait for the first');
      expect(waits(t, b)).toEqual([{ stageId: 'assess', blockedBy: a.id, paths: ['src/engine'] }]);
      expect(status(t, b)).toBe('queued');
      expect(waitingFor(t, b)).toEqual({ runId: a.id, paths: ['src/engine'] });
      expect(waitingFor(t, a)).toBeNull();
      // Its assessment stays passed and current: it goes on from there.
      expect(stages(t, b)).toEqual(['assess:passed']);
      await waitFor(() => t.master.engine.activeRunIds.length === 1, 'the second to leave');
      expect(t.master.engine.activeRunIds).toEqual([a.id]);

      // Further kicks pass it by, without recording the wait again.
      t.master.engine.kick();
      await sleep(100);
      expect(status(t, b)).toBe('queued');
      expect(held.started).toBe(1);
      expect(waits(t, b)).toHaveLength(1);

      held.release();
      await t.waitStatus(a.id, 'completed');
      await t.waitStatus(b.id, 'completed');
      // Never both past their assessment and not yet merged: the second went on to code only
      // after the first had merged.
      expect(codingStarted(t, b)).toBeGreaterThan(firstEventId(t, a, 'merge.done'));
      expect(codingSpan(t, b).start).toBeGreaterThanOrEqual(codingSpan(t, a).end);
      // Assessed once, and merged without a conflict.
      expect(assessments(t, b)).toHaveLength(1);
      expect(stages(t, b)).toEqual([
        'assess:passed',
        'implement:passed',
        'review:passed',
        'merge:passed',
      ]);
      expect(waits(t, a)).toEqual([]);
      expect(waitingFor(t, b)).toBeNull();
      expect(git(t.repoDir, 'show', `main:${b.id}.txt`)).toBe('ok');
    });

    it('executes two Runs that overlap nowhere side by side', async () => {
      h = await start();
      const t = h;
      const held = heldCoder(coder);
      t.scripts.coder = held.script;
      // Compared by path segments: src/engine is not part of src/engineering.
      t.scripts.assessor = assessor({
        目标甲: ['src/engine', 'docs/running.md'],
        目标乙: ['src/engineering', 'docs/examples'],
      });
      const a = t.run('目标甲');
      const b = t.run('目标乙');
      await waitFor(() => held.started === 2, 'both coders to start');
      expect([...t.master.engine.activeRunIds].sort()).toEqual([a.id, b.id].sort());
      held.release();
      await t.waitStatus(a.id, 'completed');
      await t.waitStatus(b.id, 'completed');
      const [spanA, spanB] = [codingSpan(t, a), codingSpan(t, b)];
      expect(spanA.start).toBeLessThan(spanB.end);
      expect(spanB.start).toBeLessThan(spanA.end);
      expect([waits(t, a), waits(t, b)]).toEqual([[], []]);
    });

    // Without an assessment stage at all, two Runs code side by side as well: 'codes two Runs of
    // a repo at the same time, and merges them one at a time'.
    it('executes a Run whose assessment gave no touches beside any other, as before', async () => {
      h = await start();
      const t = h;
      const held = heldCoder(coder);
      t.scripts.coder = held.script;
      t.scripts.assessor = assessor({ 目标甲: ['src'], 目标乙: null });
      const a = t.run('目标甲');
      const b = t.run('目标乙');
      await waitFor(() => held.started === 2, 'both coders to start');
      expect([...t.master.engine.activeRunIds].sort()).toEqual([a.id, b.id].sort());
      expect(t.master.store.getRun(b.id).discussion[0]).not.toHaveProperty('touches');
      held.release();
      await t.waitStatus(a.id, 'completed');
      await t.waitStatus(b.id, 'completed');
      expect([waits(t, a), waits(t, b)]).toEqual([[], []]);
    });

    it('changes nothing with concurrency.per_repo: 1', async () => {
      h = await start('concurrency: { per_repo: 1 }\n');
      const t = h;
      t.scripts.coder = coder;
      t.scripts.assessor = assessor({ 目标甲: ['src'], 目标乙: ['src'] });
      const a = t.run('目标甲');
      const b = t.run('目标乙');
      await t.waitStatus(a.id, 'completed');
      await t.waitStatus(b.id, 'completed');
      // One after the other in queue order: the second started once the first had completed.
      expect(firstEventId(t, b, 'stage.started')).toBeGreaterThan(
        firstEventId(t, a, 'run.status', { status: 'completed' }),
      );
      const statuses = (run: Run) => eventsOf(t, run, 'run.status').map((e) => e.data.status);
      expect(statuses(b)).toEqual(statuses(a));
      expect([waits(t, a), waits(t, b)]).toEqual([[], []]);
      expect(assessments(t, b)).toHaveLength(1);
    });

    it('starts a later Run that overlaps nothing while an earlier one waits', async () => {
      h = await start();
      const t = h;
      const held = heldCoder(coder);
      t.scripts.coder = held.script;
      t.scripts.assessor = assessor(
        { 目标甲: ['src'], 目标乙: ['src/config/flow.ts'], 目标丙: ['docs'] },
        async (goal) => {
          if (goal === '目标乙') await waitFor(() => held.started === 1, 'the first coder');
        },
      );
      const a = t.run('目标甲');
      const b = t.run('目标乙');
      const c = t.run('目标丙');
      // The third takes the place the second gave up, and codes beside the first.
      await waitFor(() => held.started === 2, 'the third coder to start');
      expect(status(t, b)).toBe('queued');
      expect(t.master.engine.activeRunIds).toEqual([a.id, c.id]);
      expect(waits(t, b)).toEqual([
        { stageId: 'assess', blockedBy: a.id, paths: ['src/config/flow.ts'] },
      ]);
      expect(waits(t, c)).toEqual([]);

      held.release();
      for (const run of [a, b, c]) await t.waitStatus(run.id, 'completed');
      expect(codingStarted(t, b)).toBeGreaterThan(firstEventId(t, a, 'merge.done'));
      expect(assessments(t, b)).toHaveLength(1);
      expect(waits(t, b)).toHaveLength(1);
    });

    /** The event that ends the first Run's wait for its pull request, by how it ends. */
    const prEnds = [
      { end: 'merged', type: 'github.pr_merged', data: {} },
      { end: 'closed', type: 'github.pr_closed', data: {} },
      { end: 'cancelled', type: 'run.status', data: { status: 'cancelled' } },
    ] as const;

    it.each(prEnds)(
      'holds an overlapping Run back while the first waits for its pull request, until it is $end',
      async ({ end, type, data }) => {
        h = await start(PER_REPO_2 + DELIVER_PR, { github: new FakeGitHub() });
        const t = h;
        t.scripts.coder = coder;
        t.scripts.assessor = assessor({ 目标甲: ['src'], 目标乙: ['src'] });
        const a = t.run('目标甲');
        const pending = await t.waitStatus(a.id, 'blocked');
        expect(pending.blocked?.kind).toBe('pr_open');
        await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the first to leave');

        // Not executing, but its work is in no target branch yet: the second waits for it.
        const b = t.run('目标乙');
        await waitFor(() => waits(t, b).length === 1, 'the second to wait for the first');
        expect(waits(t, b)).toEqual([{ stageId: 'assess', blockedBy: a.id, paths: ['src'] }]);
        await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the second to leave');
        expect(status(t, b)).toBe('queued');
        expect(waitingFor(t, b)).toEqual({ runId: a.id, paths: ['src'] });
        t.master.engine.kick();
        await sleep(100);
        expect(stages(t, b)).toEqual(['assess:passed']);

        const pr = { number: 7, url: 'https://github.com/me/demo/pull/7' };
        if (end === 'merged') {
          expect(t.master.engine.pullRequestMerged(pending, { ...pr, mergeCommit: null })).toBe(
            true,
          );
        } else if (end === 'closed') {
          expect(t.master.engine.pullRequestClosed(pending, pr)).toBe(true);
        } else {
          await t.master.engine.cancel(a.id);
        }
        // The second goes on from its assessment, and waits for a pull request of its own.
        const after = await t.waitStatus(b.id, 'blocked');
        expect(after.blocked?.kind).toBe('pr_open');
        expect(codingStarted(t, b)).toBeGreaterThan(firstEventId(t, a, type, data));
        expect(assessments(t, b)).toHaveLength(1);
        expect(waits(t, b)).toHaveLength(1);
      },
    );

    describe('a Run waited for until it merged holds the waiting Run back no more', () => {
      /** Delivers through pull requests, so that a Run past its merge stage waits to go on. */
      const startPr = (more: HarnessOptions = {}) =>
        start(PER_REPO_2 + DELIVER_PR, { github: new FakeGitHub(), ...more });

      /** The first Run (目标甲, touches src) up to waiting for its pull request. */
      const untilPullRequest = async (t: Harness) => {
        const first = t.run('目标甲');
        const pending = await t.waitStatus(first.id, 'blocked');
        expect(pending.blocked?.kind).toBe('pr_open');
        await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the first to leave');
        return pending;
      };

      /**
       * The Run's pull request is merged, which passes its merge stage, while the work switch is
       * off; then the Run is put back before its merge, at a new round of coding. No template goes
       * back from a passed merge today (the merge stage is the last stage), so the test does it by
       * hand: it stands for any way a Run could, which is what makes a waiting Run starve. The
       * work switch goes on again with `held` coding.
       */
      const mergeThenGoBack = (t: Harness, pending: Run, held: { script: Script }) => {
        t.master.engine.setWorking(false);
        const pr = { number: 7, url: 'https://github.com/me/demo/pull/7', mergeCommit: null };
        expect(t.master.engine.pullRequestMerged(pending, pr)).toBe(true);
        expect(status(t, pending)).toBe('queued');
        const sr = t.master.store.createStageRun(pending.id, 'implement', null);
        t.master.store.updateRun(pending.id, { currentStageRunId: sr.id });
        t.scripts.coder = held.script;
        t.master.engine.setWorking(true);
      };

      /** The Master stops and the next one starts on the same home, `held` coding. */
      const restart = async (first: Harness, held: { script: Script }) => {
        await first.close();
        h = undefined;
        h = await startPr({
          home: first.home,
          repoDir: first.repoDir,
          scripts: { coder: held.script, reviewer: () => review() },
        });
        return h;
      };

      const touches = { 目标甲: ['src'], 目标乙: ['src/engine'] };

      it('lets it go on beside that Run, after a pause and after a restart too', async () => {
        h = await startPr();
        const first = h;
        first.scripts.coder = coder;
        first.scripts.assessor = assessor(touches);
        const pending = await untilPullRequest(first);
        const a = first.run('目标乙');
        const wait = { stageId: 'assess', blockedBy: pending.id, paths: ['src/engine'] };
        await waitFor(() => waits(first, a).length === 1, 'the second to wait for the first');
        await waitFor(() => first.master.engine.activeRunIds.length === 0, 'the second to leave');
        expect(waits(first, a)).toEqual([wait]);

        // The first merges while the second waits for it, then codes again before its merge.
        const held = heldCoder(coder);
        mergeThenGoBack(first, pending, held);
        // It goes on first, and holds the second back no more: the second waited for it to merge.
        await waitFor(() => held.started === 2, 'both coders to start');
        expect(first.master.engine.activeRunIds).toEqual([pending.id, a.id]);
        expect(waits(first, a)).toEqual([wait]);
        expect(assessments(first, a)).toHaveLength(1);

        // Also when the second queues again, here after a pause.
        await first.master.engine.pause(a.id);
        first.master.engine.resume(a.id);
        await waitFor(() => held.started === 3, 'the second coder to start again');
        expect(first.master.engine.activeRunIds).toEqual([pending.id, a.id]);

        // And after a restart, read back from the events: both go back to the head of the queue,
        // the first ahead, and the second starts beside it without waiting for it again.
        const again = heldCoder(coder);
        const t = await restart(first, again);
        await waitFor(() => again.started === 2, 'both coders to start after the restart');
        expect(t.master.engine.activeRunIds).toEqual([pending.id, a.id]);
        expect(waits(t, a)).toEqual([wait]);
        expect(assessments(t, a)).toHaveLength(1);
      });

      it('still holds back a Run that did not wait for it to merge, after a restart too', async () => {
        h = await startPr();
        const first = h;
        first.scripts.coder = coder;
        first.scripts.assessor = assessor(touches);
        const pending = await untilPullRequest(first);
        // The first merges and codes again before the second is created.
        const held = heldCoder(coder);
        mergeThenGoBack(first, pending, held);
        await waitFor(() => held.started === 1, 'the first coder to start');

        const a = first.run('目标乙');
        const wait = { stageId: 'assess', blockedBy: pending.id, paths: ['src/engine'] };
        await waitFor(() => waits(first, a).length === 1, 'the second to wait for the first');
        await waitFor(() => first.master.engine.activeRunIds.length === 1, 'the second to leave');
        expect(waits(first, a)).toEqual([wait]);
        expect(waitingFor(first, a)).toEqual({ runId: pending.id, paths: ['src/engine'] });
        first.master.engine.kick();
        await sleep(100);
        expect(status(first, a)).toBe('queued');
        expect(held.started).toBe(1);

        // The merge before its wait does not count: after a restart it waits on, recorded anew.
        const again = heldCoder(coder);
        const t = await restart(first, again);
        await waitFor(() => again.started === 1, 'the first coder to start after the restart');
        expect(waits(t, a)).toEqual([wait, wait]);
        expect(waitingFor(t, a)).toEqual({ runId: pending.id, paths: ['src/engine'] });
        t.master.engine.kick();
        await sleep(100);
        expect(status(t, a)).toBe('queued');
        expect(again.started).toBe(1);
        expect(t.master.engine.activeRunIds).toEqual([pending.id]);
      });
    });
  });
});

describe('engine: workspace consistency', () => {
  const eventsOf = (runId: string, type: string) =>
    (h as Harness).master.store.listEvents(runId).filter((e) => e.type === type);
  /** The Run waits for its merge approval; it is checked when the approval gives it the slot. */
  const waitingForMerge = async () => {
    const harnessed = h as Harness;
    const run = harnessed.run();
    const waiting = await harnessed.waitStatus(run.id, 'waiting_approval');
    return { run, worktree: waiting.worktreePath as string, branch: waiting.branch as string };
  };
  /** Ended as failed without waiting for a human: the next Run starts. */
  const expectNothingWaits = async (runId: string) => {
    const harnessed = h as Harness;
    expect(eventsOf(runId, 'run.blocked')).toEqual([]);
    await harnessed.waitStatus(harnessed.run('下一个').id, 'waiting_approval');
  };
  /**
   * A Run an older Master blocked on its worktree, as it did whenever the check failed: approved
   * for merging, then blocked before it went on.
   */
  const blockedOnWorkspace = async () => {
    const { engine, store } = (h as Harness).master;
    const ready = await waitingForMerge();
    store.setWorking(false);
    engine.approve(ready.run.id);
    store.updateRun(ready.run.id, {
      status: 'blocked',
      queuePos: null,
      blocked: {
        kind: 'workspace',
        message: '工作目录不存在了。重试会以工作目录当前的提交为准继续',
      },
    });
    store.setWorking(true);
    return ready;
  };

  it('brings a deleted worktree back from the branch and goes on, waiting for nobody', async () => {
    h = await harness();
    const { run, worktree, branch } = await waitingForMerge();
    const head = h.master.store.getRun(run.id).headCommit;
    rmSync(worktree, { recursive: true, force: true });
    h.master.engine.approve(run.id);
    const done = await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.workspace_restored').map((e) => e.data)).toEqual([
      { path: worktree, branch },
    ]);
    expect(eventsOf(run.id, 'run.blocked')).toEqual([]);
    expect(h.master.store.listEvents(run.id).some((e) => e.data.status === 'blocked')).toBe(false);
    // The records stay: the branch holds every commit the Master accepted.
    expect(done.headCommit).toBe(head);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('ends the Run as failed when the history was reset by hand', async () => {
    h = await harness();
    const { run, worktree } = await waitingForMerge();
    const before = h.master.store.getRun(run.id);
    git(worktree, 'reset', '-q', '--hard', before.baseCommit as string);
    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.blocked).toBeNull();
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.error).toBe(
      `工作目录的提交历史和记录不一致：Master 记录的最新提交 ${(before.headCommit as string).slice(0, 8)} 已不在当前分支上（可能被手动重置或改写过）\nRun 结束，工作目录和分支已保留。`,
    );
    // Nothing was merged, and the worktree is left as it was found.
    expect(failed.headCommit).toBe(before.headCommit);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(before.baseCommit);
    expect(git(h.repoDir, 'rev-parse', 'main')).toBe(before.baseCommit);
    expect(eventsOf(run.id, 'run.workspace_restored')).toEqual([]);
    await expectNothingWaits(run.id);
  });

  it('ends the Run as failed when the worktree is on another branch', async () => {
    h = await harness();
    const { run, worktree, branch } = await waitingForMerge();
    git(worktree, 'checkout', '-q', '-b', 'elsewhere');
    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toBe(
      `工作目录当前不在 Run 的分支 ${branch} 上（现在是 elsewhere）\nRun 结束，工作目录和分支已保留。`,
    );
    await expectNothingWaits(run.id);
  });

  it('ends the Run as failed when the branch is gone with the worktree', async () => {
    h = await harness();
    const { run, worktree, branch } = await waitingForMerge();
    rmSync(worktree, { recursive: true, force: true });
    git(h.repoDir, 'worktree', 'prune');
    git(h.repoDir, 'branch', '-q', '-D', branch);
    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    expect(failed.error).toBe(
      `工作目录 ${worktree} 不存在了，Run 的分支 ${branch} 也不在了，无法恢复\nRun 结束。`,
    );
    expect(existsSync(worktree)).toBe(false);
    await expectNothingWaits(run.id);
  });

  it('ends the Run as failed when the worktree cannot be restored, keeping the branch', async () => {
    h = await harness();
    const { run, worktree, branch } = await waitingForMerge();
    rmSync(worktree, { recursive: true, force: true });
    git(h.repoDir, 'worktree', 'prune');
    // Checked out somewhere else, the branch cannot be checked out again where it was.
    const elsewhere = join(tmpDir(), 'elsewhere');
    git(h.repoDir, 'worktree', 'add', '-q', elsewhere, branch);
    h.master.engine.approve(run.id);
    const failed = await h.waitStatus(run.id, 'failed');
    const error = failed.error as string;
    expect(error.slice(0, error.indexOf('：') + 1)).toBe(
      `工作目录 ${worktree} 不存在了，从分支 ${branch} 恢复失败：`,
    );
    expect(error).toMatch(/恢复失败：git .*worktree add/);
    expect(error.slice(error.lastIndexOf('\n'))).toBe(`\nRun 结束，分支 ${branch} 已保留。`);
    expect(eventsOf(run.id, 'run.workspace_restored')).toEqual([]);
    await expectNothingWaits(run.id);
  });

  it('still retries a Run an older Master blocked on its worktree', async () => {
    h = await harness();
    const { run, worktree } = await blockedOnWorkspace();
    rmSync(worktree, { recursive: true, force: true });
    await h.master.engine.retry(run.id);
    // The retry itself brought the worktree back.
    expect(existsSync(worktree)).toBe(true);
    await h.waitStatus(run.id, 'completed');
    expect(eventsOf(run.id, 'run.retry').map((e) => e.data.kind)).toEqual(['workspace']);
    expect(git(h.repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('a retry does nothing when the Run is cancelled while it restores the worktree', async () => {
    h = await harness();
    const { engine, store } = h.master;
    const { run, worktree } = await blockedOnWorkspace();
    rmSync(worktree, { recursive: true, force: true });
    const calls = h.fake.calls.length;
    const attempts = store.listRunAttempts(run.id).length;

    const p = engine.retry(run.id);
    await engine.cancel(run.id);
    await expect(p).rejects.toBeInstanceOf(InvalidStateError);
    await expect(p).rejects.toThrow(/状态已经变了（现在是 cancelled）/);

    const after = store.getRun(run.id);
    expect(after.status).toBe('cancelled');
    expect(after.queuePos).toBeNull();
    const events = store.listEvents(run.id);
    expect(events.map((e) => e.type)).not.toContain('run.retry');
    // Nothing happened to the Run after it was cancelled.
    expect(events.at(-1)?.type).toBe('run.status');
    expect(events.at(-1)?.data.status).toBe('cancelled');
    expect(h.fake.calls.length).toBe(calls);
    expect(store.listRunAttempts(run.id).length).toBe(attempts);
  });

  it('only one of two concurrent retries of the same Run takes effect', async () => {
    h = await harness();
    const { engine, store } = h.master;
    const { run, worktree } = await blockedOnWorkspace();
    const base = store.getRun(run.id).baseCommit as string;
    git(worktree, 'reset', '-q', '--hard', base);

    const results = await Promise.allSettled([engine.retry(run.id), engine.retry(run.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(InvalidStateError);
    expect(String(rejected[0]?.reason)).toMatch(/这次重试没有生效/);

    // The human chose to continue from the worktree's current commit.
    const done = await h.waitStatus(run.id, 'completed');
    expect(done.headCommit).toBe(base);
    const retries = store.listEvents(run.id).filter((e) => e.type === 'run.retry');
    expect(retries).toHaveLength(1);
  });

  it('checks commits added by hand before merging them', async () => {
    h = await harness();
    const run = h.run();
    const waiting = await h.waitStatus(run.id, 'waiting_approval');
    const worktree = waiting.worktreePath as string;
    writeFile(join(worktree, 'extra.txt'), 'by hand\n');
    git(worktree, 'add', '-A');
    git(
      worktree,
      '-c',
      'user.email=me@example.com',
      '-c',
      'user.name=Me',
      'commit',
      '-q',
      '-m',
      'by hand',
    );
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    const store = h.master.store;
    const mergeStage = store.listStageRuns(run.id).find((sr) => sr.stageId === 'merge');
    const checks = store.listChecks(run.id).filter((c) => c.stageRunId === mergeStage?.id);
    expect(checks.filter((c) => c.kind === 'command').map((c) => c.passed)).toEqual([true]);
    expect(git(h.repoDir, 'show', 'main:extra.txt')).toBe('by hand');
  });

  describe('in English', () => {
    afterEach(() => setLang('zh'));

    it('says why the worktree cannot be trusted without Chinese', async () => {
      h = await harness({ config: 'language: en\n' });
      const reset = await waitingForMerge();
      const before = h.master.store.getRun(reset.run.id);
      git(reset.worktree, 'reset', '-q', '--hard', before.baseCommit as string);
      h.master.engine.approve(reset.run.id);
      const diverged = await h.waitStatus(reset.run.id, 'failed');
      expect(diverged.error).toBe(
        `The working directory's history does not match the records: the latest commit the Master recorded, ${(before.headCommit as string).slice(0, 8)}, is no longer on the branch (it may have been reset or rewritten by hand)\nThe Run ended; the working directory and branch are kept.`,
      );

      const moved = await waitingForMerge();
      git(moved.worktree, 'checkout', '-q', '--detach');
      h.master.engine.approve(moved.run.id);
      const detached = await h.waitStatus(moved.run.id, 'failed');
      expect(detached.error).toBe(
        `The working directory is not on the Run's branch ${moved.branch} (it is on a detached HEAD)\nThe Run ended; the working directory and branch are kept.`,
      );

      const gone = await waitingForMerge();
      rmSync(gone.worktree, { recursive: true, force: true });
      git(h.repoDir, 'worktree', 'prune');
      git(h.repoDir, 'branch', '-q', '-D', gone.branch);
      h.master.engine.approve(gone.run.id);
      const missing = await h.waitStatus(gone.run.id, 'failed');
      expect(missing.error).toBe(
        `The working directory ${gone.worktree} is gone, and so is the Run's branch ${gone.branch}; it cannot be restored\nThe Run ended.`,
      );
      for (const error of [diverged.error, detached.error, missing.error]) {
        expect(error).not.toMatch(/[一-鿿]/);
      }
    });
  });
});

describe('engine: workspaces of superseded and exhausted attempts', () => {
  /** Coding → merge without approval; an agent error ends the Run as failed at once. */
  const WORKFLOW = `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 0
    on_agent_error: retry
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: merge
    name: 合并
    kind: merge
`;
  const CONFIG = `
github:
  repos:
    demo:
      template: dev
`;
  let gh: FakeGitHub;
  const start = async () => {
    gh = new FakeGitHub();
    h = await harness({ config: CONFIG, github: gh, workflow: WORKFLOW });
    return h;
  };

  /** The Runs of issue #n, oldest first. */
  const runsOf = (t: Harness, n: number) =>
    t.master.store
      .listRuns()
      .filter((r) => r.issue?.number === n)
      .reverse();
  const nth = (t: Harness, n: number, i: number) => {
    const run = runsOf(t, n)[i];
    if (!run) throw new Error(`no run ${i} for #${n}`);
    return run;
  };
  const eventData = (t: Harness, runId: string, type: string) =>
    t.master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Redo the failed Runs of the issues, as if the longest wait before a redo had passed. */
  const redo = async (t: Harness) => {
    const { store } = t.master;
    for (const r of store.listRuns({ status: 'failed' })) {
      if (!r.finishedAt) continue;
      const ms = REDO_BACKOFF_MAX_HOURS * 3_600_000;
      store.updateRun(r.id, { finishedAt: new Date(Date.parse(r.finishedAt) - ms).toISOString() });
    }
    await t.master.issues.sync();
  };
  /** Completed, and done with what follows: the execution slot is free again. */
  const completed = async (t: Harness, runId: string) => {
    await t.waitStatus(runId, 'completed');
    await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the execution slot');
    return t.master.store.getRun(runId);
  };
  /** Whether the Run's worktree and branch are still there. */
  const kept = (t: Harness, run: Run) => ({
    worktree: existsSync(run.worktreePath as string),
    branch: git(t.repoDir, 'branch', '--list', run.branch as string) !== '',
  });

  it("removes the worktrees and branches of an issue's failed attempts once a redo completes", async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    let coder: 'hang' | 'fail' | 'ok' = 'hang';
    t.scripts.coder = (ctx) => {
      if (coder === 'hang') return new Promise(() => {});
      if (coder === 'fail') return { status: 'failed', error: '模型额度用完了' };
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done('写了 feature.txt');
    };

    // #1: a human cancels the first Run and starts the issue over with ares1:ready.
    gh.add({ title: '加 feature', body: '写 feature.txt', labels: [LABELS.ready] });
    await issues.poll();
    await waitFor(() => t.fake.calls.length === 1, 'the coder');
    await engine.cancel(nth(t, 1, 0).id);
    await issues.sync();
    coder = 'fail';
    gh.get(1).labels.push(LABELS.ready);
    // #2: another issue whose Run fails too, closed before it is redone.
    gh.add({ title: '另一个需求', labels: [LABELS.ready] });
    await issues.poll();
    const first = await t.waitStatus(nth(t, 1, 1).id, 'failed');
    const other = await t.waitStatus(nth(t, 2, 0).id, 'failed');
    // And a failed Run that does not come from an issue.
    const loose = await t.waitStatus(t.run('不是从 issue 来的').id, 'failed');
    await issues.sync();
    gh.get(2).state = 'closed';
    coder = 'ok';
    await redo(t);

    const second = nth(t, 1, 2);
    expect(second.issue?.attempt).toBe(2);
    const cancelled = store.getRun(nth(t, 1, 0).id);
    expect(cancelled.status).toBe('cancelled');
    for (const run of [first, other, loose, cancelled]) {
      expect(kept(t, run)).toEqual({ worktree: true, branch: true });
    }
    expect((await completed(t, second.id)).status).toBe('completed');

    // The failed attempt it superseded is gone, records and events kept.
    expect(kept(t, first)).toEqual({ worktree: false, branch: false });
    expect(git(t.repoDir, 'worktree', 'list', '--porcelain')).not.toContain(first.branch);
    expect(eventData(t, first.id, 'workspace.removed')).toEqual([
      {
        path: first.worktreePath,
        branch: first.branch,
        reason: 'superseded',
        supersededBy: second.id,
      },
    ]);
    expect(store.getRun(first.id)).toMatchObject({ status: 'failed', error: first.error });
    // The cancelled Run of the issue, another issue's and one not from an issue stay as they are.
    for (const run of [cancelled, other, loose]) {
      expect(kept(t, run)).toEqual({ worktree: true, branch: true });
      expect(eventData(t, run.id, 'workspace.removed')).toEqual([]);
    }
    // The completed Run's own workspace went once merged, as always.
    expect(eventData(t, second.id, 'workspace.removed')).toEqual([{}]);
    expect(git(t.repoDir, 'show', 'main:feature.txt')).toBe('ok');
  });

  it('records a failed attempt it cannot clean up and leaves the redo completed', async () => {
    const t = await start();
    const { issues, store } = t.master;
    let calls = 0;
    t.scripts.coder = (ctx) => {
      if (++calls === 1) return { status: 'failed', error: '模型额度用完了' };
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done('写了 feature.txt');
    };
    gh.add({ title: '加 feature', labels: [LABELS.ready] });
    await issues.poll();
    const first = await t.waitStatus(nth(t, 1, 0).id, 'failed');
    // Its branch is checked out elsewhere too, so git refuses to delete it.
    const elsewhere = join(tmpDir(), 'elsewhere');
    git(t.repoDir, 'worktree', 'add', '-q', '-f', elsewhere, first.branch as string);
    await issues.sync();
    await redo(t);

    const second = nth(t, 1, 1);
    expect((await completed(t, second.id)).status).toBe('completed');
    expect(eventData(t, first.id, 'workspace.removed')).toEqual([]);
    expect(eventData(t, first.id, 'workspace.cleanup_failed')).toEqual([
      {
        reason: 'superseded',
        supersededBy: second.id,
        error: expect.stringContaining(`分支 ${first.branch}`),
      },
    ]);
    expect(kept(t, first)).toEqual({ worktree: false, branch: true });
    expect(store.getRun(first.id).status).toBe('failed');
    expect(eventData(t, second.id, 'run.status').at(-1)).toEqual({ status: 'completed' });
    await issues.sync();
    expect(gh.get(1)).toMatchObject({ state: 'closed', stateReason: 'completed' });
  });

  /** Fail every attempt the issue gets (`max_run_attempts`, 3 by default); oldest first. */
  const failAllAttempts = async (t: Harness, n: number, from: number): Promise<Run[]> => {
    const attempts: Run[] = [];
    for (let i = from; i < from + 3; i++) {
      attempts.push(await t.waitStatus(nth(t, n, i).id, 'failed'));
      await redo(t);
    }
    return attempts;
  };

  it("keeps only the last attempt's worktree and branch once an issue used up its attempts", async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    let coder: 'hang' | 'fail' = 'hang';
    t.scripts.coder = () => {
      if (coder === 'hang') return new Promise(() => {});
      return { status: 'failed', error: '模型额度用完了' };
    };

    // #1: a human cancels the first Run and starts the issue over with ares1:ready.
    gh.add({ title: '加 feature', labels: [LABELS.ready] });
    await issues.poll();
    await waitFor(() => t.fake.calls.length === 1, 'the coder');
    await engine.cancel(nth(t, 1, 0).id);
    await issues.sync();
    coder = 'fail';
    gh.get(1).labels.push(LABELS.ready);
    // #2: another issue whose Run fails too, closed before it is redone.
    gh.add({ title: '另一个需求', labels: [LABELS.ready] });
    await issues.poll();
    const other = await t.waitStatus(nth(t, 2, 0).id, 'failed');
    // And a failed Run that does not come from an issue.
    const loose = await t.waitStatus(t.run('不是从 issue 来的').id, 'failed');
    await issues.sync();
    gh.get(2).state = 'closed';
    const [first, second, last] = (await failAllAttempts(t, 1, 1)) as [Run, Run, Run];

    expect(last.issue?.attempt).toBe(3);
    expect(gh.get(1)).toMatchObject({ state: 'closed', stateReason: 'not_planned' });
    expect(eventData(t, last.id, 'issue.retries_exhausted')).toEqual([
      expect.objectContaining({ runIds: [first.id, second.id, last.id] }),
    ]);
    // The last attempt keeps its worktree and branch for a human to look at.
    expect(kept(t, last)).toEqual({ worktree: true, branch: true });
    expect(eventData(t, last.id, 'workspace.removed')).toEqual([]);
    // The earlier ones are gone, records, logs and artifacts kept.
    for (const run of [first, second]) {
      expect(kept(t, run)).toEqual({ worktree: false, branch: false });
      expect(git(t.repoDir, 'worktree', 'list', '--porcelain')).not.toContain(run.branch);
      expect(eventData(t, run.id, 'workspace.removed')).toEqual([
        {
          path: run.worktreePath,
          branch: run.branch,
          reason: 'retries_exhausted',
          keptRun: last.id,
        },
      ]);
      expect(store.getRun(run.id)).toMatchObject({ status: 'failed', error: run.error });
      const attempts = store.listRunAttempts(run.id);
      expect(attempts.length).toBeGreaterThan(0);
      for (const a of attempts) expect(existsSync(a.logPath)).toBe(true);
    }
    // The cancelled Run of the issue, another issue's and one not from an issue stay as they are.
    const cancelled = store.getRun(nth(t, 1, 0).id);
    expect(cancelled.status).toBe('cancelled');
    for (const run of [cancelled, other, loose]) {
      expect(kept(t, run)).toEqual({ worktree: true, branch: true });
      expect(eventData(t, run.id, 'workspace.removed')).toEqual([]);
    }
    // Even when named, they are not the issue's failed attempts.
    await engine.removeExhaustedAttempts(last.id, [cancelled.id, other.id, loose.id, last.id]);
    for (const run of [cancelled, other, loose, last]) {
      expect(kept(t, run)).toEqual({ worktree: true, branch: true });
    }

    // Catching up again: no second comment, nothing more removed or recorded.
    const comments = gh.get(1).comments.length;
    await issues.sync();
    await engine.removeExhaustedAttempts(last.id, [first.id, second.id]);
    expect(gh.get(1).comments).toHaveLength(comments);
    for (const run of [first, second]) {
      expect(eventData(t, run.id, 'workspace.removed')).toHaveLength(1);
      expect(eventData(t, run.id, 'workspace.cleanup_failed')).toEqual([]);
    }
  });

  it('records an earlier attempt it cannot clean up and still closes the issue once', async () => {
    const t = await start();
    const { issues, store } = t.master;
    t.scripts.coder = () => ({ status: 'failed', error: '模型额度用完了' });
    gh.add({ title: '加 feature', labels: [LABELS.ready] });
    await issues.poll();
    const first = await t.waitStatus(nth(t, 1, 0).id, 'failed');
    // Its branch is checked out elsewhere too, so git refuses to delete it.
    const elsewhere = join(tmpDir(), 'elsewhere');
    git(t.repoDir, 'worktree', 'add', '-q', '-f', elsewhere, first.branch as string);
    const [, second, last] = (await failAllAttempts(t, 1, 0)) as [Run, Run, Run];

    expect(eventData(t, first.id, 'workspace.removed')).toEqual([]);
    expect(eventData(t, first.id, 'workspace.cleanup_failed')).toEqual([
      {
        reason: 'retries_exhausted',
        keptRun: last.id,
        error: expect.stringContaining(`分支 ${first.branch}`),
      },
    ]);
    expect(kept(t, first)).toEqual({ worktree: false, branch: true });
    expect(store.getRun(first.id).status).toBe('failed');
    // The next one is removed all the same, the last one kept.
    expect(kept(t, second)).toEqual({ worktree: false, branch: false });
    expect(kept(t, last)).toEqual({ worktree: true, branch: true });

    const issue = gh.get(1);
    expect(issue).toMatchObject({ state: 'closed', stateReason: 'not_planned' });
    const exhausted = issue.comments.filter((c) => c.includes(RETRIES_EXHAUSTED_MARKER));
    expect(exhausted).toHaveLength(1);
    const comments = issue.comments.length;
    await issues.sync();
    expect(gh.get(1).comments).toHaveLength(comments);
    expect(eventData(t, first.id, 'workspace.cleanup_failed')).toHaveLength(1);
  });

  /** Close the Master and open another on the same home, repo and GitHub. */
  const restart = async (t: Harness) => {
    await t.close();
    h = await harness({
      config: CONFIG,
      github: gh,
      workflow: WORKFLOW,
      home: t.home,
      repoDir: t.repoDir,
    });
    return h;
  };
  const removedAtStart = (t: Harness, runIds: string[]) =>
    waitFor(
      () => runIds.every((id) => eventData(t, id, 'workspace.removed').length > 0),
      'the leftover workspaces to be removed',
    );

  it('removes at the next start the failed attempt a redo completed after, when the Master stopped first', async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    let calls = 0;
    t.scripts.coder = (ctx) => {
      if (++calls === 1) return { status: 'failed', error: '模型额度用完了' };
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done('写了 feature.txt');
    };
    gh.add({ title: '加 feature', labels: [LABELS.ready] });
    await issues.poll();
    const first = await t.waitStatus(nth(t, 1, 0).id, 'failed');
    await issues.sync();
    // The Master stops the moment the redo completes, before it removes the earlier attempt.
    store.bus.on('event', (e) => {
      if (e.type === 'run.status' && e.data.status === 'completed') void engine.stop();
    });
    await redo(t);
    const second = await completed(t, nth(t, 1, 1).id);
    expect(second.status).toBe('completed');
    expect(kept(t, first)).toEqual({ worktree: true, branch: true });
    expect(eventData(t, first.id, 'workspace.removed')).toEqual([]);

    const next = await restart(t);
    await removedAtStart(next, [first.id]);
    expect(kept(next, first)).toEqual({ worktree: false, branch: false });
    expect(eventData(next, first.id, 'workspace.removed')).toEqual([
      {
        path: first.worktreePath,
        branch: first.branch,
        reason: 'superseded',
        supersededBy: second.id,
      },
    ]);
    expect(next.master.store.getRun(first.id)).toMatchObject({
      status: 'failed',
      error: first.error,
    });
  });

  it('keeps only the last attempt at the next start when the issue was caught up but nothing removed', async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    t.scripts.coder = () => ({ status: 'failed', error: '模型额度用完了' });
    // The Master stops right after the issue is caught up, before it removes anything.
    const removal = vi.spyOn(engine, 'removeExhaustedAttempts').mockResolvedValue();
    gh.add({ title: '加 feature', labels: [LABELS.ready] });
    await issues.poll();
    const [first, second, last] = (await failAllAttempts(t, 1, 0)) as [Run, Run, Run];
    expect(removal).toHaveBeenCalledTimes(1);
    expect(store.getRun(last.id).issueSynced).toBe('failed');
    expect(gh.get(1)).toMatchObject({ state: 'closed', stateReason: 'not_planned' });
    for (const run of [first, second, last]) {
      expect(kept(t, run)).toEqual({ worktree: true, branch: true });
    }

    const next = await restart(t);
    await removedAtStart(next, [first.id, second.id]);
    for (const run of [first, second]) {
      expect(kept(next, run)).toEqual({ worktree: false, branch: false });
      expect(eventData(next, run.id, 'workspace.removed')).toEqual([
        {
          path: run.worktreePath,
          branch: run.branch,
          reason: 'retries_exhausted',
          keptRun: last.id,
        },
      ]);
    }
    expect(kept(next, last)).toEqual({ worktree: true, branch: true });
    expect(eventData(next, last.id, 'workspace.removed')).toEqual([]);
  });

  it('removes the worktree of a Run terminated for a changed issue that was not removed then', async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    // Every Run keeps coding until it is stopped.
    let calls = 0;
    t.scripts.coder = () => {
      calls++;
      return new Promise(() => {});
    };
    // The Master stops after the comment, before it removes the old Run's worktree.
    const removal = vi.spyOn(engine, 'removeGoalChangedWorkspace').mockResolvedValue();
    gh.add({ title: '加 feature', body: '旧写法照旧能用', labels: [LABELS.ready] });
    await issues.poll();
    await waitFor(() => calls === 1, 'the coder');
    await issues.sync();
    const old = store.getRun(nth(t, 1, 0).id);
    gh.get(1).body = '不保留旧写法';
    await issues.poll();
    const changed = nth(t, 1, 1);
    expect(store.getRun(old.id).status).toBe('cancelled');
    expect(removal).toHaveBeenCalledWith(old.id, changed.id);
    expect(kept(t, old)).toEqual({ worktree: true, branch: true });
    // The new Run executes meanwhile.
    await waitFor(() => calls === 2, 'the new Run to code');
    const running = store.getRun(changed.id);
    expect(running.status).toBe('running');

    await engine.sweepLeftoverWorkspaces();
    expect(kept(t, old)).toEqual({ worktree: false, branch: false });
    expect(eventData(t, old.id, 'workspace.removed')).toEqual([
      { path: old.worktreePath, branch: old.branch, reason: 'goal_changed', newRun: changed.id },
    ]);
    // The executing Run is not touched.
    expect(store.getRun(changed.id).status).toBe('running');
    expect(kept(t, running)).toEqual({ worktree: true, branch: true });
    expect(eventData(t, changed.id, 'workspace.removed')).toEqual([]);
  });

  it('leaves Runs a human terminated, unfinished Runs and last attempts alone, and records each removal once', async () => {
    const t = await start();
    const { engine, issues, store } = t.master;
    let coder: 'hang' | 'fail' = 'fail';
    let hangs = 0;
    t.scripts.coder = () => {
      if (coder === 'fail') return { status: 'failed', error: '模型额度用完了' };
      hangs++;
      return new Promise(() => {});
    };

    // #1 uses up its attempts; the first one's branch is checked out elsewhere, so its removal
    // fails and is recorded.
    gh.add({ title: '用完重做次数', labels: [LABELS.ready] });
    await issues.poll();
    const blocked = await t.waitStatus(nth(t, 1, 0).id, 'failed');
    const elsewhere = join(tmpDir(), 'elsewhere');
    git(t.repoDir, 'worktree', 'add', '-q', '-f', elsewhere, blocked.branch as string);
    const [, , last] = (await failAllAttempts(t, 1, 0)) as [Run, Run, Run];
    expect(eventData(t, blocked.id, 'workspace.cleanup_failed')).toHaveLength(1);
    // #2: a human terminates its Run, then starts the issue over; the new Run fails, its redo
    // still to come.
    coder = 'hang';
    gh.add({ title: '人终止过', labels: [LABELS.ready] });
    await issues.poll();
    await waitFor(() => hangs === 1, 'the coder');
    const cancelled = await engine.cancel(nth(t, 2, 0).id);
    await issues.sync();
    coder = 'fail';
    gh.get(2).labels.push(LABELS.ready);
    await issues.poll();
    const pending = await t.waitStatus(nth(t, 2, 1).id, 'failed');
    await issues.sync();
    expect(store.getRun(pending.id).issue?.redo).toBe('pending');
    // #3 executes meanwhile.
    coder = 'hang';
    gh.add({ title: '还在做', labels: [LABELS.ready] });
    await issues.poll();
    await waitFor(() => hangs === 2, 'the coder of #3');
    const running = store.getRun(nth(t, 3, 0).id);
    expect(running.status).toBe('running');

    const untouched = [last, cancelled, pending, running];
    const counts = () =>
      [blocked, ...untouched].map((r) => [
        eventData(t, r.id, 'workspace.removed').length,
        eventData(t, r.id, 'workspace.cleanup_failed').length,
      ]);
    const check = () => {
      for (const run of untouched) {
        expect(kept(t, store.getRun(run.id))).toEqual({ worktree: true, branch: true });
        expect(eventData(t, run.id, 'workspace.removed')).toEqual([]);
        expect(eventData(t, run.id, 'workspace.cleanup_failed')).toEqual([]);
      }
      expect(store.getRun(running.id).status).toBe('running');
    };

    // Still checked out elsewhere: tried again, recorded again, nothing thrown.
    await engine.sweepLeftoverWorkspaces();
    expect(eventData(t, blocked.id, 'workspace.cleanup_failed')).toEqual([
      expect.objectContaining({ reason: 'retries_exhausted', keptRun: last.id }),
      {
        reason: 'retries_exhausted',
        keptRun: last.id,
        error: expect.stringContaining(`分支 ${blocked.branch}`),
      },
    ]);
    expect(eventData(t, blocked.id, 'workspace.removed')).toEqual([]);
    check();

    // Free again: removed this time.
    git(t.repoDir, 'worktree', 'remove', '--force', elsewhere);
    await engine.sweepLeftoverWorkspaces();
    expect(kept(t, blocked)).toEqual({ worktree: false, branch: false });
    expect(eventData(t, blocked.id, 'workspace.removed')).toEqual([
      {
        path: blocked.worktreePath,
        branch: blocked.branch,
        reason: 'retries_exhausted',
        keptRun: last.id,
      },
    ]);
    check();

    // Nothing left: calling it again records nothing more.
    const before = counts();
    await engine.sweepLeftoverWorkspaces();
    await engine.sweepLeftoverWorkspaces();
    expect(counts()).toEqual(before);
    check();
  });
});

describe('engine: planning: llm', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Coding split into steps by its own agent, review, then merging without approval. */
  const PLANNED_WORKFLOW = `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 2
    on_agent_error: switch_agent
  max_loops: 3
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
    planning: llm
    instructions: 实现 {{goal}}
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
    on_fail: implement
  - id: merge
    name: 合并
    kind: merge
    on_reject: implement
`;
  /** What a planner reports: one step per title, each writing a file named after it. */
  const plan = (titles: string[]): FakeOutcome => ({
    finalMessage: `拆好了。\n\`\`\`json\n${JSON.stringify({
      tasks: titles.map((title) => ({ title, instructions: `写 ${title}.txt` })),
    })}\n\`\`\``,
  });
  /**
   * The coder: read-only it plans `titles`; otherwise it does the step its prompt names, writing
   * the file the step's instructions say and feature.txt, which the verify command looks for.
   */
  const planner = (titles: string[]): Script => {
    let calls = 0;
    return (ctx) => {
      if (ctx.input.readOnly) return plan(titles);
      calls++;
      const file = /写 (\S+\.txt)/.exec(ctx.input.prompt)?.[1] ?? 'unknown.txt';
      writeFile(join(ctx.input.workdir, file), `step ${calls}\n`);
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done(`写了 ${file}`);
    };
  };
  const implementRounds = (runId: string) =>
    (h as Harness).master.store.listStageRuns(runId).filter((sr) => sr.stageId === 'implement');
  const tasksOf = (stageRunId: string) =>
    (h as Harness).master.store
      .listTasks(stageRunId)
      .map((task) => [task.kind, task.title, task.status]);

  it('plans read-only, then executes, checks and commits each step in order', async () => {
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: { coder: planner(['a', 'b', 'c']), reviewer: () => review() },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const store = h.master.store;

    // One read-only plan, then the three steps, each in a session of its own, then the review.
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['coder', true],
      ['coder', false],
      ['coder', false],
      ['coder', false],
      ['reviewer', false],
    ]);
    const [planCall, ...stepCalls] = h.fake.calls;
    expect(planCall?.prompt).toContain('「任务拆分」Agent');
    expect(planCall?.prompt).toContain('## 阶段要求\n\n实现 添加 feature.txt');
    expect(planCall?.outputSchema).toEqual(PLAN_REPORT_JSON_SCHEMA);
    expect(planCall?.permission).toBe('safe');
    expect(stepCalls[0]?.prompt).toContain('## 当前阶段：编码\n\n实现 添加 feature.txt');
    expect(stepCalls[0]?.prompt).toContain('## 这一步：第 1 步（共 3 步）「a」');
    expect(stepCalls[0]?.prompt).not.toContain('结果：');
    // Each later step reads what the steps before it wrote they did.
    expect(stepCalls[1]?.prompt).toContain(
      '1. a（已完成）\n   结果：写了 a.txt\n2. b ← 这一步\n3. c\n',
    );
    expect(stepCalls[2]?.prompt).toContain(
      '1. a（已完成）\n   结果：写了 a.txt\n2. b（已完成）\n   结果：写了 b.txt\n3. c ← 这一步\n',
    );
    expect(stepCalls[2]?.prompt).toContain('这次只做这一步：\n\n写 c.txt');
    expect(stepCalls.slice(0, 3).map((c) => c.resumeSessionId)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    const [implement] = implementRounds(run.id) as [StageRun];
    expect(tasksOf(implement.id)).toEqual([
      ['plan', '拆分任务', 'passed'],
      ['work', 'a', 'passed'],
      ['work', 'b', 'passed'],
      ['work', 'c', 'passed'],
    ]);
    const [planTask, ...work] = store.listTasks(implement.id) as [Task, ...Task[]];
    expect(eventData(run.id, 'stage.planned')).toEqual([
      { stageId: 'implement', round: 1, taskId: planTask.id, tasks: ['a', 'b', 'c'] },
    ]);

    // The plan runs no verify command and commits nothing; each step does both on its own.
    const checks = store.listChecks(run.id);
    const checksOf = (task: Task) => {
      const ids = new Set(store.listAttempts(task.id).map((a) => a.id));
      return checks.filter((c) => c.attemptId && ids.has(c.attemptId)).map((c) => c.kind);
    };
    expect(checksOf(planTask)).toEqual(['plan']);
    expect(checks.find((c) => c.kind === 'plan')?.detail).toBe(
      '1. a\n\n写 a.txt\n\n2. b\n\n写 b.txt\n\n3. c\n\n写 c.txt',
    );
    expect(planTask.commitSha).toBeNull();
    for (const task of work) expect(checksOf(task)).toEqual(['result', 'command']);

    // One commit per step, in the plan's order, now on the target branch.
    const shas = work.map((task) => task.commitSha as string);
    expect(new Set(shas).size).toBe(3);
    expect(git(h.repoDir, 'rev-parse', `${shas[1]}^`)).toBe(shas[0]);
    expect(git(h.repoDir, 'rev-parse', `${shas[2]}^`)).toBe(shas[1]);
    expect(git(h.repoDir, 'log', '-1', '--format=%B', shas[1] as string)).toContain(
      '编码: 添加 feature.txt\n\n第 2/3 步：b\n\n写了 b.txt',
    );
    for (const file of ['a.txt', 'b.txt', 'c.txt', 'feature.txt']) {
      expect(git(h.repoDir, 'show', `main:${file}`)).toBeTruthy();
    }
  });

  it('retries a plan that does not match the format by on_agent_error, telling what was wrong', async () => {
    const good = planner(['a']);
    let plans = 0;
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        coder: (ctx) =>
          ctx.input.readOnly && ++plans === 1
            ? { finalMessage: '```json\n{"tasks": []}\n```' }
            : good(ctx),
        reviewer: () => review(),
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const store = h.master.store;
    const [implement] = implementRounds(run.id) as [StageRun];
    const [planTask] = store.listTasks(implement.id) as [Task];
    expect(store.listAttempts(planTask.id).map((a) => a.outcome)).toEqual([
      'agent_error',
      'passed',
    ]);
    expect(eventData(run.id, 'task.retry_after_error')).toEqual([
      {
        taskId: planTask.id,
        agentId: 'coder',
        error: expect.stringMatching(/^JSON 结果不符合约定：tasks: /),
        attempt: 1,
        delayMs: 0,
      },
    ]);
    const retried = h.fake.calls.filter((c) => c.readOnly)[1];
    expect(retried?.prompt).toMatch(/## 上一次拆分没有完成\n\nJSON 结果不符合约定：tasks: /);
    expect(
      store
        .listChecks(run.id)
        .filter((c) => c.kind === 'plan')
        .map((c) => c.passed),
    ).toEqual([false, true]);
    expect(tasksOf(implement.id)).toEqual([
      ['plan', '拆分任务', 'passed'],
      ['work', 'a', 'passed'],
    ]);

    // A plan of a single step is the whole stage: prompted and committed as without a plan.
    const [stepCall] = h.fake.calls.filter((c) => c.model === 'coder' && !c.readOnly);
    expect(stepCall?.prompt).toContain('## 当前阶段：编码\n\n实现 添加 feature.txt');
    expect(stepCall?.prompt).not.toContain('## 这一步');
    expect(stepCall?.prompt).not.toContain('整个计划');
    const [, step] = store.listTasks(implement.id) as [Task, Task];
    const message = git(h.repoDir, 'log', '-1', '--format=%B', step.commitSha as string);
    expect(message.startsWith('编码: 添加 feature.txt\n\n写了 ')).toBe(true);
    expect(message).not.toContain('第 1/1 步');
  });

  it('creates no task from a plan that does not match the format', async () => {
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        coder: (ctx) => (ctx.input.readOnly ? { finalMessage: '拆不了' } : done()),
        reviewer: () => review(),
      },
    });
    const run = h.run('添加 feature.txt', blockOnAgentError());
    const blocked = await h.waitStatus(run.id, 'blocked');
    const [implement] = implementRounds(run.id) as [StageRun];
    const [planTask] = h.master.store.listTasks(implement.id) as [Task];
    expect(tasksOf(implement.id)).toEqual([['plan', '拆分任务', 'failed']]);
    expect(blocked.blocked).toEqual({
      kind: 'agent_error',
      message: 'Agent coder 运行出错：没有找到约定格式的 JSON 结果',
      taskId: planTask.id,
    });
    expect(eventData(run.id, 'stage.planned')).toEqual([]);

    // A human retries: planned again, told what was wrong.
    h.scripts.coder = planner(['a', 'b']);
    await h.master.engine.retry(run.id);
    await h.waitStatus(run.id, 'completed');
    expect(tasksOf(implement.id)).toEqual([
      ['plan', '拆分任务', 'passed'],
      ['work', 'a', 'passed'],
      ['work', 'b', 'passed'],
    ]);
    expect(h.fake.calls.filter((c) => c.readOnly)[1]?.prompt).toContain(
      '## 上一次拆分没有完成\n\n没有找到约定格式的 JSON 结果',
    );
  });

  it.each([
    ['stops', 'stopped'],
    ['crashes', 'interrupted'],
  ])(
    'plans again when the Master %s in the middle of planning, creating no task twice',
    async (how, status) => {
      const first = await harness({
        workflow: PLANNED_WORKFLOW,
        scripts: {
          coder: async (ctx) => {
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
            return plan(['never']);
          },
        },
      });
      const run = first.run();
      await waitFor(() => first.fake.calls.length === 1, 'the plan to start');
      // A crash leaves the database saying "running" when the next Master opens it.
      if (how === 'stops') await first.close();

      h = await harness({
        home: first.home,
        repoDir: first.repoDir,
        workflow: PLANNED_WORKFLOW,
        scripts: { coder: planner(['a', 'b']), reviewer: () => review() },
      });
      await h.waitStatus(run.id, 'completed');
      const [implement] = implementRounds(run.id) as [StageRun];
      expect(tasksOf(implement.id)).toEqual([
        ['plan', '拆分任务', 'passed'],
        ['work', 'a', 'passed'],
        ['work', 'b', 'passed'],
      ]);
      const [planTask] = h.master.store.listTasks(implement.id) as [Task];
      expect(h.master.store.listAttempts(planTask.id).map((a) => a.status)).toEqual([
        status,
        'completed',
      ]);
      expect(eventData(run.id, 'stage.planned')).toHaveLength(1);
    },
  );

  it('plans every round anew after the review sends the work back, with the review', async () => {
    let reviews = 0;
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        coder: planner(['a', 'b']),
        reviewer: () =>
          ++reviews === 1 ? review([{ severity: 'must', description: '少了 d.txt' }]) : review(),
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const rounds = implementRounds(run.id);
    expect(rounds.map((sr) => sr.round)).toEqual([1, 2]);
    for (const sr of rounds) {
      expect(tasksOf(sr.id)).toEqual([
        ['plan', '拆分任务', 'passed'],
        ['work', 'a', 'passed'],
        ['work', 'b', 'passed'],
      ]);
    }
    expect(eventData(run.id, 'stage.planned').map((d) => d.round)).toEqual([1, 2]);
    const plans = h.fake.calls.filter((c) => c.readOnly);
    expect(plans).toHaveLength(2);
    expect(plans[0]?.prompt).not.toContain('## 上一轮被打回的原因');
    expect(plans[0]?.prompt).not.toContain('## 上一轮的计划');
    expect(plans[1]?.prompt).toContain('## 上一轮被打回的原因');
    expect(plans[1]?.prompt).toContain('少了 d.txt');
    // The new plan reads the previous one step by step, with what came of each, and is asked to
    // list only the changes: the commits of the round before are still there.
    expect(plans[1]?.prompt).toContain(
      '## 上一轮的计划（第 1 轮）\n\n这个阶段上一轮的计划共 2 步，下面是每一步的说明、是否通过，以及做完后写的 summary（「结果」）。通过的步骤都已经提交，它们的改动都还在工作目录里',
    );
    expect(plans[1]?.prompt).toContain(
      '### 第 1 步：a（已通过）\n\n写 a.txt\n\n结果：写了 a.txt\n\n### 第 2 步：b（已通过）\n\n写 b.txt\n\n结果：写了 b.txt\n\n这一轮只列出这次需要做的修改步骤',
    );
    expect(plans[1]?.prompt).toContain('已经通过、和打回原因无关的步骤不要重做，也不要再列进计划');
    // Each step of the new round gets the review too.
    const steps = h.fake.calls.filter((c) => c.model === 'coder' && !c.readOnly);
    expect(steps).toHaveLength(4);
    for (const call of steps.slice(0, 2)) expect(call.prompt).not.toContain('少了 d.txt');
    for (const call of steps.slice(2)) expect(call.prompt).toContain('少了 d.txt');
  });

  it('gives every plan after a rejected approval the previous plan, a single step too, still prompting and committing a single step as no plan', async () => {
    let plans = 0;
    let works = 0;
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        coder: (ctx) => {
          if (ctx.input.readOnly) {
            plans++;
            // The second round's first plan is not in the format, so it is planned twice.
            if (plans === 2) return { finalMessage: '```json\n{"tasks": []}\n```' };
            return plan(plans === 1 ? ['a'] : ['fix']);
          }
          works++;
          // The first execution fails the verify command; its summary is not the step's.
          writeFile(join(ctx.input.workdir, 'feature.txt'), works === 1 ? 'wrong\n' : 'ok\n');
          writeFile(join(ctx.input.workdir, `work-${works}.txt`), 'done\n');
          return done(['第一次没写对', '写好了 feature.txt', '改好了'][works - 1]);
        },
        reviewer: () => review(),
      },
    });
    const run = h.run('添加 feature.txt', { stages: { merge: { gate: true } } });
    await h.waitStatus(run.id, 'waiting_approval');
    h.master.engine.reject(run.id, '文件名要改成 feature.md');
    await waitFor(() => h?.master.store.countStageRounds(run.id, 'merge') === 2, 'second merge');
    await h.waitStatus(run.id, 'waiting_approval');
    h.master.engine.approve(run.id);
    await h.waitStatus(run.id, 'completed');
    const store = h.master.store;

    const rounds = implementRounds(run.id);
    expect(rounds.map((sr) => tasksOf(sr.id))).toEqual([
      [
        ['plan', '拆分任务', 'passed'],
        ['work', 'a', 'passed'],
      ],
      [
        ['plan', '拆分任务', 'passed'],
        ['work', 'fix', 'passed'],
      ],
    ]);
    const planCalls = h.fake.calls.filter((c) => c.readOnly);
    expect(planCalls).toHaveLength(3);
    expect(planCalls[0]?.prompt).not.toContain('## 上一轮的计划');
    // Both plans of the second round, the retry after the bad format too: the previous plan of a
    // single step, with the summary of the execution that passed.
    for (const call of planCalls.slice(1)) {
      expect(call.prompt).toContain('审批被驳回');
      expect(call.prompt).toContain('文件名要改成 feature.md');
      expect(call.prompt).toContain('## 上一轮的计划（第 1 轮）\n\n这个阶段上一轮的计划共 1 步');
      expect(call.prompt).toContain(
        '### 第 1 步：a（已通过）\n\n写 a.txt\n\n结果：写好了 feature.txt\n\n这一轮只列出这次需要做的修改步骤',
      );
      expect(call.prompt).not.toContain('第一次没写对');
    }
    expect(planCalls[2]?.prompt).toContain('## 上一次拆分没有完成');

    // A plan of a single step is the whole stage, in every round: prompted and committed as
    // without a plan.
    const workCalls = h.fake.calls.filter((c) => c.model === 'coder' && !c.readOnly);
    expect(workCalls).toHaveLength(3);
    for (const call of workCalls) {
      expect(call.prompt).not.toContain('## 这一步');
      expect(call.prompt).not.toContain('整个计划');
    }
    const messages = rounds.map((sr) => {
      const work = store.listTasks(sr.id).find((task) => task.kind === 'work') as Task;
      return git(h?.repoDir as string, 'log', '-1', '--format=%B', work.commitSha as string);
    });
    expect(messages[0]?.startsWith('编码: 添加 feature.txt\n\n写好了 feature.txt\n')).toBe(true);
    expect(messages[1]?.startsWith('编码（第 2 轮）: 添加 feature.txt\n\n改好了\n')).toBe(true);
    for (const message of messages) expect(message).not.toMatch(/第 \d+\/\d+ 步/);
  });

  it('writes the steps, their summaries and the previous plan in English', async () => {
    const english = PLANNED_WORKFLOW.replace('name: 测试流程', 'name: Test flow')
      .replace('name: 编码', 'name: Coding')
      .replace('name: 评审', 'name: Review')
      .replace('name: 合并', 'name: Merge')
      .replace('实现 {{goal}}', 'Implement {{goal}}');
    const json = (value: unknown) => ({
      finalMessage: `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``,
    });
    let plans = 0;
    let reviews = 0;
    try {
      h = await harness({
        config: 'language: en\n',
        workflow: english,
        scripts: {
          coder: (ctx) => {
            if (ctx.input.readOnly) {
              const titles = ++plans === 1 ? ['api', 'docs'] : ['fix'];
              return json({
                tasks: titles.map((title) => ({ title, instructions: `Write ${title}.txt` })),
              });
            }
            const file = /Write (\S+\.txt)/.exec(ctx.input.prompt)?.[1] ?? 'all.txt';
            writeFile(join(ctx.input.workdir, file), 'step\n');
            writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
            return json({ status: 'done', summary: `Wrote ${file}` });
          },
          reviewer: () =>
            ++reviews === 1
              ? json({
                  summary: 'Not yet',
                  issues: [{ severity: 'must', description: 'docs.txt needs a heading' }],
                })
              : json({ summary: 'Fine', issues: [] }),
        },
      });
      const run = h.run('Add feature.txt');
      await h.waitStatus(run.id, 'completed');

      const coder = h.fake.calls.filter((c) => c.model === 'coder');
      for (const call of coder) expect(call.prompt).not.toMatch(/\p{Script=Han}/u);
      const planCalls = coder.filter((c) => c.readOnly);
      const workCalls = coder.filter((c) => !c.readOnly);
      expect(planCalls).toHaveLength(2);
      expect(workCalls).toHaveLength(3);
      expect(workCalls[1]?.prompt).toContain(
        '1. api (done)\n   Result: Wrote api.txt\n2. docs ← this step\n',
      );
      expect(planCalls[0]?.prompt).not.toContain("## The previous round's plan");
      expect(planCalls[1]?.prompt).toContain('docs.txt needs a heading');
      expect(planCalls[1]?.prompt).toContain(
        "## The previous round's plan (round 1)\n\nThis stage's previous round had a plan of 2 steps.",
      );
      expect(planCalls[1]?.prompt).toContain(
        '### Step 1: api (passed)\n\nWrite api.txt\n\nResult: Wrote api.txt\n\n### Step 2: docs (passed)\n\nWrite docs.txt\n\nResult: Wrote docs.txt\n\nIn this round, list only the steps of the changes needed now',
      );
      // The second round's plan of a single step: no step, as without a plan.
      expect(workCalls[2]?.prompt).not.toContain('## This step');
      const [, second] = implementRounds(run.id) as [StageRun, StageRun];
      const fix = h.master.store.listTasks(second.id).find((task) => task.kind === 'work') as Task;
      const message = git(h.repoDir, 'log', '-1', '--format=%B', fix.commitSha as string);
      expect(message.startsWith('Coding (round 2): Add feature.txt\n\nWrote all.txt\n')).toBe(true);
      expect(message).not.toContain('Step 1/1');
    } finally {
      setLang('zh');
    }
  });

  /**
   * The coder: read-only it plans `titles`, otherwise it writes feature.txt, wrong in the
   * executions numbered in `wrong` (from 1, the plan not counted), so the verify command sends
   * them back.
   */
  const failing = (titles: string[], wrong: (n: number) => boolean): Script => {
    let calls = 0;
    return (ctx) => {
      if (ctx.input.readOnly) return plan(titles);
      calls++;
      writeFile(join(ctx.input.workdir, 'feature.txt'), wrong(calls) ? 'wrong\n' : 'ok\n');
      return done();
    };
  };

  it("gives the scout each step's own rework, and the plan's apart", async () => {
    const steps = failing(['a', 'b'], (n) => n === 2);
    let plans = 0;
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        // The first plan is not in the format, so the plan is executed twice.
        coder: (ctx) =>
          ctx.input.readOnly && ++plans === 1
            ? { finalMessage: '```json\n{"tasks": []}\n```' }
            : steps(ctx),
        reviewer: () => review(),
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');

    const text = runDigest(h.master.store, h.repo.id, 1);
    const lines = text.split('\n');
    const at = lines.indexOf('  编码第 1 轮：拆成 2 步');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at, at + 3)).toEqual([
      '  编码第 1 轮：拆成 2 步',
      '    编码第 1 轮的拆分：执行 2 次，返工原因：Agent 出错 ×1',
      '    第 2/2 步「b」：执行 2 次，返工原因：`grep -q ok feature.txt` 未通过 ×1',
    ]);
    // The first step passed at once; the round's executions are not counted together.
    expect(text).not.toContain('第 1/2 步');
    expect(text).not.toContain('编码第 1 轮：执行');
    // A round of the review, not split, as before.
    expect(text).not.toContain('评审第 1 轮');
  });

  it('tells the scout which step failed and which the Run never reached', async () => {
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: { coder: failing(['a', 'b', 'c'], (n) => n > 1), reviewer: () => review() },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'failed');

    const lines = runDigest(h.master.store, h.repo.id, 1).split('\n');
    const at = lines.indexOf('  编码第 1 轮：拆成 3 步');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1)).toEqual([
      '    第 2/3 步「b」：执行 3 次，返工原因：`grep -q ok feature.txt` 未通过 ×3',
      '    第 2/3 步「b」：失败',
      '    第 3/3 步「c」：Run 结束时还没执行到',
    ]);
  });

  it('tells the scout which step a cancel stopped in the middle of', async () => {
    const steps = planner(['a', 'b', 'c']);
    let executions = 0;
    h = await harness({
      workflow: PLANNED_WORKFLOW,
      scripts: {
        // The second step runs until the Run is cancelled.
        coder: async (ctx) => {
          if (!ctx.input.readOnly && ++executions === 2) {
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
            return done();
          }
          return steps(ctx);
        },
        reviewer: () => review(),
      },
    });
    const run = h.run();
    await waitFor(() => executions === 2, 'second step to start');
    await h.master.engine.cancel(run.id);

    const [implement] = implementRounds(run.id) as [StageRun];
    expect(tasksOf(implement.id)).toEqual([
      ['plan', '拆分任务', 'passed'],
      ['work', 'a', 'passed'],
      ['work', 'b', 'cancelled'],
      ['work', 'c', 'cancelled'],
    ]);
    const lines = runDigest(h.master.store, h.repo.id, 1).split('\n');
    const at = lines.indexOf('  编码第 1 轮：拆成 3 步');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      '    第 2/3 步「b」：Run 结束时还没做完',
      '    第 3/3 步「c」：Run 结束时还没执行到',
    ]);
  });

  it('writes the steps in the digest in English', async () => {
    const english = PLANNED_WORKFLOW.replace('name: 测试流程', 'name: Test flow')
      .replace('name: 编码', 'name: Coding')
      .replace('name: 评审', 'name: Review')
      .replace('name: 合并', 'name: Merge')
      .replace('实现 {{goal}}', 'Implement {{goal}}');
    // Before the Run, so that the error the Run ends with is in English too.
    setLang('en');
    try {
      h = await harness({
        workflow: english,
        scripts: {
          coder: failing(['a', 'b', 'c'], (n) => n === 2 || n > 3),
          reviewer: () => review(),
        },
      });
      const run = h.run('Add feature.txt');
      await h.waitStatus(run.id, 'failed');

      const text = runDigest(h.master.store, h.repo.id, 1);
      const lines = text.split('\n');
      const at = lines.indexOf('  Coding round 1: split into 3 steps');
      expect(at).toBeGreaterThan(0);
      expect(lines.slice(at + 1)).toEqual([
        '    Step 2/3 "b": 2 executions, reworked because of: `grep -q ok feature.txt` failed ×1',
        '    Step 3/3 "c": 3 executions, reworked because of: `grep -q ok feature.txt` failed ×3',
        '    Step 3/3 "c": failed',
      ]);
      expect(text).not.toMatch(/\p{Script=Han}/u);
    } finally {
      setLang('zh');
    }
  });

  it('switches a plan whose agent cannot run read-only to one that can; the steps keep the stage agent', async () => {
    const scripts: Record<string, Script> = {
      coder: planner(['a']),
      coder2: planner(['x']),
      reviewer: () => review(),
    };
    const fake = new FakeAdapter((ctx) => (scripts[ctx.input.model] as Script)(ctx));
    // A CLI that cannot run an agent read-only.
    const writeOnly: AgentAdapter = { cli: 'fake-rw', start: (input) => fake.start(input) };
    const agents = (coderCli: string) => `
agents:
  coder: { cli: ${coderCli}, model: coder }
  coder2: { cli: fake, model: coder2 }
  reviewer: { cli: fake, model: reviewer }
`;
    h = await harness({
      agents: agents('fake'),
      workflow: PLANNED_WORKFLOW,
      scripts,
      master: { adapters: [fake, writeOnly] },
    });
    h.master.engine.setWorking(false);
    const run = h.run();
    // Before the Run starts, the coder moves to a CLI that cannot run read-only.
    writeFile(join(h.home, 'agents.yaml'), agents('fake-rw'));
    h.master.configWatcher.reload();
    h.master.engine.setWorking(true);
    await h.waitStatus(run.id, 'completed');
    expect(fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['coder2', true],
      ['coder', false],
      ['reviewer', false],
    ]);
    expect(eventData(run.id, 'task.agent_switched')).toEqual([
      {
        taskId: expect.any(String),
        from: 'coder',
        to: 'coder2',
        reason: 'unavailable',
        unavailable: 'read_only_unsupported',
        error: '拆分任务要以只读方式运行，Agent coder 的 CLI fake-rw 不支持',
      },
    ]);
    const [implement] = implementRounds(run.id) as [StageRun];
    expect(
      h.master.store.listTasks(implement.id).map((task) => [task.kind, task.title, task.agentId]),
    ).toEqual([
      ['plan', '拆分任务', 'coder2'],
      ['work', 'x', 'coder'],
    ]);
  });
});

describe('engine: planning: auto', () => {
  /** `yaml` whose coding stage has `planning: <planning>`. */
  const withPlanning = (yaml: string, planning: 'auto' | 'single') => {
    const changed = yaml.replace(
      '    kind: agent\n    agent: coder\n',
      `    kind: agent\n    agent: coder\n    planning: ${planning}\n`,
    );
    expect(changed).not.toBe(yaml);
    return changed;
  };
  /**
   * The coder: read-only it plans `titles`; otherwise it writes the file its step names (if any)
   * and feature.txt, which the verify command looks for, different every time.
   */
  const coder = (titles: string[]): Script => {
    let calls = 0;
    return (ctx) => {
      if (ctx.input.readOnly) {
        const tasks = titles.map((title) => ({ title, instructions: `写 ${title}.txt` }));
        return { finalMessage: `\`\`\`json\n${JSON.stringify({ tasks })}\n\`\`\`` };
      }
      calls++;
      const file = /写 (\S+\.txt)/.exec(ctx.input.prompt)?.[1];
      if (file) writeFile(join(ctx.input.workdir, file), `step ${calls}\n`);
      writeFile(join(ctx.input.workdir, 'feature.txt'), `ok ${calls}\n`);
      return done(file ? `写了 ${file}` : '写了 feature.txt');
    };
  };
  const implementTasks = (t: Harness, runId: string) =>
    t.master.store
      .listStageRuns(runId)
      .filter((sr) => sr.stageId === 'implement')
      .map((sr) => t.master.store.listTasks(sr.id).map((task) => [task.kind, task.title]));

  it('splits the coding of a requirement sized L every round, then does the steps in order', async () => {
    let reviews = 0;
    h = await harness({
      agents: ASSESS_AGENTS_YAML,
      workflow: withPlanning(ASSESS_WORKFLOW_YAML, 'auto'),
      scripts: {
        assessor: () => assessment('go', { size: 'L', difficulty: 'high' }),
        coder: coder(['a', 'b']),
        // Sends the first round back: the next round is split again.
        reviewer: () =>
          ++reviews === 1 ? review([{ severity: 'must', description: '补上 c' }]) : review(),
      },
    });
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    // The difficulty is kept with the size in the Run's discussion.
    expect(completed.discussion).toMatchObject([
      { role: 'assessor', verdict: 'go', size: 'L', difficulty: 'high' },
    ]);
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['assessor', true],
      ['coder', true],
      ['coder', false],
      ['coder', false],
      ['reviewer', false],
      ['coder', true],
      ['coder', false],
      ['coder', false],
      ['reviewer', false],
    ]);
    const round = [
      ['plan', '拆分任务'],
      ['work', 'a'],
      ['work', 'b'],
    ];
    expect(implementTasks(h, run.id)).toEqual([round, round]);
    const [, , second] = h.master.store.listTasks(
      h.master.store.listStageRuns(run.id).find((sr) => sr.stageId === 'implement')?.id ?? '',
    ) as [Task, Task, Task];
    expect(git(h.repoDir, 'log', '-1', '--format=%B', second.commitSha as string)).toContain(
      '编码: 添加 feature.txt\n\n第 2/2 步：b\n\n写了 b.txt',
    );
  });

  it.each([
    ['S', 'S'],
    ['M', 'M'],
    ['no', undefined],
  ] as const)(
    'does the coding of a requirement with %s size as one task, just as planning: single',
    async (_name, size) => {
      /** What the coder was prompted and committed with the coding stage planning so. */
      const codingOf = async (planning: 'auto' | 'single') => {
        const t = await harness({
          agents: ASSESS_AGENTS_YAML,
          workflow: withPlanning(ASSESS_WORKFLOW_YAML, planning),
          scripts: {
            assessor: () => assessment('go', size ? { size } : {}),
            coder: coder(['a', 'b']),
            reviewer: () => review(),
          },
        });
        h = t;
        const run = t.run();
        const completed = await t.waitStatus(run.id, 'completed');
        expect(completed.discussion).toHaveLength(1);
        expect((completed.discussion[0] as { size?: string }).size).toBe(size);
        expect(t.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
          ['assessor', true],
          ['coder', false],
          ['reviewer', false],
        ]);
        expect(implementTasks(t, run.id)).toEqual([[['work', '编码']]]);
        const [task] = t.master.store.listTasks(
          t.master.store.listStageRuns(run.id).find((sr) => sr.stageId === 'implement')?.id ?? '',
        ) as [Task];
        // The Run's id is all that may differ.
        const coded = {
          prompt: t.fake.calls[1]?.prompt.replaceAll(run.id, '<run>'),
          message: git(t.repoDir, 'log', '-1', '--format=%B', task.commitSha as string).replaceAll(
            run.id,
            '<run>',
          ),
        };
        await t.close();
        h = undefined;
        return coded;
      };
      const auto = await codingOf('auto');
      const single = await codingOf('single');
      expect(auto.message.startsWith('编码: 添加 feature.txt\n\n写了 feature.txt')).toBe(true);
      expect(auto).toEqual(single);
    },
  );

  it('does the coding as one task in a template without an assessment', async () => {
    h = await harness({
      workflow: withPlanning(TEST_WORKFLOW_YAML, 'auto'),
      scripts: { coder: coder(['a', 'b']), reviewer: () => review() },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['coder', false],
      ['reviewer', false],
    ]);
    expect(implementTasks(h, run.id)).toEqual([[['work', '编码']]]);
  });
});

describe('engine: agent_candidates', () => {
  const eventData = (runId: string, type: string) =>
    (h as Harness).master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /**
   * Candidates of each tier, the higher the costlier, and `outsider`: high tier and low cost, so
   * the first an agent of any tier would be switched to among all agents, but no candidate.
   */
  const AGENTS = `
agents:
  assessor: { cli: fake, model: assessor, tier: high }
  big: { cli: fake, model: big, tier: high, cost: high }
  middle: { cli: fake, model: middle, tier: mid, cost: mid }
  small: { cli: fake, model: small, tier: low, cost: low }
  outsider: { cli: fake, model: outsider, tier: high, cost: low }
  reviewer: { cli: fake, model: reviewer }
`;
  const CANDIDATES = ['big', 'middle', 'small'];
  /** Assessment, then coding by one of `candidates`, review and merge (no approval). */
  const withCandidates = (yaml: string, candidates: string[], more = '') => {
    const changed = yaml.replace(
      '    agent: coder\n',
      `    agent_candidates: [${candidates.join(', ')}]\n${more}`,
    );
    expect(changed).not.toBe(yaml);
    return changed;
  };
  const WORKFLOW = withCandidates(ASSESS_WORKFLOW_YAML, CANDIDATES);
  /** A coder that plans `titles` read-only, otherwise writes feature.txt (and its step's file). */
  const coding =
    (titles: string[] = []): Script =>
    (ctx) => {
      if (ctx.input.readOnly) {
        const tasks = titles.map((title) => ({ title, instructions: `写 ${title}.txt` }));
        return { finalMessage: `\`\`\`json\n${JSON.stringify({ tasks })}\n\`\`\`` };
      }
      const file = /写 (\S+\.txt)/.exec(ctx.input.prompt)?.[1];
      if (file) writeFile(join(ctx.input.workdir, file), `${ctx.input.model}\n`);
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done(`${ctx.input.model} 写了 feature.txt`);
    };
  const failing =
    (error: string): Script =>
    () => ({ status: 'failed', error });
  /** The assessor going ahead with `difficulty` (none: leaves it out), every agent coding. */
  const scripts = (difficulty?: 'low' | 'mid' | 'high'): Record<string, Script> => ({
    assessor: () => assessment('go', difficulty ? { difficulty } : {}),
    ...Object.fromEntries([...CANDIDATES, 'outsider'].map((id) => [id, coding()])),
    reviewer: () => review(),
  });
  /** The tasks of the Run's coding rounds, in order. */
  const implementTasks = (runId: string) => {
    const store = (h as Harness).master.store;
    return store
      .listStageRuns(runId)
      .filter((sr) => sr.stageId === 'implement')
      .flatMap((sr) => store.listTasks(sr.id));
  };

  it.each([
    ['low', 'small', 'fit'],
    ['mid', 'middle', 'fit'],
    ['high', 'big', 'fit'],
    ['no', 'big', 'first'],
  ] as const)(
    'codes a requirement of %s difficulty with %s (%s)',
    async (level, agentId, reason) => {
      const difficulty = level === 'no' ? undefined : level;
      h = await harness({ agents: AGENTS, workflow: WORKFLOW, scripts: scripts(difficulty) });
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      expect(h.fake.calls.map((c) => c.model)).toEqual(['assessor', agentId, 'reviewer']);
      const [task] = implementTasks(run.id) as [Task];
      expect(task.agentId).toBe(agentId);
      // Only the stage with candidates records its choice.
      expect(eventData(run.id, 'agent.selected')).toEqual([
        {
          stageId: 'implement',
          round: 1,
          taskId: task.id,
          agentId,
          difficulty: difficulty ?? null,
          reason,
          candidates: CANDIDATES,
        },
      ]);
    },
  );

  it('codes with the first candidate in a template without an assessment', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: withCandidates(TEST_WORKFLOW_YAML, ['middle', 'small']),
      scripts: scripts(),
    });
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    expect(h.fake.calls.map((c) => c.model)).toEqual(['middle', 'reviewer']);
    const [task] = implementTasks(run.id) as [Task];
    expect(eventData(run.id, 'agent.selected')).toEqual([
      {
        stageId: 'implement',
        round: 1,
        taskId: task.id,
        agentId: 'middle',
        difficulty: null,
        reason: 'first',
        candidates: ['middle', 'small'],
      },
    ]);
  });

  it('reworks with the chosen agent, and chooses again in every round', async () => {
    let calls = 0;
    let reviews = 0;
    h = await harness({
      agents: AGENTS,
      workflow: WORKFLOW,
      scripts: {
        ...scripts('mid'),
        // The verify command sends its first execution back.
        middle: (ctx) => {
          writeFile(join(ctx.input.workdir, 'feature.txt'), ++calls === 1 ? 'wrong\n' : 'ok\n');
          return done();
        },
        reviewer: () =>
          ++reviews === 1 ? review([{ severity: 'must', description: '再改改' }]) : review(),
      },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => c.model)).toEqual([
      'assessor',
      'middle',
      'middle',
      'reviewer',
      'middle',
      'reviewer',
    ]);
    const [first, second] = implementTasks(run.id) as [Task, Task];
    expect(h.master.store.listAttempts(first.id).map((a) => [a.agentId, a.outcome])).toEqual([
      ['middle', 'rework'],
      ['middle', 'passed'],
    ]);
    expect(eventData(run.id, 'agent.selected').map((d) => [d.round, d.taskId, d.agentId])).toEqual([
      [1, first.id, 'middle'],
      [2, second.id, 'middle'],
    ]);
  });

  it('plans and does the steps with the chosen agent (planning: llm)', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: withCandidates(ASSESS_WORKFLOW_YAML, CANDIDATES, '    planning: llm\n'),
      scripts: { ...scripts('low'), small: coding(['a', 'b']) },
    });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['assessor', true],
      ['small', true],
      ['small', false],
      ['small', false],
      ['reviewer', false],
    ]);
    const tasks = implementTasks(run.id);
    expect(tasks.map((task) => [task.kind, task.title, task.agentId])).toEqual([
      ['plan', '拆分任务', 'small'],
      ['work', 'a', 'small'],
      ['work', 'b', 'small'],
    ]);
    expect(eventData(run.id, 'agent.selected')).toEqual([
      {
        stageId: 'implement',
        round: 1,
        taskId: tasks[0]?.id,
        agentId: 'small',
        difficulty: 'low',
        reason: 'fit',
        candidates: CANDIDATES,
      },
    ]);
  });

  it('gives the steps to the chosen agent also when another candidate took over the plan', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: withCandidates(ASSESS_WORKFLOW_YAML, CANDIDATES, '    planning: llm\n'),
      scripts: {
        ...scripts('low'),
        small: (ctx) => (ctx.input.readOnly ? failing('拆不动')(ctx) : coding()(ctx)),
        middle: coding(['a', 'b']),
      },
    });
    const run = h.run(undefined, { stages: { implement: { escalate: { max_retries: 0 } } } });
    await h.waitStatus(run.id, 'completed');
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true])).toEqual([
      ['assessor', true],
      ['small', true],
      ['middle', true],
      ['small', false],
      ['small', false],
      ['reviewer', false],
    ]);
    expect(eventData(run.id, 'task.agent_switched').map((d) => [d.from, d.to])).toEqual([
      ['small', 'middle'],
    ]);
    expect(implementTasks(run.id).map((task) => [task.kind, task.agentId])).toEqual([
      ['plan', 'middle'],
      ['work', 'small'],
      ['work', 'small'],
    ]);
  });

  it('switches only among the candidates (switch_agent), then ends the Run as failed', async () => {
    h = await harness({
      agents: AGENTS,
      workflow: WORKFLOW,
      scripts: {
        ...scripts('high'),
        ...Object.fromEntries(CANDIDATES.map((id) => [id, failing(`${id} 出错`)])),
      },
    });
    const run = h.run(undefined, { stages: { implement: { escalate: { max_retries: 0 } } } });
    const failed = await h.waitStatus(run.id, 'failed');
    // From big, the same tier or higher first, then the cheaper; outsider, though high and cheap,
    // is no candidate.
    expect(h.fake.calls.map((c) => c.model)).toEqual(['assessor', 'big', 'small', 'middle']);
    expect(eventData(run.id, 'task.agent_switched').map((d) => [d.from, d.to])).toEqual([
      ['big', 'small'],
      ['small', 'middle'],
    ]);
    expect(failed.error).toContain('试过的 Agent（big、small、middle）都出错了');
    expect(failed.error).toContain('on_agent_error: switch_agent');
    expect(eventData(run.id, 'agent.selected').map((d) => [d.agentId, d.reason])).toEqual([
      ['big', 'fit'],
    ]);
  });

  it('gives the round to the first candidate when none can run, and ends the Run', async () => {
    const t = await harness({
      agents: AGENTS,
      workflow: WORKFLOW,
      scripts: {
        ...scripts('low'),
        // The candidates are gone from agents.yaml by the time the coding starts.
        assessor: () => {
          for (const id of CANDIDATES) t.master.config.agents.delete(id);
          return assessment('go', { difficulty: 'low' });
        },
      },
    });
    h = t;
    const run = t.run();
    const failed = await t.waitStatus(run.id, 'failed');
    expect(t.fake.calls.map((c) => c.model)).toEqual(['assessor']);
    const [task] = implementTasks(run.id) as [Task];
    expect(eventData(run.id, 'agent.selected')).toEqual([
      {
        stageId: 'implement',
        round: 1,
        taskId: task.id,
        agentId: 'big',
        difficulty: 'low',
        reason: 'unavailable',
        candidates: CANDIDATES,
      },
    ]);
    // outsider could run, but is no candidate.
    expect(eventData(run.id, 'task.agent_switched')).toEqual([]);
    expect(failed.error).toContain('Agent big 不存在、未启用或没有对应的 Adapter');
    expect(failed.error).toContain('没有别的可用 Agent 能接手');
  });
});

describe('engine: deliver: pr — the merge stage waits for a pull request', () => {
  /** Coding → merge without approval. */
  const WORKFLOW = `
id: dev
name: 测试流程
stages:
  - id: implement
    name: 编码
    kind: agent
    agent: coder
  - id: merge
    name: 合并
    kind: merge
`;
  const config = (repo: string) => `
github:
  repos:
    demo:
      template: dev
${repo}`;
  const PR_CONFIG = config('      push: true\n      deliver: pr\n');
  const URL = 'https://github.com/me/demo/pull/7';
  let gh: FakeGitHub;

  const start = async (cfg = PR_CONFIG, reuse?: Harness, workflow = WORKFLOW) => {
    gh = new FakeGitHub();
    h = await harness({
      config: cfg,
      github: gh,
      workflow,
      ...(reuse ? { home: reuse.home, repoDir: reuse.repoDir } : {}),
    });
    return h;
  };
  const eventData = (t: Harness, runId: string, type: string) =>
    t.master.store
      .listEvents(runId)
      .filter((e) => e.type === type)
      .map((e) => e.data);
  /** Waiting for its pull request, and done with what follows: no Run executes any more. */
  const waitingForPr = async (t: Harness, runId: string) => {
    const run = await t.waitStatus(runId, 'blocked');
    await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the execution slot');
    return run;
  };
  const REVIEW_FEEDBACK = `PR #7 需要返工：${URL}\n\n评审要求修改：\n@alice 要求修改：\n> 把函数名改成 addFeature`;
  /** What the bridge found on the pull request's head (`judgePullRequest`): a review by default. */
  const reworkOf = (
    run: Pick<Run, 'headCommit'>,
    extra: Partial<Parameters<Harness['master']['engine']['pullRequestNeedsRework']>[2]> = {},
  ) => ({
    head: run.headCommit as string,
    kinds: ['review'] as PrReworkKind[],
    reviewers: ['alice'],
    checks: [] as { name: string; url: string | null }[],
    feedback: REVIEW_FEEDBACK,
    ...extra,
  });
  /** Waiting for its pull request, with PR #7 opened for it. */
  const withPullRequest = async (t: Harness, runId: string) => {
    const run = await waitingForPr(t, runId);
    expect(t.master.engine.recordPullRequest(run, { number: 7, url: URL })).toBe('opened');
    return t.master.store.getRun(run.id);
  };
  /** Waiting for its pull request for the `times`th time, after reworks sent it back. */
  const waitingAgain = async (t: Harness, runId: string, times = 2) => {
    await waitFor(
      () => eventData(t, runId, 'merge.pr_pending').length >= times,
      'the Run to wait for its pull request again',
    );
    return waitingForPr(t, runId);
  };

  it('does not merge into the local target branch; the Run waits for its pull request', async () => {
    const t = await start();
    const main = git(t.repoDir, 'rev-parse', 'main');
    const run = await waitingForPr(t, t.run().id);
    const { store } = t.master;

    expect(run.blocked).toMatchObject({ kind: 'pr_open', stageRunId: run.currentStageRunId });
    expect(run.blocked?.message).toContain('deliver: pr');
    expect(run.pr).toBeNull();
    // The work is accepted on the Run's branch, but the target branch has not moved.
    const head = git(run.worktreePath as string, 'rev-parse', 'HEAD');
    expect(run.headCommit).toBe(head);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(main);
    expect(existsSync(join(t.repoDir, 'feature.txt'))).toBe(false);
    expect(eventData(t, run.id, 'merge.done')).toEqual([]);
    expect(eventData(t, run.id, 'merge.pr_pending')).toEqual([{ target: 'main', head }]);
    expect(store.getStageRun(run.currentStageRunId as string).status).toBe('executing');
    expect(store.listChecks(run.id).filter((c) => c.kind === 'merge')).toEqual([]);
    // Nothing went to GitHub: pushing the branch and opening the pull request is the bridge's.
    expect(gh.pushes).toEqual([]);
    // It is how the delivery goes, not a breakdown: nobody is notified.
    const blocked = store.listEvents(run.id).filter((e) => e.type === 'run.blocked');
    expect(blocked.map((e) => noticeFor(e, run.goal))).toEqual([null]);
  });

  it('still waits after a restart, without merging again', async () => {
    const first = await start();
    const run = await waitingForPr(first, first.run().id);
    await first.close();
    h = undefined;

    const t = await start(PR_CONFIG, first);
    t.master.engine.kick();
    await new Promise((r) => setTimeout(r, 100));
    const after = t.master.store.getRun(run.id);
    expect(after.status).toBe('blocked');
    expect(after.blocked).toEqual(run.blocked);
    expect(t.master.engine.activeRunIds).toEqual([]);
    expect(eventData(t, run.id, 'merge.pr_pending')).toHaveLength(1);
    expect(eventData(t, run.id, 'run.recovered')).toEqual([]);
    expect(t.master.store.getStageRun(run.currentStageRunId as string).status).toBe('executing');
  });

  it('records the pull request, and completes once it is merged on GitHub', async () => {
    const t = await start();
    const { engine, store } = t.master;
    const run = await waitingForPr(t, t.run().id);

    expect(engine.recordPullRequest(run, { number: 7, url: URL })).toBe('opened');
    expect(store.getRun(run.id).pr).toEqual({ number: 7, url: URL });
    // Found again after a restart: recorded once.
    expect(engine.recordPullRequest(run, { number: 7, url: URL })).toBe('unchanged');
    expect(eventData(t, run.id, 'github.pr_opened')).toEqual([
      { number: 7, url: URL, head: run.branch, base: 'main' },
    ]);
    expect(eventData(t, run.id, 'github.pr_updated')).toEqual([]);
    expect(store.getRun(run.id).status).toBe('blocked');

    // Squashed on GitHub and pulled back: the Run's own commits are not in main.
    git(t.repoDir, 'merge', '-q', '--squash', run.branch as string);
    git(t.repoDir, 'commit', '-q', '-m', 'squashed PR #7');
    const squash = git(t.repoDir, 'rev-parse', 'main');
    expect(engine.pullRequestMerged(run, { number: 7, url: URL, mergeCommit: squash })).toBe(true);
    const completed = await t.waitStatus(run.id, 'completed');

    expect(completed.pr).toEqual({ number: 7, url: URL });
    expect(eventData(t, run.id, 'github.pr_merged')).toEqual([
      { number: 7, url: URL, mergeCommit: squash },
    ]);
    expect(eventData(t, run.id, 'merge.done')).toEqual([
      { target: 'main', head: run.headCommit, pr: { number: 7, url: URL, mergeCommit: squash } },
    ]);
    const merge = store.listChecks(run.id).filter((c) => c.kind === 'merge');
    expect(merge.map((c) => [c.name, c.passed])).toEqual([['通过 PR #7 合并到 main', true]]);
    expect(store.getStageRun(run.currentStageRunId as string).status).toBe('passed');
    // The work is in main by the squash: the worktree and branch are removed.
    expect(existsSync(run.worktreePath as string)).toBe(false);
    expect(git(t.repoDir, 'branch', '--list', run.branch as string)).toBe('');
    // Handled once: the Run no longer waits for its pull request.
    expect(engine.pullRequestMerged(run, { number: 7, url: URL, mergeCommit: squash })).toBe(false);
    expect(engine.pullRequestClosed(run, { number: 7, url: URL })).toBe(false);
    expect(engine.pullRequestNeedsRework(run, { number: 7, url: URL }, reworkOf(run))).toBe(false);
    expect(eventData(t, run.id, 'merge.done')).toHaveLength(1);
    expect(eventData(t, run.id, 'github.pr_rework')).toEqual([]);
  });

  it('ends the Run as failed when the pull request is closed without being merged', async () => {
    const t = await start();
    const { engine, store } = t.master;
    const main = git(t.repoDir, 'rev-parse', 'main');
    const run = await waitingForPr(t, t.run().id);
    engine.recordPullRequest(run, { number: 7, url: URL });

    expect(engine.pullRequestClosed(run, { number: 7, url: URL })).toBe(true);
    const failed = store.getRun(run.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('PR #7 没有合并就被关掉了');
    expect(failed.error).toContain('工作目录和分支已保留');
    expect(eventData(t, run.id, 'github.pr_closed')).toEqual([{ number: 7, url: URL }]);
    expect(eventData(t, run.id, 'merge.done')).toEqual([]);
    const merge = store.listChecks(run.id).filter((c) => c.kind === 'merge');
    expect(merge.map((c) => c.passed)).toEqual([false]);
    // Kept for inspection; main never moved.
    expect(existsSync(run.worktreePath as string)).toBe(true);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(main);
    // A human hears of it, as of any failed Run.
    const status = store
      .listEvents(run.id)
      .filter((e) => e.type === 'run.status')
      .at(-1);
    expect(status && noticeFor(status, run.goal)?.kind).toBe('failed');
    expect(engine.pullRequestMerged(run, { number: 7, url: URL, mergeCommit: main })).toBe(false);
  });

  it('refuses a retry: the pull request is merged or closed on GitHub', async () => {
    const t = await start();
    const run = await waitingForPr(t, t.run().id);
    await expect(t.master.engine.retry(run.id)).rejects.toThrow(InvalidStateError);
    await expect(t.master.engine.retry(run.id, { agentId: 'coder2' })).rejects.toThrow(
      '在等 GitHub 上的 PR 合并',
    );
    expect(t.master.store.getRun(run.id)).toMatchObject({
      status: 'blocked',
      blocked: run.blocked,
    });
  });

  it('changes nothing for a Run that no longer waits on the pull request seen', async () => {
    const t = await start();
    const { engine, store } = t.master;
    const run = await waitingForPr(t, t.run().id);
    const before = store.listEvents(run.id).length;
    // Seen before it got there.
    const stale = { id: run.id, blocked: { ...(run.blocked as BlockInfo), stageRunId: 'other' } };
    expect(engine.recordPullRequest(stale, { number: 7, url: URL })).toBe(false);
    expect(engine.pullRequestMerged(stale, { number: 7, url: URL, mergeCommit: null })).toBe(false);
    expect(engine.pullRequestClosed({ id: run.id, blocked: null }, { number: 7, url: URL })).toBe(
      false,
    );
    expect(engine.pullRequestNeedsRework(stale, { number: 7, url: URL }, reworkOf(run))).toBe(
      false,
    );
    // Its pull request is not recorded yet: GitHub's results are not of the Run's.
    expect(engine.pullRequestNeedsRework(run, { number: 7, url: URL }, reworkOf(run))).toBe(false);
    expect(store.listEvents(run.id)).toHaveLength(before);
    expect(store.getRun(run.id).pr).toBeNull();

    // Another pull request than the one recorded, or another head than the Run's.
    engine.recordPullRequest(run, { number: 7, url: URL });
    const recorded = store.listEvents(run.id).length;
    const other = { number: 8, url: 'https://github.com/me/demo/pull/8' };
    expect(engine.pullRequestNeedsRework(run, other, reworkOf(run))).toBe(false);
    const older = reworkOf(run, { head: git(run.worktreePath as string, 'rev-parse', 'HEAD~1') });
    expect(engine.pullRequestNeedsRework(run, { number: 7, url: URL }, older)).toBe(false);
    expect(
      engine.pullRequestNeedsRework(run, { number: 7, url: URL }, reworkOf(run, { kinds: [] })),
    ).toBe(false);
    expect(store.listEvents(run.id)).toHaveLength(recorded);

    // Cancelled meanwhile.
    await engine.cancel(run.id);
    expect(engine.recordPullRequest(run, { number: 7, url: URL })).toBe(false);
    expect(engine.pullRequestMerged(run, { number: 7, url: URL, mergeCommit: null })).toBe(false);
    expect(engine.pullRequestClosed(run, { number: 7, url: URL })).toBe(false);
    expect(engine.pullRequestNeedsRework(run, { number: 7, url: URL }, reworkOf(run))).toBe(false);
    expect(store.getRun(run.id)).toMatchObject({
      status: 'cancelled',
      pr: { number: 7, url: URL },
    });
    expect(eventData(t, run.id, 'github.pr_rework')).toEqual([]);
  });

  it('sends the Run back to coding with what its pull request needs, then updates the same one', async () => {
    const t = await start();
    const { engine, store } = t.master;
    const prompts: string[] = [];
    t.scripts.coder = (ctx) => {
      prompts.push(ctx.input.prompt);
      const content = prompts.length === 1 ? 'ok\n' : 'ok\naddFeature\n';
      writeFile(join(ctx.input.workdir, 'feature.txt'), content);
      return done(`第 ${prompts.length} 轮`);
    };
    const main = git(t.repoDir, 'rev-parse', 'main');
    const run = await withPullRequest(t, t.run().id);
    const first = run.headCommit as string;
    const pr = { number: 7, url: URL };

    expect(engine.pullRequestNeedsRework(run, pr, reworkOf(run))).toBe(true);
    // The merge stage's round did not pass, for what the pull request needs.
    expect(store.getStageRun(run.currentStageRunId as string)).toMatchObject({
      status: 'failed',
      failReason: 'check',
      failFeedback: REVIEW_FEEDBACK,
    });
    expect(eventData(t, run.id, 'github.pr_rework')).toEqual([
      { number: 7, url: URL, head: first, kinds: ['review'], reviewers: ['alice'], checks: [] },
    ]);
    const merge = store.listChecks(run.id).filter((c) => c.kind === 'merge');
    expect(merge.map((c) => [c.name, c.passed, c.detail])).toEqual([
      ['通过 PR #7 合并到 main', false, `PR #7 需要返工：@alice 要求修改\n${URL}`],
    ]);
    // Handled once: the Run no longer waits.
    expect(engine.pullRequestNeedsRework(run, pr, reworkOf(run))).toBe(false);

    const again = await waitingAgain(t, run.id);
    // Back to coding, with the reviewer's words, then through the merge stage again.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(URL);
    expect(prompts[1]).toContain('把函数名改成 addFeature');
    expect(eventData(t, run.id, 'stage.rollback')).toEqual([{ from: 'merge', to: 'implement' }]);
    expect(store.listStageRuns(run.id).map((sr) => [sr.stageId, sr.status])).toEqual([
      ['implement', 'passed'],
      ['merge', 'failed'],
      ['implement', 'passed'],
      ['merge', 'executing'],
    ]);
    // The Run keeps its pull request and waits to push the new commit there.
    expect(again.blocked?.kind).toBe('pr_open');
    expect(again.pr).toEqual(pr);
    expect(again.headCommit).not.toBe(first);
    expect(git(again.worktreePath as string, 'rev-parse', 'HEAD')).toBe(again.headCommit);
    expect(eventData(t, run.id, 'merge.pr_pending')).toEqual([
      { target: 'main', head: first },
      { target: 'main', head: again.headCommit },
    ]);
    // Until then GitHub shows the earlier work: nothing there counts.
    const ci = { kinds: ['ci'] as PrReworkKind[], checks: [{ name: 'build', url: null }] };
    expect(engine.pullRequestNeedsRework(again, pr, reworkOf(again, ci))).toBe(false);

    // Pushed to the same pull request: updated, not opened again.
    expect(engine.recordPullRequest(again, pr)).toBe('updated');
    expect(engine.recordPullRequest(again, pr)).toBe('unchanged');
    expect(eventData(t, run.id, 'github.pr_opened')).toHaveLength(1);
    expect(eventData(t, run.id, 'github.pr_updated')).toEqual([
      { number: 7, url: URL, head: again.headCommit },
    ]);
    expect(store.getRun(run.id).pr).toEqual(pr);
    // What GitHub said of the earlier head no longer counts.
    expect(engine.pullRequestNeedsRework(again, pr, reworkOf(run))).toBe(false);
    expect(eventData(t, run.id, 'github.pr_rework')).toHaveLength(1);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(main);
    // How deliver: pr goes, not a breakdown: neither the rework, the Run leaving its wait for
    // the queue and waiting again, nor the update of the pull request notifies anybody.
    const statuses = eventData(t, run.id, 'run.status').map((d) => d.status);
    expect(statuses.slice(statuses.indexOf('blocked'))).toContain('queued');
    const events = store.listEvents(run.id);
    expect(events.map((e) => noticeFor(e, run.goal)).filter((n) => n !== null)).toEqual([]);
  });

  it('reworks each kind once per head commit, also after a restart', async () => {
    const first = await start();
    const pr = { number: 7, url: URL };
    const run = await withPullRequest(first, first.run().id);
    const head = run.headCommit as string;
    expect(first.master.engine.pullRequestNeedsRework(run, pr, reworkOf(run))).toBe(true);
    // The coder changes nothing this time: the Run delivers the same commit again.
    const again = await waitingAgain(first, run.id);
    expect(again.headCommit).toBe(head);
    expect(first.master.engine.recordPullRequest(again, pr)).toBe('updated');
    await first.close();
    h = undefined;

    const t = await start(PR_CONFIG, first);
    const { engine, store } = t.master;
    const waiting = store.getRun(run.id);
    expect(waiting.blocked?.kind).toBe('pr_open');
    const before = store.listEvents(run.id).length;
    // The same review on the same head: reworked already.
    expect(engine.pullRequestNeedsRework(waiting, pr, reworkOf(waiting))).toBe(false);
    expect(store.listEvents(run.id)).toHaveLength(before);
    expect(store.getRun(run.id)).toMatchObject({ status: 'blocked', blocked: waiting.blocked });

    // A check failing on it is new: only that is reworked.
    const build = { name: 'build', url: 'https://github.com/me/demo/actions/runs/1' };
    const both = reworkOf(waiting, { kinds: ['ci', 'review'], checks: [build] });
    expect(engine.pullRequestNeedsRework(waiting, pr, both)).toBe(true);
    expect(eventData(t, run.id, 'github.pr_rework')).toEqual([
      { number: 7, url: URL, head, kinds: ['review'], reviewers: ['alice'], checks: [] },
      { number: 7, url: URL, head, kinds: ['ci'], reviewers: [], checks: [build] },
    ]);
    const details = store
      .listChecks(run.id)
      .filter((c) => c.kind === 'merge')
      .map((c) => c.detail);
    expect(details).toEqual([
      `PR #7 需要返工：@alice 要求修改\n${URL}`,
      `PR #7 需要返工：CI 检查没通过：build\n${URL}`,
    ]);
    await waitingAgain(t, run.id, 3);
    expect(eventData(t, run.id, 'stage.rollback')).toHaveLength(2);
  });

  /** WORKFLOW that rolls back at most once, then goes by `onExhausted`. */
  const oneLoop = (onExhausted: 'fail' | 'human') =>
    WORKFLOW.replace(
      'stages:\n',
      `defaults:\n  max_loops: 1\n  escalate:\n    on_exhausted: ${onExhausted}\nstages:\n`,
    );

  it('counts reworks toward max_loops, then goes by on_exhausted', async () => {
    for (const onExhausted of ['fail', 'human'] as const) {
      const t = await start(PR_CONFIG, undefined, oneLoop(onExhausted));
      const { engine, store } = t.master;
      const pr = { number: 7, url: URL };
      const run = await withPullRequest(t, t.run().id);
      expect(engine.pullRequestNeedsRework(run, pr, reworkOf(run))).toBe(true);
      const again = await waitingAgain(t, run.id);
      expect(engine.recordPullRequest(again, pr)).toBe('updated');

      const ci = reworkOf(again, {
        kinds: ['ci'],
        checks: [{ name: 'build', url: null }],
        feedback: 'CI 检查没通过：build',
      });
      expect(engine.pullRequestNeedsRework(again, pr, ci)).toBe(true);
      if (onExhausted === 'fail') {
        const failed = await t.waitStatus(run.id, 'failed');
        expect(failed.error).toContain('超过回退上限 1');
        expect(failed.error).toContain('CI 检查没通过：build');
      } else {
        const blocked = await t.waitStatus(run.id, 'blocked');
        expect(blocked.blocked?.kind).toBe('max_loops');
        expect(blocked.blocked?.message).toContain('CI 检查没通过：build');
      }
      // No third round of coding; the Run still has its pull request.
      const rounds = store.listStageRuns(run.id).filter((sr) => sr.stageId === 'implement');
      expect(rounds).toHaveLength(2);
      expect(eventData(t, run.id, 'stage.rollback')).toHaveLength(1);
      expect(store.getRun(run.id).pr).toEqual(pr);
      // Only stopping past max_loops notifies, as with any rollback; the reworks before do not.
      const notices = store.listEvents(run.id).flatMap((e) => noticeFor(e, run.goal) ?? []);
      expect(notices.map((n) => n.kind)).toEqual([onExhausted === 'fail' ? 'failed' : 'blocked']);
      await t.close();
      h = undefined;
    }
  });

  it('on a conflict, goes back to coding, which starts by merging the target branch', async () => {
    const t = await start();
    const { engine, store } = t.master;
    const pr = { number: 7, url: URL };
    const run = await withPullRequest(t, t.run().id);
    // main, pulled from GitHub, got feature.txt with other content meanwhile.
    writeFile(join(t.repoDir, 'feature.txt'), 'from main\n');
    git(t.repoDir, 'add', '-A');
    git(t.repoDir, 'commit', '-q', '-m', 'main adds feature.txt');
    const main = git(t.repoDir, 'rev-parse', 'main');
    const feedback = `PR #7 需要返工：${URL}\n\n与目标分支冲突：PR 和目标分支 \`main\` 有冲突。`;
    const conflict = reworkOf(run, { kinds: ['conflict'], reviewers: [], feedback });

    expect(engine.pullRequestNeedsRework(run, pr, conflict)).toBe(true);
    expect(store.getStageRun(run.currentStageRunId as string)).toMatchObject({
      status: 'failed',
      failReason: 'conflict',
      failFeedback: feedback,
    });
    const again = await waitingAgain(t, run.id);
    // The coding round merged main, the coder resolved the conflict, and the merge commit is
    // what the Run delivers now.
    expect(eventData(t, run.id, 'merge.started')).toEqual([
      {
        taskId: expect.any(String),
        source: 'target',
        target: 'main',
        targetHead: main,
        files: ['feature.txt'],
      },
    ]);
    const worktree = again.worktreePath as string;
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(again.headCommit);
    expect(git(worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toContain(main);
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(again.blocked?.kind).toBe('pr_open');
    expect(eventData(t, run.id, 'github.pr_rework')).toEqual([
      { number: 7, url: URL, head: run.headCommit, kinds: ['conflict'], reviewers: [], checks: [] },
    ]);
    expect(git(t.repoDir, 'rev-parse', 'main')).toBe(main);
  });

  it('says why the pull request needs more work in English', async () => {
    setLang('en');
    try {
      const t = await start(`language: en\n${PR_CONFIG}`);
      const { engine, store } = t.master;
      const run = await withPullRequest(t, t.run().id);
      const rework = reworkOf(run, {
        kinds: ['conflict', 'ci'],
        reviewers: [],
        checks: [
          { name: 'build', url: null },
          { name: 'lint', url: null },
        ],
        feedback: `Pull request #7 needs more work: ${URL}`,
      });
      expect(engine.pullRequestNeedsRework(run, { number: 7, url: URL }, rework)).toBe(true);
      const [check] = store.listChecks(run.id).filter((c) => c.kind === 'merge');
      expect(check?.name).toBe('Merge into main through PR #7');
      expect(check?.detail).toBe(
        `PR #7 needs more work: a conflict with the target branch \`main\`; failed checks: build, lint\n${URL}`,
      );
      expect(`${check?.name}${check?.detail}`).not.toMatch(/[一-鿿]/);
      await waitingAgain(t, run.id);
    } finally {
      setLang('zh');
    }
  });

  it('waits rather than merging locally when deliver: pr lacks push: true', async () => {
    const t = await start(config('      deliver: pr\n'));
    expect(Object.keys(t.master.config.errors)).toHaveLength(1);
    const run = await waitingForPr(t, t.run().id);
    expect(run.blocked?.kind).toBe('pr_open');
    expect(existsSync(join(t.repoDir, 'feature.txt'))).toBe(false);
  });

  it('merges into the local target branch as before without deliver, or with deliver: push', async () => {
    for (const repo of ['      push: true\n', '      push: true\n      deliver: push\n']) {
      const t = await start(config(repo));
      const run = await t.waitStatus(t.run().id, 'completed');
      expect(readFileSync(join(t.repoDir, 'feature.txt'), 'utf8')).toBe('ok\n');
      expect(run.pr).toBeNull();
      expect(eventData(t, run.id, 'merge.pr_pending')).toEqual([]);
      expect(eventData(t, run.id, 'merge.done')).toEqual([
        { target: 'main', head: git(t.repoDir, 'rev-parse', 'main') },
      ]);
      await t.close();
      h = undefined;
    }
  });

  it('says so in English', async () => {
    setLang('en');
    try {
      const t = await start(`language: en\n${PR_CONFIG}`);
      const { engine, store } = t.master;
      const run = await waitingForPr(t, t.run().id);
      const refused = await engine.retry(run.id).catch((err: Error) => err.message);
      engine.pullRequestClosed(run, { number: 7, url: URL });
      const failed = store.getRun(run.id);
      const checks = store.listChecks(run.id).filter((c) => c.kind === 'merge');
      for (const text of [run.blocked?.message, refused, failed.error, checks[0]?.name]) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/[一-鿿]/);
      }
      expect(failed.error).toContain('PR #7 was closed without being merged');
    } finally {
      setLang('zh');
    }
  });
});

describe('engine: related repos', () => {
  /** The data directories' related/ of the test's Masters: read-only snapshots, which rm fails on. */
  let relatedDirs: string[] = [];
  afterEach(async () => {
    for (const dir of relatedDirs) await removeSnapshotDir(dir);
    relatedDirs = [];
  });

  /** Assessment, coding planned by its own agent, review, acceptance, merging without approval. */
  const EVERY_AGENT_STAGE = `
id: dev
name: 测试流程
defaults:
  max_loops: 1
stages:
  - id: assess
    name: 需求评估
    kind: assess
    agent: assessor
  - id: implement
    name: 编码
    kind: agent
    agent: coder
    planning: llm
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff]
  - id: accept
    name: 验收
    kind: acceptance
    agent: acceptor
  - id: merge
    name: 合并
    kind: merge
`;
  /** TEST_WORKFLOW_YAML merging without approval. */
  const NO_GATE_WORKFLOW = TEST_WORKFLOW_YAML.replace('    gate: true\n', '');

  const start = async (opts: HarnessOptions = {}): Promise<Harness> => {
    const t = await harness({ workflow: NO_GATE_WORKFLOW, ...opts });
    relatedDirs.push(homePaths(t.home).relatedDir);
    return t;
  };

  /** Registers a repo whose main has lib.txt, which no other repo has; its directory too. */
  const registerLib = (t: Harness, name = 'lib', targetBranch = 'main') => {
    const dir = initRepo();
    writeFile(join(dir, 'lib.txt'), 'from lib\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'lib');
    const repo = t.master.store.createRepo({
      name,
      path: dir,
      targetBranch,
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    return { repo, dir };
  };

  /** `registerLib`, listed as a related repo of the harness's repo. */
  const relateLib = (t: Harness) => {
    const lib = registerLib(t);
    t.master.store.updateRepo(t.repo.id, { related: [lib.repo.id] });
    return lib;
  };

  /** Moves a repo's main on by a commit adding `file`; gives the new commit. */
  const advance = (dir: string, file: string): string => {
    writeFile(join(dir, file), `${file}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', file);
    return git(dir, 'rev-parse', 'main');
  };

  const snapshotPath = (t: Harness, runId: string, commit: string, name = 'lib') =>
    join(relatedSnapshotsDir(homePaths(t.home), runId), relatedSnapshotName(name, commit));

  const snapshotEvents = (t: Harness, runId: string) =>
    t.master.store
      .listEvents(runId)
      .filter((e) => e.type === RELATED_SNAPSHOTS_EVENT)
      .map((e) => relatedSnapshotsData(e.data));

  /** How the prompt lists a related repo's snapshot. */
  const listed = (path: string, commit: string, name = 'lib') =>
    `- \`${name}\`：\`${path}\`（提交 \`${commit}\`）\n`;

  const writes = (path: string): boolean => {
    try {
      writeFileSync(path, 'changed\n');
      return true;
    } catch {
      return false;
    }
  };

  it("gives the agents of every agent stage a read-only snapshot of a related repo's target branch", async () => {
    const seen: {
      lib?: string;
      overwrote?: boolean;
      created?: boolean;
      snapshot?: string;
      /** The write bits of the snapshot's directory and of its file. */
      modes?: number[];
    } = {};
    h = await start({
      agents: `${ASSESS_AGENTS_YAML}  acceptor:\n    cli: fake\n    model: acceptor\n`,
      workflow: EVERY_AGENT_STAGE,
      scripts: {
        assessor: () => assessment('go'),
        coder: (ctx) => {
          if (ctx.input.readOnly) {
            return {
              finalMessage: `\`\`\`json\n${JSON.stringify({
                tasks: [{ title: 'a', instructions: '写 feature.txt' }],
              })}\n\`\`\``,
            };
          }
          // As the agent runs: lib's file is there to read, and nothing there can be changed.
          const snapshot = ctx.input.addDirs?.[0] ?? '';
          seen.snapshot = snapshot;
          seen.lib = readFileSync(join(snapshot, 'lib.txt'), 'utf8');
          seen.modes = [snapshot, join(snapshot, 'lib.txt')].map((p) => statSync(p).mode & 0o222);
          seen.overwrote = writes(join(snapshot, 'lib.txt'));
          seen.created = writes(join(snapshot, 'new.txt'));
          writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
          return done();
        },
        reviewer: () => review(),
        acceptor: () => acceptance(),
      },
    });
    const { repo: lib, dir } = relateLib(h);
    const run = h.run();
    const completed = await h.waitStatus(run.id, 'completed');
    const commit = git(dir, 'rev-parse', 'main');
    const path = snapshotPath(h, run.id, commit);

    // Every agent got its path to read, the read-only ones too.
    expect(h.fake.calls.map((c) => [c.model, c.readOnly === true, c.addDirs])).toEqual([
      ['assessor', true, [path]],
      ['coder', true, [path]],
      ['coder', false, [path]],
      ['reviewer', false, [path]],
      ['acceptor', false, [path]],
    ]);
    const attempts = h.master.store.listRunAttempts(run.id);
    expect(attempts).toHaveLength(5);
    for (const attempt of attempts) {
      expect(attempt.prompt).toContain('## 相关仓库');
      expect(attempt.prompt).toContain(listed(path, commit));
    }
    expect(seen.snapshot).toBe(path);
    expect(seen.lib).toBe('from lib\n');
    // root may write anywhere; the modes say read-only all the same.
    if (process.getuid?.() !== 0) {
      expect(seen).toMatchObject({ overwrote: false, created: false });
    }
    expect(seen.modes).toEqual([0, 0]);
    expect(path.startsWith(homePaths(h.home).relatedDir)).toBe(true);

    // Recorded once a round, the snapshot exported the first time and reused after.
    const rounds = new Map(h.master.store.listStageRuns(run.id).map((sr) => [sr.stageId, sr.id]));
    expect(snapshotEvents(h, run.id)).toEqual(
      ['assess', 'implement', 'review', 'accept'].map((stageId, i) => ({
        stageRunId: rounds.get(stageId),
        stageId,
        repos: [{ repoId: lib.id, name: 'lib', commit, path, reused: i > 0 }],
      })),
    );

    // Nothing of the snapshot went into the Run's commits, nor into main.
    const base = completed.baseCommit as string;
    expect(git(h.repoDir, 'log', '--name-only', '--format=', `${base}..main`)).toBe('feature.txt');
    expect(git(h.repoDir, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual([
      'README.md',
      'feature.txt',
    ]);
  });

  it("exports the related repo's new commit for the next round once its target branch moved", async () => {
    h = await start();
    const { dir } = relateLib(h);
    const first = git(dir, 'rev-parse', 'main');
    let second = '';
    // What the coder found in its snapshot and in the Run's directory of snapshots, each round.
    const seen: { files: string[]; snapshots: string[] }[] = [];
    h.scripts.coder = (ctx) => {
      const snapshot = ctx.input.addDirs?.[0] ?? '';
      seen.push({
        files: readdirSync(snapshot).sort(),
        snapshots: readdirSync(dirname(snapshot)).sort(),
      });
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    let reviews = 0;
    h.scripts.reviewer = () => {
      reviews++;
      if (reviews > 1) return review();
      // lib's main moves on between the two rounds.
      second = advance(dir, 'lib-2.txt');
      return review([{ severity: 'must', description: '再对照一下 lib' }]);
    };
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const p1 = snapshotPath(h, run.id, first);
    const p2 = snapshotPath(h, run.id, second);
    expect(p2).not.toBe(p1);

    expect(h.fake.calls.map((c) => [c.model, c.addDirs])).toEqual([
      ['coder', [p1]],
      ['reviewer', [p1]],
      ['coder', [p2]],
      ['reviewer', [p2]],
    ]);
    const coding = h.master.store
      .listRunAttempts(run.id)
      .filter((a) => a.model === 'coder')
      .map((a) => a.prompt);
    expect(coding[0]).toContain(listed(p1, first));
    expect(coding[1]).toContain(listed(p2, second));
    expect(coding[1]).not.toContain(first);
    // The new commit's files, and the old snapshot replaced by the new one.
    expect(seen).toEqual([
      { files: ['README.md', 'lib.txt'], snapshots: [basename(p1)] },
      { files: ['README.md', 'lib-2.txt', 'lib.txt'], snapshots: [basename(p2)] },
    ]);

    const events = snapshotEvents(h, run.id);
    expect(
      events.map((e) => [e?.stageId, e?.repos.map((r) => [r.commit, r.path, r.reused])]),
    ).toEqual([
      ['implement', [[first, p1, false]]],
      ['review', [[first, p1, true]]],
      ['implement', [[second, p2, false]]],
      ['review', [[second, p2, true]]],
    ]);
    // Each of the four rounds recorded its own.
    expect(new Set(events.map((e) => e?.stageRunId)).size).toBe(4);
  });

  it('records a round again only once a commit moved, and tells a resumed session again', async () => {
    h = await start();
    const { dir } = relateLib(h);
    const first = git(dir, 'rev-parse', 'main');
    let second = '';
    let calls = 0;
    h.scripts.coder = (ctx) => {
      calls++;
      // lib's main moves on while the first attempt runs; the third passes the verify command.
      if (calls === 1) second = advance(dir, 'lib-2.txt');
      writeFile(join(ctx.input.workdir, 'feature.txt'), calls < 3 ? 'bad\n' : 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const p1 = snapshotPath(h, run.id, first);
    const p2 = snapshotPath(h, run.id, second);

    expect(h.fake.calls.map((c) => [c.model, Boolean(c.resumeSessionId), c.addDirs])).toEqual([
      ['coder', false, [p1]],
      ['coder', true, [p2]],
      ['coder', true, [p2]],
      ['reviewer', false, [p2]],
    ]);
    const prompts = h.master.store.listRunAttempts(run.id).map((a) => a.prompt);
    expect(prompts[0]).toContain(listed(p1, first));
    // A rework resuming the session gets the snapshots in full again, with the new commit.
    for (const prompt of prompts.slice(1, 3)) {
      expect(prompt).toMatch(/^上一次的结果没有通过验收/);
      expect(prompt).toContain('## 相关仓库');
      expect(prompt).toContain(listed(p2, second));
      expect(prompt).not.toContain(first);
    }

    // The round's second attempt got another commit, its third the same one again.
    const implement = h.master.store.listStageRuns(run.id).find((sr) => sr.stageId === 'implement');
    expect(
      snapshotEvents(h, run.id).map((e) => [e?.stageRunId, e?.repos.map((r) => r.commit)]),
    ).toEqual([
      [implement?.id, [first]],
      [implement?.id, [second]],
      [expect.any(String), [second]],
    ]);
  });

  it('goes on without a related repo whose target branch cannot be read', async () => {
    h = await start();
    const { repo: lib, dir } = registerLib(h);
    const { repo: gone } = registerLib(h, 'gone', 'no-such-branch');
    h.master.store.updateRepo(h.repo.id, { related: [gone.id, lib.id] });
    // What the Run's directory of snapshots holds as the reviewer runs.
    let entries: string[] = [];
    h.scripts.reviewer = (ctx) => {
      entries = readdirSync(dirname(ctx.input.addDirs?.[0] ?? ''));
      return review();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'completed');
    const commit = git(dir, 'rev-parse', 'main');
    const path = snapshotPath(h, run.id, commit);

    expect(h.fake.calls.map((c) => c.addDirs)).toEqual([[path], [path]]);
    for (const attempt of h.master.store.listRunAttempts(run.id)) {
      expect(attempt.prompt).toContain(listed(path, commit));
      expect(attempt.prompt).not.toContain('`gone`');
    }
    const events = snapshotEvents(h, run.id);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event?.repos.map((r) => r.name)).toEqual(['lib']);
      expect(event?.skipped).toEqual([
        { repoId: gone.id, name: 'gone', error: expect.any(String) },
      ]);
      expect(event?.skipped?.[0]?.error).not.toBe('');
    }
    // Nothing of it in the Run's directory of snapshots.
    expect(entries).toEqual([basename(path)]);
  });

  it('leaves a repo without related repos as it was', async () => {
    h = await start();
    // Being another repo's related repo changes nothing for it.
    const { repo: lib } = registerLib(h);
    h.master.store.updateRepo(lib.id, { related: [h.repo.id] });
    const run = h.run();
    await h.waitStatus(run.id, 'completed');

    expect(h.fake.calls.map((c) => [c.model, c.addDirs])).toEqual([
      ['coder', undefined],
      ['reviewer', undefined],
    ]);
    for (const attempt of h.master.store.listRunAttempts(run.id)) {
      expect(attempt.prompt).not.toContain('相关仓库');
    }
    expect(snapshotEvents(h, run.id)).toEqual([]);
    expect(existsSync(homePaths(h.home).relatedDir)).toBe(false);
  });

  it('lists the snapshots in English', async () => {
    setLang('en');
    try {
      h = await start();
      const { dir } = relateLib(h);
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      const commit = git(dir, 'rev-parse', 'main');
      const path = snapshotPath(h, run.id, commit);
      const prompts = h.master.store.listRunAttempts(run.id).map((a) => a.prompt);
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) {
        const from = prompt.indexOf('## Related repositories');
        expect(from).toBeGreaterThanOrEqual(0);
        const rest = prompt.slice(from);
        const end = rest.indexOf('\n## ', 1);
        const section = end < 0 ? rest : rest.slice(0, end);
        expect(section).toContain(`- \`lib\`: \`${path}\` (commit \`${commit}\`)\n`);
        expect(section).not.toMatch(/[一-鿿]/);
      }
    } finally {
      setLang('zh');
    }
  });

  describe('removing them', () => {
    /** The Run's directory of snapshots. */
    const runSnapshots = (t: Harness, runId: string) =>
      relatedSnapshotsDir(homePaths(t.home), runId);

    const gone = (t: Harness, runId: string) =>
      waitFor(() => !existsSync(runSnapshots(t, runId)), `the snapshots of ${runId} to go`);

    /** Whether the agent's snapshot of lib is there to read as it runs. */
    const readable = (ctx: FakeContext) => {
      const snapshot = ctx.input.addDirs?.[0];
      return snapshot !== undefined && existsSync(join(snapshot, 'lib.txt'));
    };

    /** The coder hangs until released, so that its Run stays executing. */
    const hangingCoder = () => {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const coder = async (ctx: FakeContext) => {
        await released;
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      };
      return { coder, release };
    };

    it('once the Run completed', async () => {
      h = await start();
      relateLib(h);
      const read: boolean[] = [];
      h.scripts.reviewer = (ctx) => {
        read.push(readable(ctx));
        return review();
      };
      const run = h.run();
      await h.waitStatus(run.id, 'completed');
      await gone(h, run.id);
      expect(read).toEqual([true]);
      // Only the Run's own directory: the others' stay where they are.
      expect(existsSync(homePaths(h.home).relatedDir)).toBe(true);
    });

    it('once the Run failed, its checks never passing', async () => {
      h = await start({
        workflow: NO_GATE_WORKFLOW.replace(
          '    max_retries: 2\n',
          '    max_retries: 1\n    on_exhausted: fail\n',
        ),
      });
      relateLib(h);
      const read: boolean[] = [];
      h.scripts.coder = (ctx) => {
        read.push(readable(ctx));
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'bad\n');
        return done();
      };
      const run = h.run();
      const failed = await h.waitStatus(run.id, 'failed');
      expect(failed.error).toContain('on_exhausted: fail');
      await gone(h, run.id);
      expect(read).toEqual([true, true]);
      // The worktree is kept for a human to look at; the snapshots are of no use to anybody.
      expect(existsSync(failed.worktreePath as string)).toBe(true);
    });

    it('once the Run is cancelled while executing', async () => {
      const { coder } = hangingCoder();
      h = await start({ scripts: { coder, reviewer: () => review() } });
      relateLib(h);
      const run = h.run();
      await waitFor(() => h?.fake.calls.length === 1, 'the coder');
      const dir = runSnapshots(h, run.id);
      expect(readdirSync(dir)).toHaveLength(1);
      const cancelled = await h.master.engine.cancel(run.id);
      expect(cancelled.status).toBe('cancelled');
      // Gone by the time the cancellation is done.
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(cancelled.worktreePath as string)).toBe(true);
    });

    it('keeps them while a paused Run may go on, and removes them once it is cancelled', async () => {
      const { coder } = hangingCoder();
      h = await start({ scripts: { coder, reviewer: () => review() } });
      relateLib(h);
      const run = h.run();
      await waitFor(() => h?.fake.calls.length === 1, 'the coder');
      const dir = runSnapshots(h, run.id);
      await h.master.engine.pause(run.id);
      expect(h.master.store.getRun(run.id).status).toBe('paused');
      // Its next round reuses them.
      expect(readdirSync(dir)).toHaveLength(1);
      await h.master.engine.cancel(run.id);
      expect(existsSync(dir)).toBe(false);
    });

    it('removes them once a Run waiting for an approval is cancelled', async () => {
      h = await start({ workflow: TEST_WORKFLOW_YAML });
      relateLib(h);
      const run = h.run();
      await h.waitStatus(run.id, 'waiting_approval');
      const dir = runSnapshots(h, run.id);
      expect(readdirSync(dir)).toHaveLength(1);
      await h.master.engine.cancel(run.id);
      expect(existsSync(dir)).toBe(false);
    });

    it('once its assessment dropped the Run', async () => {
      h = await start({ agents: ASSESS_AGENTS_YAML, workflow: ASSESS_WORKFLOW_YAML });
      relateLib(h);
      const read: boolean[] = [];
      let n = 0;
      h.scripts.assessor = (ctx) => {
        read.push(readable(ctx));
        return ++n === 1
          ? assessment('ask', { questions: ['和已有的 X 重复，还要做吗？'] })
          : assessment('drop', { summary: '和 X 重复，人已同意不做' });
      };
      const run = h.run();
      await h.waitStatus(run.id, 'blocked');
      // Waiting for a human's reply, the Run may go on: they stay.
      expect(readdirSync(runSnapshots(h, run.id))).toHaveLength(1);
      await h.master.engine.retry(run.id, { note: '同意，不做了' });
      await h.waitStatus(run.id, 'dropped');
      await gone(h, run.id);
      expect(read).toEqual([true, true]);
    });

    it('removes at start those of the Runs that ended and of Runs it does not have', async () => {
      const first = await start();
      first.master.engine.setWorking(false);
      const ended = first.run();
      await first.master.engine.cancel(ended.id);
      const queued = first.run();
      await first.close();

      /** A snapshot as an export leaves it, read-only, in the Run's directory of snapshots. */
      const leave = (runId: string) => {
        const dir = relatedSnapshotsDir(homePaths(first.home), runId);
        const snapshot = join(dir, relatedSnapshotName('lib', '0123456789abcdef'));
        writeFile(join(snapshot, 'lib.txt'), 'x\n');
        chmodSync(join(snapshot, 'lib.txt'), 0o444);
        chmodSync(snapshot, 0o555);
        return dir;
      };
      const endedDir = leave(ended.id);
      const unknownDir = leave('run-0123456789');
      const queuedDir = leave(queued.id);

      h = await start({ home: first.home, repoDir: first.repoDir });
      await waitFor(() => !existsSync(endedDir) && !existsSync(unknownDir), 'the sweep at start');
      // Again, nothing more to remove: the queued Run's next round reuses its own.
      await h.master.engine.sweepLeftoverRelatedSnapshots();
      expect(h.master.store.getRun(queued.id).status).toBe('queued');
      expect(readdirSync(homePaths(h.home).relatedDir)).toEqual([queued.id]);
      expect(readdirSync(queuedDir)).toEqual([relatedSnapshotName('lib', '0123456789abcdef')]);
    });

    it('shares one sweep between two calls at once, and never sweeps an executing Run', async () => {
      const { coder, release } = hangingCoder();
      h = await start({ scripts: { coder, reviewer: () => review() } });
      relateLib(h);
      const run = h.run();
      await waitFor(() => h?.fake.calls.length === 1, 'the coder');
      const left = relatedSnapshotsDir(homePaths(h.home), 'run-0123456789');
      writeFile(join(left, 'lib-0123456789ab', 'lib.txt'), 'x\n');
      const { engine } = h.master;
      const sweeps = [
        engine.sweepLeftoverRelatedSnapshots(),
        engine.sweepLeftoverRelatedSnapshots(),
      ];
      expect(sweeps[0]).toBe(sweeps[1]);
      await Promise.all(sweeps);
      expect(existsSync(left)).toBe(false);
      expect(readdirSync(runSnapshots(h, run.id))).toHaveLength(1);

      release();
      await h.waitStatus(run.id, 'completed');
      await gone(h, run.id);
    });
  });
});
