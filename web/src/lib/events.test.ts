import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../../../src/i18n.js';
import type { EventRow } from '../../../src/store/types.js';
import {
  globalEventChecks,
  globalEventDetail,
  globalEventLink,
  globalEventText,
  globalEventTone,
  withLatest,
  withOlder,
} from './events.js';
import { formatTime } from './format.js';
import { failedChecksTitle } from './target-ci.js';

afterEach(() => setLang('zh'));

const NOW = new Date('2026-11-23T12:00:00Z');
const STARTED = '2026-11-20T08:30:00Z';
const GiB = 1024 ** 3;
/** A `master.disk_low` as the Master records it. */
const DISK_LOW = {
  key: '/h/.ares1',
  path: '/h/.ares1',
  paths: ['/h/.ares1', '/h/.ares1/worktrees', '/h/.ares1/tmp'],
  freeBytes: 1.5 * GiB,
  totalBytes: 500 * GiB,
  lowBytes: 2 * GiB,
  okBytes: 5 * GiB,
};
const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data });
const text = (type: string, data: Record<string, unknown> = {}) =>
  globalEventText(ev(type, data), NOW);

/** One of each global event the Master records, with the data it records. */
const SAMPLES: [string, Record<string, unknown>][] = [
  ['master.restarted', { pid: 4242, startedAt: STARTED }],
  ['master.node_missing', { node: '/opt/node/bin/node', commit: 'abcdef1234567890' }],
  [
    'master.keep_awake_unavailable',
    { platform: 'darwin', reason: 'program_missing', program: 'caffeinate' },
  ],
  ['master.keep_awake_unavailable', { platform: 'win32', reason: 'unsupported_platform' }],
  ['master.slept', { from: '2026-11-22T18:50:00Z', to: '2026-11-23T08:45:00Z' }],
  ['master.disk_low', DISK_LOW],
  ['master.disk_ok', { ...DISK_LOW, freeBytes: 6 * GiB }],
  ['master.working', { on: true }],
  ['master.working', { on: false }],
  ['logs.pruned', { runs: 3, scouts: 2, files: 12, bytes: 5 * 1024 * 1024 }],
  [
    'logs.pruned',
    {
      reason: 'disk_low',
      runs: 3,
      scouts: 2,
      files: 12,
      bytes: 5 * 1024 * 1024,
      key: '/h/.ares1',
      freeBytes: 6 * GiB,
    },
  ],
  [
    'service.leftover_killed',
    { runId: 'run-gone', stageRunId: 'stage-1', pgid: 4321, command: 'npm start' },
  ],
  [
    'store.backup_restored',
    {
      backup: '/h/data/ares1.db.bak-v40-x',
      movedTo: '/h/data/ares1.db.newer-v41-y',
      fromVersion: 41,
      toVersion: 40,
    },
  ],
  ['config.reloaded', { errors: 0 }],
  ['config.reloaded', { errors: 2 }],
  ['config.reload_failed', { message: 'agents.yaml: bad indent' }],
  ['agents.changed', { agent: 'codex', action: 'created' }],
  ['agents.changed', { agent: 'codex', action: 'updated' }],
  ['agents.changed', { agent: 'codex', action: 'deleted' }],
  ['github.error', { message: 'HTTP 502' }],
  ['notify.webhook_failed', { reason: 'HTTP 500 Internal Server Error', status: 500 }],
  ['notify.webhook_failed', { reason: 'fetch failed (connect ECONNREFUSED ***)', status: null }],
  ['notify.system_failed', { command: 'notify-send', reason: 'exit code 1: no bus' }],
  ['notify.system_failed', { command: 'osascript', reason: 'exit code 1' }],
  ['github.pushed', { repo: 'demo', branch: 'main', head: 'abcdef1234567890' }],
  ['github.pulled', { repo: 'demo', branch: 'main', from: 'aaaaaaaa1111', to: 'bbbbbbbb2222' }],
  ['github.diverged', { repo: 'demo', branch: 'main', local: 'aaaaaaaa1111', remote: 'cccc3333' }],
  [
    'github.diverged',
    { repo: 'demo', branch: 'main', local: 'a1', remote: 'c3', conflict: true, files: ['a.ts'] },
  ],
  [
    'github.diverged',
    {
      repo: 'demo',
      branch: 'main',
      local: 'a1',
      remote: 'c3',
      failed: { command: 'npm test', kind: 'verify', exitCode: 1, timedOut: false },
    },
  ],
  [
    'github.diverged',
    {
      repo: 'demo',
      branch: 'main',
      local: 'a1',
      remote: 'c3',
      failed: { command: 'npm ci', kind: 'setup', missing: 'npm' },
    },
  ],
  [
    'github.diverged',
    {
      repo: 'demo',
      branch: 'main',
      local: 'a1',
      remote: 'c3',
      conflict: true,
      files: ['a.ts'],
      runId: 'run-1',
    },
  ],
  [
    'github.diverged_run',
    { repo: 'demo', branch: 'main', local: 'aaaa1111', remote: 'cccc3333', runId: 'run-1' },
  ],
  [
    'github.merged_remote',
    { repo: 'demo', branch: 'main', local: 'aaaa1111', remote: 'cccc3333', merge: 'dddd4444' },
  ],
  [
    'github.pull_blocked',
    { repo: 'demo', branch: 'main', reason: 'dirty', worktree: '/w/demo', status: ' M a.ts' },
  ],
  ['issue.auto_accepted', { repo: 'demo', issue: 12 }],
  ['iteration.auto_accepted', { repo: 'demo', iterationId: 'iteration-1', issue: 20 }],
  ['iteration.accepted', { repo: 'demo', iterationId: 'iteration-1', issue: 20 }],
  [
    'iteration.child_status',
    {
      repo: 'demo',
      iterationId: 'iteration-1',
      issue: 20,
      position: 2,
      child: 22,
      status: 'running',
      previous: 'ready',
    },
  ],
  [
    'iteration.completed',
    { repo: 'demo', iterationId: 'iteration-1', issue: 20, costUsd: 1.5, runs: 4 },
  ],
  [
    'iteration.blocked',
    {
      repo: 'demo',
      iterationId: 'iteration-1',
      issue: 20,
      position: 2,
      child: 22,
      reason: 'failed',
    },
  ],
  ['iteration.unblocked', { repo: 'demo', iterationId: 'iteration-1', issue: 20 }],
  [
    'iteration.cancelled',
    { repo: 'demo', iterationId: 'iteration-1', issue: 20, dropped: [2, 3], pending: false },
  ],
  [
    'iteration.adjusted',
    {
      repo: 'demo',
      iterationId: 'iteration-1',
      issue: 20,
      scoutId: 's-1',
      added: [5],
      replaced: [{ position: 2, by: 5 }],
      leftOut: 0,
    },
  ],
  ['proposal.created', { repo: 'demo', proposalId: 'proposal-1', author: 'human', started: true }],
  ['proposal.created', { repo: 'demo', proposalId: 'proposal-1', author: 'human', started: false }],
  [
    'proposal.created',
    { repo: 'demo', proposalId: 'proposal-1', author: 'master', targetRepair: true },
  ],
  [
    'proposal.edited',
    { repo: 'demo', proposalId: 'proposal-1', fields: ['title', 'what', 'acceptance', 'risk'] },
  ],
  ['proposal.auto_accepted', { repo: 'demo', proposalId: 'proposal-1', runId: 'run-1' }],
  [
    'proposal.auto_accepted',
    { repo: 'demo', proposalId: 'proposal-1', runId: 'run-1', targetRepair: true },
  ],
  ['proposal.accepted', { repo: 'demo', proposalId: 'proposal-1', runId: 'run-1' }],
  // The reason is a human's own words, kept as written: English here, so the check below holds.
  ['proposal.rejected', { repo: 'demo', proposalId: 'proposal-1', reason: 'a duplicate' }],
  [
    'proposal.redo_scheduled',
    {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-1',
      attempt: 2,
      maxAttempts: 3,
      redoAt: '2026-11-23T13:00:00Z',
    },
  ],
  [
    'proposal.redone',
    {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-2',
      failedRunId: 'run-1',
      attempt: 2,
      maxAttempts: 3,
    },
  ],
  [
    'proposal.failed',
    {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-3',
      attempts: 3,
      maxAttempts: 3,
      failures: [{ runId: 'run-1', attempt: 1, stage: 'coding', error: 'quota used up' }],
    },
  ],
  [
    'proposal.restarted',
    {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-4',
      failedRunId: 'run-3',
      attempts: 3,
      maxAttempts: 3,
    },
  ],
  [
    'proposal.restarted',
    {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-4',
      attempts: 1,
      maxAttempts: 3,
      iterationId: 'iteration-1',
    },
  ],
  [
    'scout.completed',
    { scoutId: 's-1', repo: 'demo', created: 2, auto: 1, pending: 1, backlog: true },
  ],
  ['scout.started', { scoutId: 's-1', repo: 'demo', trigger: 'auto' }],
  ['scout.started', { scoutId: 's-1', repo: 'demo', trigger: 'manual', goal: null }],
  // The direction is a human's words, kept as written: English here, so the check below holds.
  ['scout.started', { scoutId: 's-1', repo: 'demo', trigger: 'manual', goal: 'Export reports' }],
  ['scout.completed', { scoutId: 's-1', repo: 'demo', created: 3, auto: 1, pending: 2 }],
  ['scout.completed', { scoutId: 's-1', repo: 'demo', created: 0, auto: 0, pending: 0 }],
  ['scout.failed', { scoutId: 's-1', repo: 'demo', message: 'timeout', streak: 3 }],
  // The problems are in the Master's language: English here, so the check below holds.
  [
    'scout.update_dropped',
    {
      scoutId: 's-1',
      repo: 'demo',
      problems: ['step 3 cannot replace step 2: it is the closing step'],
    },
  ],
  ['scout.rate_limited', { scoutId: 's-1', repo: 'demo', retryAt: '2026-11-23T13:00:00Z' }],
  ['scout.rate_limited', { scoutId: 's-1', repo: 'demo' }],
  [
    'scout.unreachable',
    { scoutId: 's-1', repo: 'demo', agentId: 'claude', error: 'API Error: 529 overloaded_error' },
  ],
  ['scout.unreachable', { scoutId: 's-1', repo: 'demo' }],
  [
    'agent.unreachable',
    {
      agentId: 'claude',
      since: '2026-11-23T10:00:00Z',
      error: 'API Error: 529 overloaded_error',
      scope: 'run',
    },
  ],
  ['agent.unreachable', { agentId: 'claude', since: '2026-11-23T10:00:00Z', scope: 'scout' }],
  [
    'agent.reachable',
    { agentId: 'claude', since: '2026-11-23T10:00:00Z', reachableAt: '2026-11-23T11:21:00Z' },
  ],
  [
    'agent.quota_exhausted',
    {
      agentId: 'claude',
      since: '2026-11-23T10:00:00Z',
      until: '2026-11-23T15:01:00Z',
      waitingRuns: 2,
      waitingScouts: 1,
    },
  ],
  [
    'agent.quota_exhausted',
    {
      agentId: 'claude',
      since: '2026-11-23T10:00:00Z',
      until: '2026-11-23T15:01:00Z',
      waitingRuns: 1,
      waitingScouts: 0,
    },
  ],
  [
    'agent.quota_restored',
    { agentId: 'claude', since: '2026-11-23T10:00:00Z', restoredAt: '2026-11-23T15:03:00Z' },
  ],
  [
    'repo.target_broken',
    {
      repo: 'demo',
      commit: 'abcdef1234567890',
      phase: 'verify',
      command: 'npm test',
      outputTail: '1 failing',
    },
  ],
  [
    'repo.target_broken',
    { repo: 'demo', commit: 'abcdef1234567890', phase: 'setup', command: 'npm ci', outputTail: '' },
  ],
  [
    'repo.target_fixed',
    { repo: 'demo', commit: '1234567890abcdef', brokenAt: '2026-11-23T10:00:00Z' },
  ],
  [
    'repo.target_ci',
    {
      repo: 'demo',
      commit: 'abcdef1234567890',
      state: 'failed',
      failed: [{ name: 'test', url: 'https://ci.example/1', conclusion: 'FAILURE' }],
    },
  ],
  [
    'repo.target_ci',
    { repo: 'demo', commit: 'abcdef1234567890', state: 'none', failed: [], platform: 'gitlab' },
  ],
  [
    'repo.related_removed',
    { repo: 'web', repoId: 'repo-web', removed: 'repo-api', removedName: 'api' },
  ],
  [
    'repo.target_repair_filed',
    {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: 'abcdef1234567890',
      phase: 'verify',
      command: 'npm test',
      source: 'github',
      issue: { number: 7, url: 'https://github.com/me/demo/issues/7' },
      auto: false,
    },
  ],
  [
    'repo.target_repair_filed',
    {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: 'abcdef1234567890',
      phase: 'setup',
      command: 'npm ci',
      source: 'backlog',
      proposalId: 'proposal-1',
      auto: true,
    },
  ],
  [
    'repo.target_repair_closed',
    {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: '1234567890abcdef',
      issue: { number: 7, url: 'https://github.com/me/demo/issues/7' },
      runId: 'run-1',
    },
  ],
  [
    'repo.target_repair_closed',
    {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: '1234567890abcdef',
      proposalId: 'proposal-1',
    },
  ],
  ['agent.trialed', { agent: 'coder', ok: true, kind: null, costUsd: 0.0123, durationMs: 12_400 }],
  ['agent.trialed', { agent: 'coder', ok: true, kind: null, costUsd: null, durationMs: 9000 }],
  ['agent.trialed', { agent: 'coder', ok: false, kind: 'auth', costUsd: null, durationMs: 3000 }],
  [
    'agent.trialed',
    { agent: 'coder', ok: false, kind: 'not_installed', costUsd: null, durationMs: 2 },
  ],
  [
    'agent.trialed',
    { agent: 'coder', ok: false, kind: 'timeout', costUsd: 0.2, durationMs: 180_000 },
  ],
  ['upgrade.started', { from: 'aaaaaaaa1111', to: 'bbbbbbbb2222' }],
  ['upgrade.started', { from: 'aaaaaaaa1111', to: 'aaaaaaaa1111', reason: 'node_missing' }],
  ['upgrade.done', { from: 'aaaaaaaa1111', to: 'bbbbbbbb2222' }],
  ['upgrade.failed', { from: 'aaaaaaaa1111', to: 'bbbbbbbb2222', message: 'npm ci failed' }],
  ['upgrade.failed', { from: 'aaaaaaaa1111', to: 'bbbbbbbb2222', message: 'no npm', env: true }],
  ['upgrade.failed', { message: 'install directory is dirty' }],
  ['api.login_failed', { address: '203.0.113.7', failures: 1 }],
  ['api.login_failed', { address: '203.0.113.7', failures: 5 }],
];

describe('globalEventText', () => {
  it('says how many raw logs were pruned, how large, from how many Runs and scouts', () => {
    expect(text('logs.pruned', { runs: 3, scouts: 2, files: 12, bytes: 5 * 1024 * 1024 })).toBe(
      '删除了 12 个超过保留期的原始日志（5.0 MB），涉及 3 个 Run、2 次侦察；各 Run 详情页里的 Agent 输出不受影响',
    );
    expect(text('logs.pruned', { runs: 1, scouts: 0, files: 2, bytes: 2048 })).toBe(
      '删除了 2 个超过保留期的原始日志（2.0 KB），涉及 1 个 Run；各 Run 详情页里的 Agent 输出不受影响',
    );
    setLang('en');
    expect(text('logs.pruned', { runs: 3, scouts: 2, files: 12, bytes: 5 * 1024 * 1024 })).toBe(
      "Deleted 12 raw log files past retention (5.0 MB), from 3 Runs and 2 scouts; the agent output on each Run's page is not affected",
    );
    expect(text('logs.pruned', { runs: 1, scouts: 1, files: 1, bytes: 100 })).toBe(
      "Deleted 1 raw log file past retention (100 B), from 1 Run and 1 scout; the agent output on each Run's page is not affected",
    );
  });

  it('does not say the agent output stays visible when only scouts were pruned', () => {
    // Scouts keep no condensed events, so no Run page shows their output.
    const data = { runs: 0, scouts: 2, files: 4, bytes: 2048 };
    expect(text('logs.pruned', data)).toBe(
      '删除了 4 个超过保留期的原始日志（2.0 KB），涉及 2 次侦察；「需求」页上的侦察记录不受影响',
    );
    expect(text('logs.pruned', data)).not.toMatch(/Agent 输出/);
    setLang('en');
    const en = text('logs.pruned', data);
    expect(en).toBe(
      'Deleted 4 raw log files past retention (2.0 KB), from 2 scouts; the scouts on the Issues page are not affected',
    );
    expect(en).not.toMatch(/agent output/i);
    expect(en).not.toMatch(/[一-鿿]/);
    expect(text('logs.pruned', { runs: 0, scouts: 1, files: 1, bytes: 100 })).toBe(
      'Deleted 1 raw log file past retention (100 B), from 1 scout; the scouts on the Issues page are not affected',
    );
  });

  it('tells the daily round from cleaning up at once for a low disk', () => {
    const retention = { reason: 'retention', runs: 1, scouts: 0, files: 2, bytes: 2048 };
    expect(text('logs.pruned', retention)).toBe(
      '删除了 2 个超过保留期的原始日志（2.0 KB），涉及 1 个 Run；各 Run 详情页里的 Agent 输出不受影响',
    );
    const low = {
      reason: 'disk_low',
      runs: 3,
      scouts: 2,
      files: 12,
      bytes: 5 * 1024 * 1024,
      key: '/h/.ares1',
      freeBytes: 6 * GiB,
    };
    expect(text('logs.pruned', low)).toBe(
      '/h/.ares1 所在的磁盘空间偏低，立即清理，从最早结束的 Run 和侦察删起：删除了 12 个原始日志（5.0 MB），涉及 3 个 Run、2 次侦察，清理后剩 6.00 GB；各 Run 详情页里的 Agent 输出不受影响',
    );
    // Without the room it was left with, and only scouts.
    const scouts = { reason: 'disk_low', runs: 0, scouts: 1, files: 1, bytes: 100, key: '/w' };
    expect(text('logs.pruned', scouts)).toBe(
      '/w 所在的磁盘空间偏低，立即清理，从最早结束的 Run 和侦察删起：删除了 1 个原始日志（100 B），涉及 1 次侦察；「需求」页上的侦察记录不受影响',
    );
    expect(text('logs.pruned', { reason: 'disk_low' })).toBe(
      '磁盘空间偏低，立即清理，从最早结束的 Run 和侦察删起：删除了原始日志；各 Run 详情页里的 Agent 输出不受影响',
    );
    setLang('en');
    expect(text('logs.pruned', retention)).toBe(
      "Deleted 2 raw log files past retention (2.0 KB), from 1 Run; the agent output on each Run's page is not affected",
    );
    expect(text('logs.pruned', low)).toBe(
      "The disk of /h/.ares1 was low on room, so the Master cleaned up at once, from the Runs and scouts that ended longest ago: deleted 12 raw log files (5.0 MB), from 3 Runs and 2 scouts, leaving 6.00 GB free; the agent output on each Run's page is not affected",
    );
    expect(text('logs.pruned', scouts)).toBe(
      'The disk of /w was low on room, so the Master cleaned up at once, from the Runs and scouts that ended longest ago: deleted 1 raw log file (100 B), from 1 scout; the scouts on the Issues page are not affected',
    );
    expect(text('logs.pruned', { reason: 'disk_low' })).toBe(
      "A disk was low on room, so the Master cleaned up at once, from the Runs and scouts that ended longest ago: deleted raw logs; the agent output on each Run's page is not affected",
    );
    for (const data of [retention, low, scouts]) {
      expect(text('logs.pruned', data)).not.toMatch(/[一-鿿]/);
    }
  });

  it("names the previous Master's pid and start time after an unexpected restart", () => {
    const at = formatTime(STARTED, NOW);
    expect(text('master.restarted', { pid: 4242, startedAt: STARTED })).toBe(
      `上一个 Master（pid 4242、${at} 启动）没有正常退出（崩溃、被强行结束或机器重启）；之后启动了这个 Master，没做完的 Run 接着做`,
    );
    // Recorded without them when the mark file did not say.
    expect(text('master.restarted', { pid: null, startedAt: null })).toMatch(
      /^上一个 Master 没有正常退出/,
    );
    setLang('en');
    expect(text('master.restarted', { pid: 4242, startedAt: STARTED })).toBe(
      `The previous Master (pid 4242, started ${at}) stopped without shutting down (it crashed, was killed or the machine restarted); this Master started after it and carries on with the unfinished Runs`,
    );
  });

  it('says the machine cannot be kept from sleeping, and why', () => {
    const missing = { platform: 'linux', reason: 'program_missing', program: 'systemd-inhibit' };
    const unsupported = { platform: 'win32', reason: 'unsupported_platform' };
    expect(text('master.keep_awake_unavailable', missing)).toBe(
      '这台机器上没法阻止睡眠（PATH 里找不到 systemd-inhibit）：工作开关开着时机器照样会按系统的设置睡眠，睡着时 Master 什么也做不了',
    );
    expect(text('master.keep_awake_unavailable', unsupported)).toMatch(
      /^这台机器上没法阻止睡眠（只支持 macOS 和 Linux，这台机器是 win32）：/,
    );
    expect(text('master.keep_awake_unavailable', {})).toMatch(/^这台机器上没法阻止睡眠：/);
    setLang('en');
    expect(text('master.keep_awake_unavailable', missing)).toBe(
      "Cannot keep this machine from sleeping (systemd-inhibit is not on the PATH): it sleeps by the system's settings even with work switched on, and the Master does nothing while it sleeps",
    );
    expect(text('master.keep_awake_unavailable', unsupported)).toMatch(
      /^Cannot keep this machine from sleeping \(only macOS and Linux are supported, and this machine runs win32\): /,
    );
  });

  it('says from when to when the machine slept, and for how long', () => {
    const night = { from: '2026-11-22T18:50:00Z', to: '2026-11-23T08:45:00Z' };
    const from = formatTime(night.from, NOW);
    const to = formatTime(night.to, NOW);
    expect(text('master.slept', night)).toBe(
      `机器从 ${from} 到 ${to} 睡眠了 13 小时 55 分，这段时间 Master 什么也做不了`,
    );
    for (const data of [{}, { from: night.from }, { from: 'never', to: night.to }]) {
      expect(text('master.slept', data)).toBe('机器睡眠了一段时间，这段时间 Master 什么也做不了');
    }
    expect(globalEventTone(ev('master.slept', night))).toBe('neutral');
    setLang('en');
    expect(text('master.slept', night)).toBe(
      `The machine slept from ${from} to ${to}, for 13h 55m; the Master could do nothing meanwhile`,
    );
    expect(text('master.slept', {})).toBe(
      'The machine slept for a while; the Master could do nothing meanwhile',
    );
  });

  it('says which disk is low on room, how much is left, and when it is fine again', () => {
    const ok = { ...DISK_LOW, freeBytes: 6 * GiB };
    expect(text('master.disk_low', DISK_LOW)).toBe(
      '/h/.ares1 所在的磁盘空间偏低：只剩 1.50 GB（共 500.00 GB），低于下限 2.00 GB；写满后 Run 会接连失败，回到 5.00 GB 以上才算恢复',
    );
    expect(text('master.disk_ok', ok)).toBe(
      '/h/.ares1 所在的磁盘空间恢复了：剩 6.00 GB（共 500.00 GB），回到 5.00 GB 以上',
    );
    expect(text('master.disk_low', { ...DISK_LOW, freeBytes: 'little' })).toBe('有磁盘空间偏低');
    expect(text('master.disk_ok', {})).toBe('磁盘空间恢复了');
    expect(globalEventTone(ev('master.disk_low', DISK_LOW))).toBe('attention');
    expect(globalEventTone(ev('master.disk_ok', ok))).toBe('success');
    setLang('en');
    expect(text('master.disk_low', DISK_LOW)).toBe(
      'The disk of /h/.ares1 is low on room: 1.50 GB left of 500.00 GB, below 2.00 GB; once it is full Runs fail one after another. It counts as fine again from 5.00 GB up',
    );
    expect(text('master.disk_ok', ok)).toBe(
      'The disk of /h/.ares1 has room enough again: 6.00 GB left of 500.00 GB, 5.00 GB or more',
    );
    expect(text('master.disk_low', {})).toBe('A disk is low on room');
    expect(text('master.disk_ok', {})).toBe('A disk has room enough again');
  });

  it('says a disk low that the Master no longer looks at counts as low no more', () => {
    const retired = { ...DISK_LOW, key: '/mnt/other', path: '/mnt/other', retired: true };
    expect(text('master.disk_ok', retired)).toBe(
      '/mnt/other 所在的磁盘不再算偏低：Master 不再按这个路径查看它（上面的仓库移除了，或者它的路径算在了另一个磁盘里），不知道它现在还剩多少空间；Run 不再等它',
    );
    // Not good news: nothing says there is room on it.
    expect(globalEventTone(ev('master.disk_ok', retired))).toBe('neutral');
    setLang('en');
    const english = text('master.disk_ok', retired);
    expect(english).toBe(
      'The disk of /mnt/other no longer counts as low: the Master no longer looks at it by that path (the repos on it were removed, or its paths count with another disk) and does not know the room on it; Runs no longer wait for it',
    );
    expect(english).not.toMatch(/[一-鿿]/);
  });

  it('names the Run, no longer there, whose service a previous Master left running', () => {
    const data = { runId: 'run-gone', stageRunId: 'stage-1', pgid: 4321, command: 'npm start' };
    expect(text('service.leftover_killed', data)).toBe(
      '上一个 Master 没停掉 Run run-gone 的服务就退出了（崩溃、被强行结束或机器断电），留下的进程组 4321（启动命令 `npm start`）已经结束',
    );
    expect(text('service.leftover_killed', {})).toBe(
      '上一个 Master 没停掉一个 Run 的服务就退出了（崩溃、被强行结束或机器断电），留下的进程组已经结束',
    );
    setLang('en');
    expect(text('service.leftover_killed', data)).toBe(
      'A previous Master stopped without stopping the service of Run run-gone (it crashed, was killed or the machine lost power); the process group 4321 it left (start command `npm start`) was ended',
    );
  });

  it('names the restored backup and where the newer database went', () => {
    const data = {
      backup: '/h/data/ares1.db.bak-v40-x',
      movedTo: '/h/data/ares1.db.newer-v41-y',
      fromVersion: 41,
      toVersion: 40,
    };
    expect(text('store.backup_restored', data)).toBe(
      '数据库版本（41）比 Master 支持的（40）更新，多半是升级回退到了旧版本：恢复了迁移前的备份 /h/data/ares1.db.bak-v40-x；较新的数据库移到了 /h/data/ares1.db.newer-v41-y，以后再升级时可以从那里找回',
    );
    setLang('en');
    expect(text('store.backup_restored', data)).toBe(
      'The database (version 41) was newer than the Master supports (version 40), most likely because an upgrade was rolled back: restored the backup taken before the migration, /h/data/ares1.db.bak-v40-x; the newer database was moved to /h/data/ares1.db.newer-v41-y, where it can be recovered after upgrading again',
    );
  });

  it('carries the message of a failed reload, a GitHub error and a failed upgrade', () => {
    expect(text('config.reload_failed', { message: 'agents.yaml: bad indent' })).toBe(
      '配置文件有错误，重新加载失败，仍在用上一份有效配置：agents.yaml: bad indent',
    );
    expect(text('github.error', { message: 'HTTP 502' })).toBe('访问 GitHub 出错：HTTP 502');
    expect(
      text('upgrade.failed', {
        from: 'aaaaaaaa1111',
        to: 'bbbbbbbb2222',
        message: 'npm ci failed',
      }),
    ).toBe('升级 aaaaaaaa → bbbbbbbb 失败：npm ci failed');
    expect(
      text('upgrade.failed', {
        from: 'aaaaaaaa1111',
        to: 'bbbbbbbb2222',
        message: 'no npm',
        env: true,
      }),
    ).toBe(
      '升级 aaaaaaaa → bbbbbbbb 因运行环境的问题失败（比如找不到 node 或 npm），过一阵会再试：no npm',
    );
    expect(text('upgrade.failed', { message: 'dirty' })).toBe('升级失败：dirty');
    setLang('en');
    expect(text('config.reload_failed', { message: 'agents.yaml: bad indent' })).toBe(
      'The configuration files have errors and could not be reloaded; the last valid configuration stays in use: agents.yaml: bad indent',
    );
    expect(text('github.error', { message: 'HTTP 502' })).toBe('GitHub request failed: HTTP 502');
    expect(
      text('upgrade.failed', {
        from: 'aaaaaaaa1111',
        to: 'bbbbbbbb2222',
        message: 'npm ci failed',
      }),
    ).toBe('Upgrading aaaaaaaa → bbbbbbbb failed: npm ci failed');
    expect(text('upgrade.failed', { message: 'dirty' })).toBe('The upgrade failed: dirty');
  });

  it('says a webhook notification failed, why, and that it is told once until one gets through', () => {
    const data = { reason: 'HTTP 500 Internal Server Error', status: 500 };
    expect(text('notify.webhook_failed', data)).toBe(
      'webhook 通知发送失败：HTTP 500 Internal Server Error；之后的失败不再记录，直到有通知发送成功',
    );
    expect(text('notify.webhook_failed', {})).toBe(
      'webhook 通知发送失败；之后的失败不再记录，直到有通知发送成功',
    );
    setLang('en');
    const en = text('notify.webhook_failed', data);
    expect(en).toBe(
      'A webhook notification could not be sent: HTTP 500 Internal Server Error; later failures are not recorded until one gets through',
    );
    expect(en).not.toMatch(/[一-鿿]/);
    expect(text('notify.webhook_failed', { reason: null, status: null })).toBe(
      'A webhook notification could not be sent; later failures are not recorded until one gets through',
    );
  });

  it('says a system notification failed, through which command and why, told once per streak', () => {
    const data = {
      command: 'notify-send',
      reason: '找不到 notify-send，Linux 上需要安装 libnotify（提供 notify-send）',
    };
    expect(text('notify.system_failed', data)).toBe(
      '系统通知发送失败（notify-send）：找不到 notify-send，Linux 上需要安装 libnotify（提供 notify-send）；之后的失败不再记录，直到有通知发送成功',
    );
    expect(text('notify.system_failed', {})).toBe(
      '系统通知发送失败；之后的失败不再记录，直到有通知发送成功',
    );
    setLang('en');
    const en = text('notify.system_failed', {
      command: 'osascript',
      reason: 'exit code 1: execution error (-1743)',
    });
    expect(en).toBe(
      'A system notification could not be sent (osascript): exit code 1: execution error (-1743); later failures are not recorded until one gets through',
    );
    expect(en).not.toMatch(/[一-鿿]/);
    expect(text('notify.system_failed', { command: null, reason: 'exit code 1' })).toBe(
      'A system notification could not be sent: exit code 1; later failures are not recorded until one gets through',
    );
    expect(text('notify.system_failed', { command: 5, reason: null })).toBe(
      'A system notification could not be sent; later failures are not recorded until one gets through',
    );
  });

  it('says what pulling the target branch from GitHub did, and what a human has to do', () => {
    const pulled = { repo: 'demo', branch: 'main', from: 'aaaaaaaa1111', to: 'bbbbbbbb2222' };
    const diverged = {
      repo: 'demo',
      branch: 'main',
      local: 'aaaaaaaa1111',
      remote: 'cccc33334444',
    };
    const blocked = {
      repo: 'demo',
      branch: 'main',
      reason: 'dirty',
      worktree: '/w/demo',
      status: ' M a.ts',
    };
    expect(text('github.pulled', pulled)).toBe(
      '从 GitHub 拉取了新提交，demo 的 main 快进了过去（aaaaaaaa → bbbbbbbb）；之后的 Run 以它为基础',
    );
    expect(text('github.diverged', diverged)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），两边各有对方没有的提交，不会自动合并，要你手动合并；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.pull_blocked', blocked)).toBe(
      'GitHub 上有新提交，但 demo 的 main 检出在 /w/demo 有未提交的改动，没能快进；提交或丢弃这些改动后，下一轮检查会自动拉取',
    );
    setLang('en');
    expect(text('github.pulled', pulled)).toBe(
      'Pulled new commits from GitHub and fast-forwarded main of demo to them (aaaaaaaa → bbbbbbbb); later Runs build on them',
    );
    expect(text('github.diverged', diverged)).toBe(
      'Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and they are not merged by themselves. Merge them by hand; until then nothing is pushed and the issues of completed Runs stay open',
    );
    expect(text('github.pull_blocked', blocked)).toBe(
      'GitHub has new commits, but main of demo is checked out in /w/demo with uncommitted changes and could not be fast-forwarded; once they are committed or discarded, the next check pulls by itself',
    );
    expect(text('github.pulled', {})).toBe(
      'Pulled new commits from GitHub and fast-forwarded the target branch of a repo to them; later Runs build on them',
    );
    for (const type of ['github.diverged', 'github.pull_blocked']) {
      expect(globalEventTone(ev(type)), type).toBe('attention');
    }
    expect(globalEventTone(ev('github.pulled'))).toBe('neutral');
  });

  it("names GitLab in the events of GitLab's bridge (platform: gitlab), tones and links alike", () => {
    const gitlab = { platform: 'gitlab' };
    const pair = { repo: 'demo', branch: 'main', local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const samples: [string, Record<string, unknown>][] = [
      ['github.error', { ...gitlab, message: 'HTTP 502' }],
      ['github.pushed', { ...gitlab, repo: 'demo', branch: 'main', head: 'abcdef1234567890' }],
      ['github.pulled', { ...gitlab, repo: 'demo', branch: 'main', from: 'aaaa1111', to: 'bbbb' }],
      ['github.diverged', { ...gitlab, ...pair }],
      ['github.diverged', { ...gitlab, ...pair, conflict: true, files: ['a.ts'] }],
      ['github.diverged', { ...gitlab, ...pair, runId: 'run-m1' }],
      ['github.diverged_run', { ...gitlab, ...pair, runId: 'run-m1' }],
      ['github.merged_remote', { ...gitlab, ...pair, merge: 'dddddddd5555' }],
      ['github.pull_blocked', { ...gitlab, repo: 'demo', branch: 'main', worktree: '/w/demo' }],
    ];
    expect(text('github.error', samples[0]?.[1])).toBe('访问 GitLab 出错：HTTP 502');
    expect(text('github.diverged', samples[3]?.[1])).toBe(
      'demo 的 main 和 GitLab 上的已经分叉（本地 aaaaaaaa，GitLab cccc3333），两边各有对方没有的提交，不会自动合并，要你手动合并；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    for (const [type, data] of samples) {
      const zh = text(type, data);
      expect(zh, type).toContain('GitLab');
      expect(zh, type).not.toContain('GitHub');
      // The same tone and link as GitHub's.
      const { platform: _, ...github } = data;
      expect(globalEventTone(ev(type, data)), type).toBe(globalEventTone(ev(type, github)));
      expect(globalEventLink(ev(type, data)), type).toEqual(globalEventLink(ev(type, github)));
    }
    setLang('en');
    expect(text('github.pushed', samples[1]?.[1])).toBe('Pushed main of demo to GitLab (abcdef12)');
    expect(text('github.pull_blocked', samples[8]?.[1])).toBe(
      'GitLab has new commits, but main of demo is checked out in /w/demo with uncommitted changes and could not be fast-forwarded; once they are committed or discarded, the next check pulls by itself',
    );
    for (const [type, data] of samples) {
      const en = text(type, data);
      expect(en, type).toContain('GitLab');
      expect(en, type).not.toContain('GitHub');
      expect(en, type).not.toMatch(/[一-鿿]/);
    }
  });

  it("names Gitea in the events of Gitea's bridge (platform: gitea), never GitHub", () => {
    const gitea = { platform: 'gitea' };
    const samples: [string, Record<string, unknown>][] = [
      ['github.error', { ...gitea, message: 'HTTP 401' }],
      ['github.pushed', { ...gitea, repo: 'demo', branch: 'main', head: 'abcdef1234567890' }],
      ['github.pulled', { ...gitea, repo: 'demo', branch: 'main', from: 'aaaa1111', to: 'bbbb' }],
      ['github.pull_blocked', { ...gitea, repo: 'demo', branch: 'main', worktree: '/w/demo' }],
    ];
    expect(text('github.error', samples[0]?.[1])).toBe('访问 Gitea 出错：HTTP 401');
    for (const [type, data] of samples) {
      const zh = text(type, data);
      expect(zh, type).toContain('Gitea');
      expect(zh, type).not.toContain('GitHub');
      const { platform: _, ...github } = data;
      expect(globalEventTone(ev(type, data)), type).toBe(globalEventTone(ev(type, github)));
    }
    setLang('en');
    expect(text('github.pushed', samples[1]?.[1])).toBe('Pushed main of demo to Gitea (abcdef12)');
    for (const [type, data] of samples) {
      const en = text(type, data);
      expect(en, type).toContain('Gitea');
      expect(en, type).not.toMatch(/[一-鿿]|GitHub/);
    }
  });

  it('names the git remote in the events of a local backlog repo (platform: git)', () => {
    const git = { platform: 'git', remoteName: 'origin', repo: 'demo', branch: 'main' };
    const pair = { ...git, local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const samples: [string, Record<string, unknown>][] = [
      ['github.error', { ...git, message: '推送 main 到远端 origin 失败：Permission denied' }],
      ['github.pushed', { ...git, head: 'abcdef1234567890' }],
      ['github.pulled', { ...git, from: 'aaaa1111', to: 'bbbb' }],
      ['github.diverged', pair],
      ['github.diverged', { ...pair, repeated: true }],
      ['github.pull_blocked', { ...git, reason: 'dirty', worktree: '/w/demo' }],
    ];
    expect(samples.map(([type, data]) => text(type, data))).toEqual([
      '访问 demo 的远端仓库 origin 出错：推送 main 到远端 origin 失败：Permission denied',
      '把 demo 的 main 推送到了远端仓库 origin（abcdef12）',
      '从远端仓库 origin 拉取了新提交，demo 的 main 快进了过去（aaaa1111 → bbbb）；之后的 Run 以它为基础',
      'demo 的 main 和远端仓库 origin 上的已经分叉（本地 aaaaaaaa，origin cccc3333），两边各有对方没有的提交，不会自动合并，要你手动合并后推送；在此之前不推送',
      'demo 的 main 和远端仓库 origin 上的已经分叉（本地 aaaaaaaa，origin cccc3333），两边各有对方没有的提交，不会自动合并，要你手动合并后推送；在此之前不推送',
      '远端仓库 origin 上有新提交，但 demo 的 main 检出在 /w/demo 有未提交的改动，没能快进；提交或丢弃这些改动后，下一轮检查会自动拉取',
    ]);
    // Without the remote's name it still says which repo.
    const { remoteName: _, ...unnamed } = git;
    expect(text('github.pushed', unnamed)).toBe('把 demo 的 main 推送到了远端仓库');
    expect(text('github.pulled', unnamed)).toBe(
      '从远端仓库拉取了新提交，demo 的 main 快进了过去；之后的 Run 以它为基础',
    );
    for (const [type, data] of samples) {
      const zh = text(type, data);
      expect(zh, type).not.toMatch(/GitHub|GitLab|issue/);
      // The same tone and link as GitHub's.
      const { platform: _p, remoteName: _r, ...github } = data;
      expect(globalEventTone(ev(type, data)), type).toBe(globalEventTone(ev(type, github)));
      expect(globalEventLink(ev(type, data)), type).toEqual(globalEventLink(ev(type, github)));
    }
    setLang('en');
    expect(
      samples.map(([type, data]) =>
        text(type, type === 'github.error' ? { ...data, message: 'Permission denied' } : data),
      ),
    ).toEqual([
      'A request to the remote origin of demo failed: Permission denied',
      'Pushed main of demo to the remote origin (abcdef12)',
      'Pulled new commits from the remote origin and fast-forwarded main of demo to them (aaaa1111 → bbbb); later Runs build on them',
      'Diverged from the remote origin: main of demo (local aaaaaaaa, origin cccc3333) and the one on the remote origin each have commits the other lacks, and they are not merged by themselves. Merge them by hand and push; until then nothing is pushed',
      'Diverged from the remote origin: main of demo (local aaaaaaaa, origin cccc3333) and the one on the remote origin each have commits the other lacks, and they are not merged by themselves. Merge them by hand and push; until then nothing is pushed',
      'The remote origin has new commits, but main of demo is checked out in /w/demo with uncommitted changes and could not be fast-forwarded; once they are committed or discarded, the next check pulls by itself',
    ]);
    expect(text('github.pushed', unnamed)).toBe('Pushed main of demo to the remote repository');
    for (const [type, data] of samples) {
      const en = text(type, type === 'github.error' ? { ...data, message: 'denied' } : data);
      expect(en, type).not.toMatch(/GitHub|GitLab|issue/);
      expect(en, type).not.toMatch(/[一-鿿]/);
    }
  });

  it("names the git remote in a local backlog repo's merge of a divergence (platform: git)", () => {
    const git = { platform: 'git', remoteName: 'origin', repo: 'demo', branch: 'main' };
    const pair = { ...git, local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const created = { ...pair, runId: 'run-7' };
    const merged = { ...pair, merge: 'dddddddd5555' };
    const { remoteName: _, ...unnamed } = git;
    expect(text('github.diverged_run', created)).toBe(
      'demo 的 main 和远端仓库 origin 上的分叉了（本地 aaaaaaaa，origin cccc3333），Master 自己没能合并，建了 Run run-7：由编码 Agent 合并远端仓库 origin 上的提交 cccc3333，评审并合并后推送到远端仓库 origin',
    );
    expect(text('github.diverged_run', git)).toBe(
      'demo 的 main 和远端仓库 origin 上的分叉了，Master 自己没能合并，建了一个 Run：由编码 Agent 合并远端仓库 origin 上的新提交，评审并合并后推送到远端仓库 origin',
    );
    expect(text('github.diverged_run', unnamed)).toBe(
      'demo 的 main 和远端仓库上的分叉了，Master 自己没能合并，建了一个 Run：由编码 Agent 合并远端仓库上的新提交，评审并合并后推送到远端仓库',
    );
    expect(text('github.merged_remote', merged)).toBe(
      'demo 的 main 和远端仓库 origin 上的分叉了，Master 自己合并了远端仓库 origin 上的新提交，仓库的检查通过后把分支快进到合并提交（本地 aaaaaaaa 和 origin cccc3333 → dddddddd），随后推送到远端仓库 origin',
    );
    for (const [type, data] of [
      ['github.diverged_run', created],
      ['github.merged_remote', merged],
    ] as const) {
      const zh = text(type, data);
      expect(zh, type).not.toMatch(/GitHub|GitLab|issue/);
      // No space between a Chinese word and 远端仓库.
      expect(zh, type).not.toMatch(/[一-鿿] 远端仓库/);
      // The same tone and link as GitHub's.
      const { platform: _p, remoteName: _r, ...github } = data;
      expect(globalEventTone(ev(type, data)), type).toBe(globalEventTone(ev(type, github)));
      expect(globalEventLink(ev(type, data)), type).toEqual(globalEventLink(ev(type, github)));
    }

    setLang('en');
    expect(text('github.diverged_run', created)).toBe(
      'Diverged from the remote origin: the Master could not merge main of demo (local aaaaaaaa, origin cccc3333) by itself, so it created Run run-7, whose coding agent merges commit cccc3333 from the remote origin; pushed to the remote origin once the Run is reviewed and merged',
    );
    expect(text('github.diverged_run', git)).toBe(
      'Diverged from the remote origin: the Master could not merge main of demo by itself, so it created a Run, whose coding agent merges the new commits from the remote origin; pushed to the remote origin once the Run is reviewed and merged',
    );
    expect(text('github.merged_remote', merged)).toBe(
      "main of demo had diverged from the remote origin: the Master merged the new commits from the remote origin, and with the repo's checks passing, fast-forwarded the branch to the merge (local aaaaaaaa and origin cccc3333 → dddddddd), to be pushed to the remote origin",
    );
    for (const [type, data] of [
      ['github.diverged_run', created],
      ['github.diverged_run', unnamed],
      ['github.merged_remote', merged],
    ] as const) {
      const en = text(type, data);
      expect(en, type).not.toMatch(/GitHub|GitLab|issue/);
      expect(en, type).not.toMatch(/[一-鿿]/);
    }
  });

  it("says how the Master's merge of a divergence went", () => {
    const pair = { repo: 'demo', branch: 'main', local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const conflict = { ...pair, conflict: true, files: ['a.ts', 'b.ts'] };
    const failed = {
      ...pair,
      failed: { command: 'npm test', kind: 'verify', exitCode: 1, timedOut: false },
    };
    const timedOut = {
      ...pair,
      failed: { command: 'npm ci', kind: 'setup', exitCode: null, timedOut: true },
    };
    const missing = { ...pair, failed: { command: 'npm test', kind: 'verify', missing: 'npm' } };
    const merged = { ...pair, merge: 'dddddddd5555' };
    expect(text('github.diverged', conflict)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），自动合并有冲突（a.ts、b.ts），要你手动合并；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.diverged', failed)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），自动合并后检查命令 `npm test` 没通过（退出码 1），要你手动合并；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.diverged', timedOut)).toContain(
      '自动合并后准备命令 `npm ci` 没通过（超时）',
    );
    expect(text('github.diverged', missing)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），自动合并后要运行的检查命令 `npm test` 在运行环境里找不到 npm；装好后下一轮检查会自动再合并，在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.merged_remote', merged)).toBe(
      'demo 的 main 和 GitHub 上的分叉了，Master 自己合并了 GitHub 上的新提交，仓库的检查通过后把分支快进到合并提交（本地 aaaaaaaa 和 GitHub cccc3333 → dddddddd），随后推送到 GitHub',
    );
    expect(globalEventTone(ev('github.merged_remote'))).toBe('neutral');
    const many = { ...pair, conflict: true, files: ['1', '2', '3', '4', '5', '6', '7'] };
    expect(text('github.diverged', many)).toContain('自动合并有冲突（1、2、3、4、5 等 7 个文件）');

    setLang('en');
    expect(text('github.diverged', conflict)).toBe(
      "Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and the Master's merge conflicts in a.ts, b.ts. Merge them by hand; until then nothing is pushed and the issues of completed Runs stay open",
    );
    expect(text('github.diverged', failed)).toBe(
      "Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and the verify command `npm test` failed on the Master's merge (exit code 1). Merge them by hand; until then nothing is pushed and the issues of completed Runs stay open",
    );
    expect(text('github.diverged', timedOut)).toContain(
      "the setup command `npm ci` failed on the Master's merge (timed out)",
    );
    expect(text('github.diverged', missing)).toBe(
      "Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and the verify command `npm test` to run on the Master's merge cannot find npm. Once it is installed, the next check merges by itself; until then nothing is pushed and the issues of completed Runs stay open",
    );
    expect(text('github.merged_remote', merged)).toBe(
      "main of demo had diverged from GitHub: the Master merged the new commits from GitHub, and with the repo's checks passing, fast-forwarded the branch to the merge (local aaaaaaaa and GitHub cccc3333 → dddddddd), to be pushed to GitHub",
    );
    expect(text('github.diverged', many)).toContain('in 1, 2, 3, 4, 5 and 2 more files');
    for (const data of [conflict, failed, timedOut, missing]) {
      expect(text('github.diverged', data)).not.toMatch(/[一-鿿]/);
    }
    expect(text('github.merged_remote', merged)).not.toMatch(/[一-鿿]/);
  });

  it("says what kept the checks of a divergence's merge from running in the repo's image", () => {
    const pair = { repo: 'demo', branch: 'main', local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const image = 'node:24';
    const check = { command: 'npm test', kind: 'verify' };
    const docker = {
      ...pair,
      failed: { ...check, missing: 'docker', container: 'docker', image },
    };
    const dockerAt = {
      ...pair,
      failed: { ...check, missing: '/opt/bin/docker', container: 'docker', image },
    };
    const noImage = {
      ...pair,
      failed: { ...check, exitCode: 125, missing: image, container: 'image', image, output: '' },
    };
    const noProgram = {
      ...pair,
      failed: { ...check, exitCode: 127, missing: 'npm', container: 'program', image, output: '' },
    };
    const at = 'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），';
    const until = '在此之前不推送，已完成 Run 的 issue 保持打开';
    expect(text('github.diverged', docker)).toBe(
      `${at}自动合并后要运行的检查命令 \`npm test\` 要在镜像 node:24 的容器里执行，本机找不到 docker；装好后下一轮检查会自动再合并，${until}`,
    );
    expect(text('github.diverged', dockerAt)).toContain('本机找不到 docker（/opt/bin/docker）');
    expect(text('github.diverged', noImage)).toBe(
      `${at}自动合并后要运行的检查命令 \`npm test\` 没能运行：docker 没能用镜像 node:24 运行容器（退出码 125）；处理好后下一轮检查会自动再合并，${until}`,
    );
    expect(text('github.diverged', noProgram)).toBe(
      `${at}自动合并后要运行的检查命令 \`npm test\` 在镜像 node:24 里找不到 npm；装好后下一轮检查会自动再合并，${until}`,
    );

    setLang('en');
    const atEn =
      'Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and ';
    const untilEn = 'until then nothing is pushed and the issues of completed Runs stay open';
    expect(text('github.diverged', docker)).toBe(
      `${atEn}the verify command \`npm test\` to run on the Master's merge runs in a container of the image node:24, and docker is not found on this machine. Once it is installed, the next check merges by itself; ${untilEn}`,
    );
    expect(text('github.diverged', dockerAt)).toContain(
      'docker (/opt/bin/docker) is not found on this machine',
    );
    expect(text('github.diverged', noImage)).toBe(
      `${atEn}the verify command \`npm test\` to run on the Master's merge did not run: docker could not run a container of the image node:24 (exit code 125). Once that is fixed, the next check merges by itself; ${untilEn}`,
    );
    expect(text('github.diverged', noProgram)).toBe(
      `${atEn}the verify command \`npm test\` to run on the Master's merge cannot find npm in the image node:24. Once it is installed, the next check merges by itself; ${untilEn}`,
    );
    for (const data of [docker, dockerAt, noImage, noProgram]) {
      expect(text('github.diverged', data)).not.toMatch(/[一-鿿]/);
    }
  });

  it('says when a divergence is handed to a Run the Master created to merge it', () => {
    const pair = { repo: 'demo', branch: 'main', local: 'aaaaaaaa1111', remote: 'cccc33334444' };
    const conflict = { ...pair, conflict: true, files: ['a.ts', 'b.ts'], runId: 'run-7' };
    const failed = {
      ...pair,
      failed: { command: 'npm test', kind: 'verify', exitCode: 1, timedOut: false },
      runId: 'run-7',
    };
    const created = { ...pair, runId: 'run-7' };
    expect(text('github.diverged', conflict)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），自动合并有冲突（a.ts、b.ts）；已交给 Run run-7 处理，不用你手动合并：编码 Agent 合并两边，评审并合并后推送；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.diverged', failed)).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），自动合并后检查命令 `npm test` 没通过（退出码 1）；已交给 Run run-7 处理，不用你手动合并：编码 Agent 合并两边，评审并合并后推送；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.diverged', { ...pair, runId: 'run-7' })).toBe(
      'demo 的 main 和 GitHub 上的已经分叉（本地 aaaaaaaa，GitHub cccc3333），两边各有对方没有的提交；已交给 Run run-7 处理，不用你手动合并：编码 Agent 合并两边，评审并合并后推送；在此之前不推送，已完成 Run 的 issue 保持打开',
    );
    expect(text('github.diverged_run', created)).toBe(
      'demo 的 main 和 GitHub 上的分叉了（本地 aaaaaaaa，GitHub cccc3333），Master 自己没能合并，建了 Run run-7：由编码 Agent 合并 GitHub 上的提交 cccc3333，评审并合并后推送到 GitHub',
    );
    expect(text('github.diverged_run', { repo: 'demo', branch: 'main' })).toBe(
      'demo 的 main 和 GitHub 上的分叉了，Master 自己没能合并，建了一个 Run：由编码 Agent 合并 GitHub 上的新提交，评审并合并后推送到 GitHub',
    );
    // Still worth a look while nothing is pushed; the Run it created is told by the same.
    expect(globalEventTone(ev('github.diverged', conflict))).toBe('attention');
    expect(globalEventTone(ev('github.diverged_run', created))).toBe('neutral');

    setLang('en');
    expect(text('github.diverged', conflict)).toBe(
      "Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and the Master's merge conflicts in a.ts, b.ts. Run run-7 takes it over, with nothing to merge by hand: its coding agent merges the two, pushed once the Run is reviewed and merged; until then nothing is pushed and the issues of completed Runs stay open",
    );
    expect(text('github.diverged', failed)).toBe(
      "Diverged from GitHub: main of demo (local aaaaaaaa, GitHub cccc3333) and the one on GitHub each have commits the other lacks, and the verify command `npm test` failed on the Master's merge (exit code 1). Run run-7 takes it over, with nothing to merge by hand: its coding agent merges the two, pushed once the Run is reviewed and merged; until then nothing is pushed and the issues of completed Runs stay open",
    );
    expect(text('github.diverged_run', created)).toBe(
      'Diverged from GitHub: the Master could not merge main of demo (local aaaaaaaa, GitHub cccc3333) by itself, so it created Run run-7, whose coding agent merges commit cccc3333 from GitHub; pushed to GitHub once the Run is reviewed and merged',
    );
    expect(text('github.diverged_run', {})).toBe(
      'Diverged from GitHub: the Master could not merge the target branch of a repo by itself, so it created a Run, whose coding agent merges the new commits from GitHub; pushed to GitHub once the Run is reviewed and merged',
    );
    for (const data of [conflict, failed, { ...pair, runId: 'run-7' }]) {
      expect(text('github.diverged', data)).not.toMatch(/[一-鿿]/);
    }
    for (const data of [created, {}]) {
      expect(text('github.diverged_run', data)).not.toMatch(/[一-鿿]/);
    }
  });

  it('says which direction a human gave a scout started by hand', () => {
    const manual = { scoutId: 's-1', repo: 'demo', trigger: 'manual' };
    expect(text('scout.started', { ...manual, goal: '支持导出报表' })).toBe(
      '手动开始侦察 demo，方向：支持导出报表',
    );
    expect(text('scout.started', { ...manual, goal: null })).toBe('手动开始侦察 demo');
    expect(text('scout.started', manual)).toBe('手动开始侦察 demo');
    setLang('en');
    expect(text('scout.started', { ...manual, goal: 'Export reports' })).toBe(
      'Started scouting demo by hand, with the direction: Export reports',
    );
    expect(text('scout.started', { ...manual, goal: null })).toBe('Started scouting demo by hand');
  });

  it('says which fallback agent a scout started with, and which agents were out of quota', () => {
    const auto = { scoutId: 's-2', repo: 'demo', trigger: 'auto' };
    expect(text('scout.started', { ...auto, agent: 'codex', fallbackFrom: ['claude'] })).toBe(
      '自动开始侦察 demo，用的是后备 Agent codex（claude 额度用尽）',
    );
    expect(
      text('scout.started', {
        ...auto,
        trigger: 'manual',
        goal: null,
        agent: 'grok',
        fallbackFrom: ['claude', 'codex'],
      }),
    ).toBe('手动开始侦察 demo，用的是后备 Agent grok（claude、codex 额度用尽）');
    // The scout's own agent, or no record of the agents before it: nothing to add.
    expect(text('scout.started', { ...auto, agent: 'claude' })).toBe('自动开始侦察 demo');
    expect(text('scout.started', { ...auto, agent: 'claude', fallbackFrom: [] })).toBe(
      '自动开始侦察 demo',
    );
    setLang('en');
    const en = text('scout.started', { ...auto, agent: 'grok', fallbackFrom: ['claude', 'codex'] });
    expect(en).toBe(
      'Started scouting demo by itself, with the fallback agent grok (claude, codex out of quota)',
    );
    expect(en).not.toMatch(/[一-鿿]/);
  });

  it('counts what a scout proposed, with English plurals', () => {
    const data = { repo: 'demo', created: 3, auto: 1, pending: 2 };
    expect(text('scout.completed', data)).toBe(
      '侦察 demo 完成，提出了 3 个 issue，其中 1 个自动采纳、2 个等人采纳',
    );
    expect(text('scout.completed', { repo: 'demo', created: 0 })).toBe(
      '侦察 demo 完成，没有提出新的 issue',
    );
    setLang('en');
    expect(text('scout.completed', data)).toBe(
      'Scouting demo finished and proposed 3 issues: 1 accepted automatically and 2 waiting for a human',
    );
    expect(text('scout.completed', { repo: 'demo', created: 1, auto: 1, pending: 0 })).toBe(
      'Scouting demo finished and proposed 1 issue: 1 accepted automatically',
    );
    expect(text('scout.failed', { repo: 'demo', message: 'timeout', streak: 3 })).toBe(
      'Scouting demo failed (3 times in a row): timeout',
    );
  });

  it("says a scout's agent could not reach its API, with the CLI's error, and that it waits", () => {
    const data = { scoutId: 's-1', repo: 'demo', agentId: 'claude', error: 'fetch failed' };
    expect(text('scout.unreachable', data)).toBe(
      '侦察 demo 的 Agent claude 连不上 API，不算失败，也不计入退避，等它恢复后再侦察：fetch failed',
    );
    expect(text('scout.unreachable', { repo: 'demo' })).toBe(
      '侦察 demo 的 Agent 连不上 API，不算失败，也不计入退避，等它恢复后再侦察',
    );
    // Not a failure: no red.
    expect(globalEventTone(ev('scout.unreachable', data))).toBe('neutral');
    setLang('en');
    expect(text('scout.unreachable', data)).toBe(
      'Agent claude scouting demo could not reach its API; not a failure and no back-off, scouting again once it is back: fetch failed',
    );
    expect(text('scout.unreachable', { repo: 'demo' })).toBe(
      'The agent scouting demo could not reach its API; not a failure and no back-off, scouting again once it is back',
    );
  });

  it('says which agent the API added to, changed in or deleted from agents.yaml', () => {
    const changed = (action: string) => text('agents.changed', { agent: 'codex', action });
    expect(changed('created')).toBe('在 agents.yaml 里新增了 Agent codex');
    expect(changed('updated')).toBe('修改了 agents.yaml 里的 Agent codex');
    expect(changed('deleted')).toBe('从 agents.yaml 里删除了 Agent codex');
    expect(text('agents.changed', {})).toBe('通过 API 改动了 agents.yaml 里的 Agent');
    expect(globalEventTone(ev('agents.changed', { agent: 'codex', action: 'deleted' }))).toBe(
      'neutral',
    );
    expect(globalEventLink(ev('agents.changed', { agent: 'codex', action: 'created' }))).toEqual({
      href: '#/agents',
      label: '查看 Agent',
    });
    setLang('en');
    expect(changed('created')).toBe('Added agent codex to agents.yaml');
    expect(changed('updated')).toBe('Changed agent codex in agents.yaml');
    expect(changed('deleted')).toBe('Deleted agent codex from agents.yaml');
    expect(text('agents.changed', {})).toBe('Changed an agent in agents.yaml through the API');
  });

  it("says an agent's outage was told, since when and the CLI's error, and that it is over", () => {
    const since = '2026-11-23T10:00:00Z';
    const told = { agentId: 'claude', since, error: 'fetch failed', scope: 'run' };
    const over = { agentId: 'claude', since, reachableAt: '2026-11-23T11:21:00Z' };
    const [from, to] = [formatTime(since, NOW), formatTime(over.reachableAt, NOW)];
    expect(text('agent.unreachable', told)).toBe(
      `Agent claude 从 ${from} 起一直连不上它的 API，已通知你；Run 和侦察都在原地等它恢复，不消耗重试和重做次数：fetch failed`,
    );
    expect(text('agent.reachable', over)).toBe(
      `Agent claude 又连上了 API：从 ${from} 到 ${to}，连不上了 1 小时 21 分；等着它的 Run 和侦察接着做`,
    );
    expect(text('agent.unreachable', {})).toBe(
      'Agent ? 一直连不上它的 API，已通知你；Run 和侦察都在原地等它恢复，不消耗重试和重做次数',
    );
    expect(text('agent.reachable', { agentId: 'claude' })).toBe(
      'Agent claude 又连上了 API；等着它的 Run 和侦察接着做',
    );
    // Worth a look while it lasts, not an error: nothing failed. Both lead to the Agents page.
    expect(globalEventTone(ev('agent.unreachable', told))).toBe('attention');
    expect(globalEventTone(ev('agent.reachable', over))).toBe('neutral');
    const agents = { href: '#/agents', label: '查看 Agent' };
    expect(globalEventLink(ev('agent.unreachable', told))).toEqual(agents);
    expect(globalEventLink(ev('agent.reachable', over))).toEqual(agents);
    setLang('en');
    expect(text('agent.unreachable', told)).toBe(
      `Agent claude has not reached its API since ${from}, and you were told; Runs and scouts wait for it in place, using up no retry or attempt: fetch failed`,
    );
    expect(text('agent.reachable', over)).toBe(
      `Agent claude reaches its API again: it could not from ${from} to ${to}, for 1h 21m; the Runs and scouts waiting for it go on`,
    );
    expect(globalEventLink(ev('agent.reachable', over))?.label).toBe('See the agents');
  });

  it('says an agent out of quota held work up and was told, how much, and when it was back', () => {
    const since = '2026-11-23T10:00:00Z';
    const until = '2026-11-23T15:01:00Z';
    const told = { agentId: 'claude', since, until, waitingRuns: 2, waitingScouts: 1 };
    const over = { agentId: 'claude', since, restoredAt: '2026-11-23T15:03:00Z' };
    const [from, back, to] = [since, until, over.restoredAt].map((iso) => formatTime(iso, NOW));
    expect(text('agent.quota_exhausted', told)).toBe(
      `Agent claude 从 ${from} 起额度用尽，预计 ${back} 恢复，有 2 个 Run、1 个侦察在等它，已通知你；它们在原地等，不消耗重试和重做次数`,
    );
    expect(text('agent.quota_exhausted', { ...told, waitingRuns: 0 })).toContain(
      '，有 1 个侦察在等它，',
    );
    expect(text('agent.quota_exhausted', {})).toBe(
      'Agent ? 额度用尽，有工作在等它，已通知你；它们在原地等，不消耗重试和重做次数',
    );
    expect(text('agent.quota_restored', over)).toBe(
      `Agent claude 额度已恢复：从 ${from} 到 ${to}，额度用尽了 5 小时 3 分；等着它的 Run 和侦察接着做`,
    );
    expect(text('agent.quota_restored', { agentId: 'claude' })).toBe(
      'Agent claude 额度已恢复；等着它的 Run 和侦察接着做',
    );
    // Worth a look while it lasts, not an error. Both lead to the Agents page.
    expect(globalEventTone(ev('agent.quota_exhausted', told))).toBe('attention');
    expect(globalEventTone(ev('agent.quota_restored', over))).toBe('neutral');
    const agents = { href: '#/agents', label: '查看 Agent' };
    expect(globalEventLink(ev('agent.quota_exhausted', told))).toEqual(agents);
    expect(globalEventLink(ev('agent.quota_restored', over))).toEqual(agents);
    setLang('en');
    expect(text('agent.quota_exhausted', told)).toBe(
      `Agent claude has been out of quota since ${from}, expected back at ${back}, and 2 Runs and 1 scout are waiting for it, so you were told; they wait in place, using up no retry or attempt`,
    );
    expect(text('agent.quota_exhausted', { ...told, waitingRuns: 1, waitingScouts: 0 })).toBe(
      `Agent claude has been out of quota since ${from}, expected back at ${back}, and 1 Run is waiting for it, so you were told; they wait in place, using up no retry or attempt`,
    );
    expect(text('agent.quota_restored', over)).toBe(
      `Agent claude has its quota back: it was out of quota from ${from} to ${to}, for 5h 3m; the Runs and scouts waiting for it go on`,
    );
  });

  it("says a repo's target branch broke by itself, where and how, and when it was fixed", () => {
    const broken = {
      repo: 'demo',
      commit: 'abcdef1234567890',
      phase: 'verify',
      command: 'npm test',
      outputTail: '\n1 failing\n',
    };
    const brokenAt = '2026-11-23T10:00:00Z';
    const fixed = { repo: 'demo', commit: '1234567890abcdef', brokenAt };
    // With its time, the fixed event says how long the branch was broken.
    const fixedAt = { type: 'repo.target_fixed', data: fixed, ts: '2026-11-23T11:21:00Z' };
    const from = formatTime(brokenAt, NOW);
    expect(text('repo.target_broken', broken)).toBe(
      'demo 的目标分支本身就坏了：Run 的检查命令 `npm test` 失败后，在它的提交 abcdef12 上另建干净的工作目录重新跑，同样失败，不是 Run 的改动弄坏的；目标分支前进后 Master 会在新提交上再跑这条命令，通过就记为修好',
    );
    expect(text('repo.target_broken', { ...broken, phase: 'setup', command: 'npm ci' })).toContain(
      'Run 的准备命令 `npm ci` 失败后',
    );
    expect(globalEventText(fixedAt, NOW)).toBe(
      `demo 的目标分支修好了：之前本身就失败的命令在新提交 12345678 上通过了；从 ${from} 起坏了 1 小时 21 分`,
    );
    expect(text('repo.target_fixed', fixed)).toBe(
      `demo 的目标分支修好了：之前本身就失败的命令在新提交 12345678 上通过了；从 ${from} 起坏着`,
    );
    expect(text('repo.target_fixed', { repo: 'demo' })).toBe(
      'demo 的目标分支修好了：之前本身就失败的命令在新提交上通过了',
    );
    // Broken is worth a look, fixed good news; both lead to the Repos page, the output folded.
    expect(globalEventTone(ev('repo.target_broken', broken))).toBe('attention');
    expect(globalEventTone(ev('repo.target_fixed', fixed))).toBe('success');
    const repos = { href: '#/repos', label: '查看仓库' };
    expect(globalEventLink(ev('repo.target_broken', broken))).toEqual(repos);
    expect(globalEventLink(ev('repo.target_fixed', fixed))).toEqual(repos);
    expect(globalEventDetail(ev('repo.target_broken', broken))).toBe('1 failing');
    expect(globalEventDetail(ev('repo.target_broken', { ...broken, outputTail: 5 }))).toBe('');
    expect(globalEventDetail(ev('repo.target_fixed', fixed))).toBe('');
    setLang('en');
    expect(text('repo.target_broken', broken)).toBe(
      "The target branch of demo is broken by itself: after the verify command `npm test` failed in a Run, it failed as well when run again on its commit abcdef12 in a clean worktree, so no Run's changes broke it; once the branch moves on, the Master runs the command again on the new commit and records the branch fixed when it passes",
    );
    expect(text('repo.target_broken', { repo: 'demo', phase: 'setup' })).toBe(
      "The target branch of demo is broken by itself: after a setup command failed in a Run, it failed as well when run again in a clean worktree, so no Run's changes broke it; once the branch moves on, the Master runs the command again on the new commit and records the branch fixed when it passes",
    );
    expect(globalEventText(fixedAt, NOW)).toBe(
      `The target branch of demo is fixed: the command that failed on it by itself passes on its new commit 12345678; it had been broken since ${from}, for 1h 21m`,
    );
    expect(globalEventLink(ev('repo.target_fixed', fixed))?.label).toBe('See the repos');
  });

  it('says a removed repo was taken out of the related repos of a repo that had it', () => {
    const data = { repo: 'web', repoId: 'repo-web', removed: 'repo-api', removedName: 'api' };
    expect(text('repo.related_removed', data)).toBe(
      '仓库 api 已移除，已从 web 的相关仓库中去掉；web 的 Agent 不再拿到它的快照',
    );
    // Without its name, the removed repo goes by its id; without either, in general words.
    expect(text('repo.related_removed', { ...data, removedName: '' })).toBe(
      '仓库 repo-api 已移除，已从 web 的相关仓库中去掉；web 的 Agent 不再拿到它的快照',
    );
    expect(text('repo.related_removed', { repo: 'web' })).toBe(
      '一个仓库已移除，已从 web 的相关仓库中去掉；web 的 Agent 不再拿到它的快照',
    );
    // Nothing went wrong; the Repos page shows the related repos left.
    expect(globalEventTone(ev('repo.related_removed', data))).toBe('neutral');
    expect(globalEventLink(ev('repo.related_removed', data))).toEqual({
      href: '#/repos',
      label: '查看仓库',
    });
    expect(globalEventDetail(ev('repo.related_removed', data))).toBe('');
    setLang('en');
    expect(text('repo.related_removed', data)).toBe(
      'Repo api was removed and taken out of the related repos of web; the agents of web no longer get a snapshot of it',
    );
    expect(text('repo.related_removed', {})).toBe(
      'A repo was removed and taken out of the related repos of a repo; the agents of a repo no longer get a snapshot of it',
    );
    expect(globalEventLink(ev('repo.related_removed', data))?.label).toBe('See the repos');
  });

  it('says a target branch broke by its CI on the code host, and its CI passing fixed it', () => {
    const broken = {
      repo: 'demo',
      commit: 'abcdef1234567890',
      phase: 'ci',
      command: 'build、test',
      outputTail: 'build: FAILURE https://ci.example/1',
    };
    const fixed = { repo: 'demo', commit: '1234567890abcdef', phase: 'ci' };
    // Recorded before the platform and checks were kept: the code host, the output folded.
    expect(text('repo.target_broken', broken)).toBe(
      'demo 的目标分支本身就坏了：在它的提交 abcdef12 上，平台上的 CI 没通过（build、test），不是本机的命令失败；平台上的 CI 在更新的提交上通过，就记为修好',
    );
    expect(text('repo.target_fixed', fixed)).toBe(
      'demo 的目标分支修好了：平台上的 CI 在新提交 12345678 上通过了',
    );
    for (const s of [text('repo.target_broken', broken), text('repo.target_fixed', fixed)]) {
      expect(s).not.toContain('重新跑');
      expect(s).not.toContain('再跑这条命令');
    }
    expect(globalEventTone(ev('repo.target_broken', broken))).toBe('attention');
    expect(globalEventDetail(ev('repo.target_broken', broken))).toBe(
      'build: FAILURE https://ci.example/1',
    );
    expect(globalEventChecks(ev('repo.target_broken', broken))).toBeNull();

    // As recorded now: the platform named, the checks listed and linked above the output.
    const checks = [
      { name: 'build', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' },
      { name: 'test', url: null, conclusion: 'FAILURE' },
    ];
    const onGitHub = { ...broken, platform: 'github', checks };
    expect(text('repo.target_broken', onGitHub)).toBe(
      'demo 的目标分支本身就坏了：在它的提交 abcdef12 上，GitHub 上的 CI 没通过（build、test），不是本机的命令失败；GitHub 上的 CI 在更新的提交上通过，就记为修好',
    );
    expect(globalEventChecks(ev('repo.target_broken', onGitHub))).toEqual([
      { name: 'build', href: 'https://github.com/me/demo/runs/1' },
      { name: 'test', href: null },
    ]);
    // The output still folded under them: it has the end of the failed checks' logs.
    expect(globalEventDetail(ev('repo.target_broken', onGitHub))).toBe(
      'build: FAILURE https://ci.example/1',
    );
    expect(text('repo.target_fixed', { ...fixed, platform: 'gitlab' })).toBe(
      'demo 的目标分支修好了：GitLab 上的 CI 在新提交 12345678 上通过了',
    );

    setLang('en');
    const en = { ...broken, command: 'build, test' };
    expect(text('repo.target_broken', en)).toBe(
      'The target branch of demo is broken by itself: the CI on the code host fails on its commit abcdef12 (build, test), no command of this machine; once the CI on the code host passes on a newer commit, the branch is recorded fixed',
    );
    expect(text('repo.target_fixed', fixed)).toBe(
      'The target branch of demo is fixed: the CI on the code host passes on its new commit 12345678',
    );
    const enGitHub = text('repo.target_broken', { ...onGitHub, command: 'build, test' });
    expect(enGitHub).toBe(
      'The target branch of demo is broken by itself: the CI on GitHub fails on its commit abcdef12 (build, test), no command of this machine; once the CI on GitHub passes on a newer commit, the branch is recorded fixed',
    );
    const enFixed = text('repo.target_fixed', { ...fixed, platform: 'gitlab' });
    expect(enFixed).toBe(
      'The target branch of demo is fixed: the CI on GitLab passes on its new commit 12345678',
    );
    for (const s of [text('repo.target_broken', en), text('repo.target_fixed', fixed), enGitHub]) {
      expect(s).not.toMatch(/[一-鿿]/);
      expect(s).not.toMatch(/clean worktree|runs the command again/);
    }
    expect(enFixed).not.toMatch(/[一-鿿]/);
  });

  it('names Gitea where its CI broke, fixed or changed a target branch, in Chinese and in English', () => {
    const test = {
      name: 'test',
      url: 'https://gitea.example.com/org/demo/actions/runs/7/jobs/22',
      conclusion: 'FAILURE',
    };
    const broken = {
      repo: 'demo',
      commit: 'abcdef1234567890',
      phase: 'ci',
      command: 'test',
      outputTail: `test: FAILURE ${test.url}`,
      platform: 'gitea',
      checks: [test],
    };
    const fixed = { repo: 'demo', commit: '1234567890abcdef', phase: 'ci', platform: 'gitea' };
    const ci = {
      repo: 'demo',
      commit: 'abcdef1234567890',
      state: 'failed',
      failed: [test],
      platform: 'gitea',
    };
    expect(text('repo.target_broken', broken)).toBe(
      'demo 的目标分支本身就坏了：在它的提交 abcdef12 上，Gitea 上的 CI 没通过（test），不是本机的命令失败；Gitea 上的 CI 在更新的提交上通过，就记为修好',
    );
    expect(globalEventChecks(ev('repo.target_broken', broken))).toEqual([
      { name: 'test', href: test.url },
    ]);
    expect(text('repo.target_fixed', fixed)).toBe(
      'demo 的目标分支修好了：Gitea 上的 CI 在新提交 12345678 上通过了',
    );
    expect(text('repo.target_ci', ci)).toBe(
      'demo 的目标分支在 Gitea 上的 CI 失败了（提交 abcdef12）：test',
    );
    setLang('en');
    const en = [
      text('repo.target_broken', broken),
      text('repo.target_fixed', fixed),
      text('repo.target_ci', ci),
    ];
    expect(en).toEqual([
      'The target branch of demo is broken by itself: the CI on Gitea fails on its commit abcdef12 (test), no command of this machine; once the CI on Gitea passes on a newer commit, the branch is recorded fixed',
      'The target branch of demo is fixed: the CI on Gitea passes on its new commit 12345678',
      'CI of the target branch of demo on Gitea failed (commit abcdef12): test',
    ]);
    for (const s of en) expect(s).not.toMatch(/[一-鿿]/);
  });

  it('lists the failed checks of a red CI and of a branch broken by it, linked to the code host', () => {
    const test = { name: 'test', url: 'https://ci.example/1', conclusion: 'FAILURE' };
    const evil = { name: 'evil', url: 'javascript:alert(1)', conclusion: 'FAILURE' };
    const ci = (state: string, failed: unknown[]) => ({
      repo: 'demo',
      commit: 'abcdef1234567890',
      state,
      failed,
    });
    expect(globalEventChecks(ev('repo.target_ci', ci('failed', [test, evil])))).toEqual([
      { name: 'test', href: 'https://ci.example/1' },
      // Only web pages are linked.
      { name: 'evil', href: null },
    ]);
    expect(globalEventChecks(ev('repo.target_ci', ci('pending', [test])))).toEqual([
      { name: 'test', href: 'https://ci.example/1' },
    ]);
    expect(globalEventChecks(ev('repo.target_ci', ci('passed', [])))).toBeNull();
    expect(globalEventChecks(ev('repo.target_ci', { repo: 'demo', state: 'red' }))).toBeNull();
    const filed = {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: 'abcdef1234567890',
      phase: 'ci',
      command: 'test',
      source: 'gitlab',
      issue: { number: 7, url: 'u' },
      auto: false,
      platform: 'gitlab',
      checks: [test],
    };
    expect(globalEventChecks(ev('repo.target_repair_filed', filed))).toEqual([
      { name: 'test', href: 'https://ci.example/1' },
    ]);
    // Other phases and events name no checks, whatever their data holds.
    expect(
      globalEventChecks(ev('repo.target_broken', { phase: 'verify', checks: [test] })),
    ).toBeNull();
    expect(globalEventChecks(ev('repo.target_fixed', { phase: 'ci', checks: [test] }))).toBeNull();
    expect(failedChecksTitle()).toBe('失败的检查：');
    setLang('en');
    expect(failedChecksTitle()).toBe('Failed checks: ');
  });

  it("says how the CI of a repo's target branch on its code host came to stand", () => {
    const test = { name: 'test', url: 'https://ci.example/1', conclusion: 'FAILURE' };
    const lint = { name: 'lint', url: null, conclusion: 'failed' };
    const ci = (state: string, failed: unknown[] = [], more: Record<string, unknown> = {}) => ({
      repo: 'demo',
      commit: 'abcdef1234567890',
      state,
      failed,
      ...more,
    });
    expect(text('repo.target_ci', ci('failed', [test, lint]))).toBe(
      'demo 的目标分支在 GitHub 上的 CI 失败了（提交 abcdef12）：test、lint',
    );
    expect(text('repo.target_ci', ci('pending'))).toBe(
      'demo 的目标分支在 GitHub 上的 CI 正在运行（提交 abcdef12）',
    );
    expect(text('repo.target_ci', ci('pending', [test], { platform: 'gitlab' }))).toBe(
      'demo 的目标分支在 GitLab 上的 CI 还在运行（提交 abcdef12），已有检查失败：test',
    );
    expect(text('repo.target_ci', ci('passed'))).toBe(
      'demo 的目标分支在 GitHub 上的 CI 通过了（提交 abcdef12）',
    );
    expect(text('repo.target_ci', ci('none'))).toBe(
      'demo 的目标分支在 GitHub 上的提交 abcdef12 没有 CI 检查',
    );
    expect(text('repo.target_ci', { repo: 'demo', state: 'red' })).toBe(
      'demo 的目标分支在 GitHub 上的 CI 有了变化',
    );
    // Red is worth a look, green good news; the others are news only. All lead to the Repos page.
    expect(globalEventTone(ev('repo.target_ci', ci('failed', [test])))).toBe('attention');
    expect(globalEventTone(ev('repo.target_ci', ci('passed')))).toBe('success');
    expect(globalEventTone(ev('repo.target_ci', ci('pending')))).toBe('neutral');
    expect(globalEventTone(ev('repo.target_ci', ci('none')))).toBe('neutral');
    expect(globalEventLink(ev('repo.target_ci', ci('failed')))).toEqual({
      href: '#/repos',
      label: '查看仓库',
    });
    setLang('en');
    expect(text('repo.target_ci', ci('failed', [test, lint]))).toBe(
      'CI of the target branch of demo on GitHub failed (commit abcdef12): test, lint',
    );
    expect(text('repo.target_ci', ci('pending', [test], { platform: 'gitlab' }))).toBe(
      'CI of the target branch of demo on GitLab is still running (commit abcdef12), and checks failed already: test',
    );
    expect(text('repo.target_ci', ci('passed'))).toBe(
      'CI of the target branch of demo on GitHub passed (commit abcdef12)',
    );
    expect(text('repo.target_ci', ci('none'))).toBe(
      'Commit abcdef12 of the target branch of demo on GitHub has no CI checks',
    );
    expect(text('repo.target_ci', {})).toBe('CI of the target branch of a repo on GitHub changed');
  });

  it('says the Master filed a requirement to fix a target branch, where, and whether it waits', () => {
    const base = {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: 'abcdef1234567890',
      phase: 'verify',
      command: 'npm test',
    };
    const issue = { ...base, source: 'github', issue: { number: 7, url: 'u' }, auto: false };
    const gitlab = { ...base, source: 'gitlab', issue: { number: 3, url: 'u' }, auto: true };
    const gitea = { ...base, source: 'gitea', issue: { number: 4, url: 'u' }, auto: false };
    const proposal = { ...base, source: 'backlog', proposalId: 'proposal-1', auto: true };
    expect(text('repo.target_repair_filed', issue)).toBe(
      'demo 的目标分支在提交 abcdef12 上本身就坏了（检查命令 `npm test` 失败），Master 在 GitHub 上开了修复它的 issue #7：没有自动采纳（仓库没开自动采纳，或当天的自动花费用完了），等人采纳，已通知你',
    );
    expect(text('repo.target_repair_filed', gitlab)).toBe(
      'demo 的目标分支在提交 abcdef12 上本身就坏了（检查命令 `npm test` 失败），Master 在 GitLab 上开了修复它的 issue #3：仓库开了自动采纳，直接采纳，不占当天的自动采纳额度',
    );
    expect(text('repo.target_repair_filed', gitea)).toBe(
      'demo 的目标分支在提交 abcdef12 上本身就坏了（检查命令 `npm test` 失败），Master 在 Gitea 上开了修复它的 issue #4：没有自动采纳（仓库没开自动采纳，或当天的自动花费用完了），等人采纳，已通知你',
    );
    expect(text('repo.target_repair_filed', { ...proposal, phase: 'setup' })).toBe(
      'demo 的目标分支在提交 abcdef12 上本身就坏了（准备命令 `npm test` 失败），Master 在本地提案池里建了修复它的提案：仓库开了自动采纳，直接采纳，不占当天的自动采纳额度',
    );
    expect(text('repo.target_repair_filed', { repo: 'demo' })).toBe(
      '为demo 的目标分支建了一条修复需求',
    );
    // One waiting for a human is worth a look; it leads to where the requirement is.
    expect(globalEventTone(ev('repo.target_repair_filed', issue))).toBe('attention');
    expect(globalEventTone(ev('repo.target_repair_filed', proposal))).toBe('neutral');
    expect(globalEventLink(ev('repo.target_repair_filed', issue))).toEqual({
      href: '#/issues',
      label: '查看需求',
    });
    expect(globalEventLink(ev('repo.target_repair_filed', proposal))).toEqual({
      href: '#/issues/proposals/proposal-1',
      label: '查看提案',
    });
    setLang('en');
    const english = [
      text('repo.target_repair_filed', issue),
      text('repo.target_repair_filed', gitlab),
      text('repo.target_repair_filed', gitea),
      text('repo.target_repair_filed', proposal),
      text('repo.target_repair_filed', { repo: 'demo' }),
    ];
    expect(english).toEqual([
      "The target branch of demo is broken by itself on commit abcdef12 (the verify command `npm test` fails), so the Master opened issue #7 on GitHub to fix it; not accepted automatically (the repo's auto-accept is off, or today's automatic spending was used up), it waits for a human, and you were told",
      "The target branch of demo is broken by itself on commit abcdef12 (the verify command `npm test` fails), so the Master opened issue #3 on GitLab to fix it: accepted at once under the repo's auto-accept, not counted toward today's auto-accept limit",
      "The target branch of demo is broken by itself on commit abcdef12 (the verify command `npm test` fails), so the Master opened issue #4 on Gitea to fix it; not accepted automatically (the repo's auto-accept is off, or today's automatic spending was used up), it waits for a human, and you were told",
      "The target branch of demo is broken by itself on commit abcdef12 (the verify command `npm test` fails), so the Master filed a local proposal to fix it: accepted at once under the repo's auto-accept, not counted toward today's auto-accept limit",
      'Filed a requirement to fix the target branch of demo',
    ]);
    expect(globalEventLink(ev('repo.target_repair_filed', proposal))?.label).toBe(
      'See the proposal',
    );
    expect(english.join('\n')).not.toMatch(/\p{Script=Han}/u);
  });

  it('says the requirement filed was for the CI checks failing on the code host (phase ci)', () => {
    const ci = {
      repo: 'demo',
      brokenAt: '2026-11-23T10:00:00Z',
      commit: 'abcdef1234567890',
      phase: 'ci',
      command: 'build、test',
      source: 'github',
      issue: { number: 7, url: 'u' },
      auto: true,
    };
    expect(text('repo.target_repair_filed', ci)).toBe(
      'demo 的目标分支在提交 abcdef12 上本身就坏了（平台上的 CI 没通过：build、test），Master 在 GitHub 上开了修复它的 issue #7：仓库开了自动采纳，直接采纳，不占当天的自动采纳额度',
    );
    // With the platform it was recorded with.
    expect(text('repo.target_repair_filed', { ...ci, platform: 'github' })).toContain(
      '（GitHub 上的 CI 没通过：build、test）',
    );
    setLang('en');
    const en = text('repo.target_repair_filed', { ...ci, command: 'build, test' });
    expect(en).toBe(
      "The target branch of demo is broken by itself on commit abcdef12 (the CI on the code host fails: build, test), so the Master opened issue #7 on GitHub to fix it: accepted at once under the repo's auto-accept, not counted toward today's auto-accept limit",
    );
    const enGitHub = text('repo.target_repair_filed', {
      ...ci,
      command: 'build, test',
      platform: 'github',
    });
    expect(enGitHub).toContain('(the CI on GitHub fails: build, test)');
    expect(en).not.toMatch(/\p{Script=Han}/u);
    expect(enGitHub).not.toMatch(/\p{Script=Han}/u);
  });

  it('says the requirement to fix a target branch fixed another way was closed, and its Run cancelled', () => {
    const base = { repo: 'demo', brokenAt: '2026-11-23T10:00:00Z', commit: '1234567890abcdef' };
    const issue = { ...base, issue: { number: 7, url: 'u' }, runId: 'run-1' };
    const proposal = { ...base, proposalId: 'proposal-1' };
    expect(text('repo.target_repair_closed', issue)).toBe(
      'demo 的目标分支已经在提交 12345678 上被别的方式修好，修复它的 issue #7 不再需要：留言说明后关闭为 not planned，它的 Run run-1 已取消',
    );
    expect(text('repo.target_repair_closed', proposal)).toBe(
      'demo 的目标分支已经在提交 12345678 上被别的方式修好，修复它的本地提案不再需要，已标为不再需要',
    );
    // It leads to the Issues page, where the requirement is: at the proposal for a local one.
    const issues = { href: '#/issues', label: '查看需求' };
    expect(globalEventLink(ev('repo.target_repair_closed', issue))).toEqual(issues);
    expect(globalEventLink(ev('repo.target_repair_closed', proposal))).toEqual({
      href: '#/issues/proposals/proposal-1',
      label: '查看提案',
    });
    expect(globalEventTone(ev('repo.target_repair_closed', proposal))).toBe('neutral');
    setLang('en');
    const english = [
      text('repo.target_repair_closed', issue),
      text('repo.target_repair_closed', proposal),
    ];
    expect(english).toEqual([
      'The target branch of demo was fixed another way on commit 12345678, so issue #7 to fix it is no longer needed: closed as not planned with a comment saying why; its Run run-1 was cancelled',
      'The target branch of demo was fixed another way on commit 12345678, so the local proposal to fix it was marked as no longer needed',
    ]);
    expect(english.join('\n')).not.toMatch(/\p{Script=Han}/u);
  });

  it("says how an agent's trial went, how long it took and what it cost", () => {
    const tried = (data: Record<string, unknown>) =>
      text('agent.trialed', { agent: 'coder', kind: null, costUsd: null, ...data });
    const worked = { ok: true, costUsd: 0.0123, durationMs: 12_400 };
    const noLogin = { ok: false, kind: 'auth', durationMs: 3000 };
    const missing = { ok: false, kind: 'not_installed', durationMs: 2 };
    expect(tried(worked)).toBe('试跑 Agent coder：成功，用时 12 秒，$0.01');
    expect(tried({ ok: true, durationMs: 9000 })).toBe(
      '试跑 Agent coder：成功，用时 9 秒，费用未知',
    );
    expect(tried(noLogin)).toBe('试跑 Agent coder 失败：没有登录或没有权限，用时 3 秒，费用未知');
    expect(tried({ ok: false, kind: 'timeout', costUsd: 0.2, durationMs: 180_000 })).toBe(
      '试跑 Agent coder 失败：超时，用时 3 分 0 秒，$0.20',
    );
    // Nothing was started: no time worth saying, nothing spent.
    expect(tried(missing)).toBe('试跑 Agent coder 失败：没有安装 CLI');
    // A kind it does not know yet still says it failed.
    expect(tried({ ok: false, kind: 'crashed', durationMs: 1000 })).toBe(
      '试跑 Agent coder 失败，用时 1 秒，费用未知',
    );
    expect(text('agent.trialed', {})).toBe('试跑了 Agent，费用未知');
    // A failure is worth a look, not an error: nothing else failed. Both lead to the Agents page.
    expect(globalEventTone(ev('agent.trialed', worked))).toBe('neutral');
    expect(globalEventTone(ev('agent.trialed', noLogin))).toBe('attention');
    expect(globalEventLink(ev('agent.trialed', noLogin))).toEqual({
      href: '#/agents',
      label: '查看 Agent',
    });
    setLang('en');
    expect(tried(worked)).toBe('Tried agent coder: it worked, took 12s, $0.01');
    expect(tried(noLogin)).toBe(
      'Trying agent coder failed: not logged in or not allowed, took 3s, cost unknown',
    );
    expect(tried({ ok: false, kind: 'rate_limited', costUsd: 0, durationMs: 4000 })).toBe(
      'Trying agent coder failed: out of quota or rate-limited, took 4s, $0',
    );
    expect(tried(missing)).toBe('Trying agent coder failed: CLI not installed');
    expect(text('agent.trialed', {})).toBe('Tried an agent, cost unknown');
    expect(globalEventLink(ev('agent.trialed', worked))?.label).toBe('See the agents');
  });

  it('says where a wrong access token came from and how many in a row, and when it was told', () => {
    const at = (failures: unknown) => ({ address: '203.0.113.7', failures });
    expect(text('api.login_failed', at(1))).toBe(
      '来自 203.0.113.7 的登录输错了访问令牌，连续第 1 次',
    );
    expect(text('api.login_failed', at(5))).toBe(
      '来自 203.0.113.7 的登录输错了访问令牌，连续第 5 次，已通知你',
    );
    expect(text('api.login_failed', at(6))).toBe(
      '来自 203.0.113.7 的登录输错了访问令牌，连续第 6 次',
    );
    expect(text('api.login_failed', {})).toBe('有登录输错了访问令牌');
    expect(text('api.login_failed', { address: 7, failures: 'many' })).toBe('有登录输错了访问令牌');
    // Worth a look from the first; red from as many in a row as are notified.
    expect(globalEventTone(ev('api.login_failed', at(1)))).toBe('attention');
    expect(globalEventTone(ev('api.login_failed', at(4)))).toBe('attention');
    expect(globalEventTone(ev('api.login_failed', at(5)))).toBe('danger');
    expect(globalEventTone(ev('api.login_failed', at(9)))).toBe('danger');
    expect(globalEventTone(ev('api.login_failed', {}))).toBe('attention');
    setLang('en');
    expect(text('api.login_failed', at(1))).toBe(
      'A login from 203.0.113.7 gave a wrong access token (1 in a row)',
    );
    expect(text('api.login_failed', at(5))).toBe(
      'A login from 203.0.113.7 gave a wrong access token (5 in a row), and you were told',
    );
    expect(text('api.login_failed', {})).toBe('A login gave a wrong access token');
  });

  it('says a change to the plan was dropped and why, the rest of the scout taken', () => {
    const data = {
      scoutId: 's-1',
      repo: 'demo',
      problems: [
        '追加的第 1 个子项（序号 3）不能替换第 2 个子项：它是收尾子项',
        '计划最多 8 个子项',
      ],
    };
    expect(text('scout.update_dropped', data)).toBe(
      '侦察 demo 时提出的计划调整不符合进行中迭代的计划，丢掉了这份调整，其余结果照常采用：追加的第 1 个子项（序号 3）不能替换第 2 个子项：它是收尾子项；计划最多 8 个子项',
    );
    // Without the problems, or with something else in their place, it still says what happened.
    expect(text('scout.update_dropped', { repo: 'demo', problems: 'x' })).toBe(
      '侦察 demo 时提出的计划调整不符合进行中迭代的计划，丢掉了这份调整，其余结果照常采用',
    );
    setLang('en');
    const en = {
      ...data,
      problems: [
        'step 3 cannot replace step 2: it is the closing step',
        'the plan would have 9 steps',
      ],
    };
    expect(text('scout.update_dropped', en)).toBe(
      'Scouting demo gave a change that does not fit the plan of the iteration under way; the change was dropped and the rest of the result taken as usual: step 3 cannot replace step 2: it is the closing step; the plan would have 9 steps',
    );
    expect(text('scout.update_dropped', { repo: 'demo' })).toBe(
      'Scouting demo gave a change that does not fit the plan of the iteration under way; the change was dropped and the rest of the result taken as usual',
    );
  });

  it('says a scout of the local backlog wrote proposals there rather than issues', () => {
    const data = { repo: 'demo', created: 3, auto: 1, pending: 2, backlog: true };
    expect(text('scout.completed', data)).toBe(
      '侦察 demo 完成，写入了 3 条本地提案，其中 1 条自动采纳、2 条等人采纳或拒绝',
    );
    expect(text('scout.completed', { repo: 'demo', created: 0, backlog: true })).toBe(
      '侦察 demo 完成，没有提出新的本地提案',
    );
    setLang('en');
    expect(text('scout.completed', data)).toBe(
      'Scouting demo finished with 3 proposals for the local backlog: 1 accepted automatically and 2 waiting for a human',
    );
    expect(text('scout.completed', { ...data, created: 1, auto: 0, pending: 1 })).toBe(
      'Scouting demo finished with 1 proposal for the local backlog: 1 waiting for a human',
    );
    expect(text('scout.completed', { repo: 'demo', created: 0, backlog: true })).toBe(
      'Scouting demo finished without proposing anything for the local backlog',
    );
  });

  it('says an iteration was accepted as a whole, by a human or not', () => {
    const data = { repo: 'demo', iterationId: 'iteration-1', issue: 20 };
    expect(text('iteration.auto_accepted', data)).toBe(
      '整批自动采纳了 demo 的迭代 #20，子 issue 按依赖顺序开工',
    );
    expect(text('iteration.accepted', data)).toBe(
      'demo 的迭代 #20 已整批采纳，子 issue 按依赖顺序开工',
    );
    setLang('en');
    expect(text('iteration.auto_accepted', data)).toBe(
      'Accepted iteration #20 of demo automatically as a whole; its sub-issues start in the order of their dependencies',
    );
    expect(text('iteration.accepted', { repo: 'demo' })).toBe(
      'Iteration of demo was accepted as a whole; its sub-issues start in the order of their dependencies',
    );
  });

  it('says where a step of an iteration stands now, and that an iteration is done and what it used', () => {
    const step = { repo: 'demo', iterationId: 'iteration-1', issue: 20, position: 2, child: 22 };
    expect(text('iteration.child_status', { ...step, status: 'running' })).toBe(
      'demo 的迭代 #20：第 2 步（#22）开工了',
    );
    expect(text('iteration.child_status', { ...step, status: 'waiting' })).toBe(
      'demo 的迭代 #20：第 2 步（#22）在等它依赖的步骤完成',
    );
    const done = { repo: 'demo', iterationId: 'iteration-1', issue: 20, costUsd: 1.5, runs: 4 };
    expect(text('iteration.completed', done)).toBe(
      'demo 的迭代 #20 全部完成：用了 4 个 Run，共 $1.50；总结发在了迭代 issue 上',
    );
    setLang('en');
    expect(text('iteration.child_status', { ...step, status: 'done' })).toBe(
      'Iteration #20 of demo: step 2 (#22) is done',
    );
    expect(text('iteration.child_status', { repo: 'demo', status: 'mystery' })).toBe(
      'Iteration of demo: a step changed',
    );
    expect(text('iteration.completed', done)).toBe(
      'Iteration #20 of demo is done: 4 Runs, $1.50 in all; its summary is posted on the iteration issue',
    );
    expect(text('iteration.completed', { repo: 'demo', runs: 1 })).toBe(
      'An iteration of demo is done: 1 Run',
    );
  });

  it('says an iteration got blocked and by which step, and that it goes on again', () => {
    const at = { repo: 'demo', iterationId: 'iteration-1', issue: 20 };
    const step = { ...at, position: 2, child: 22 };
    expect(text('iteration.blocked', { ...step, reason: 'failed' })).toBe(
      'demo 的迭代 #20 受阻：第 2 步（#22）用完重做次数后失败了，依赖它的步骤开不了工；侦察下次会换个做法替换它',
    );
    expect(text('iteration.blocked', { ...step, reason: 'dropped' })).toBe(
      'demo 的迭代 #20 受阻：第 2 步（#22）被人关成了不做，依赖它的步骤开不了工；侦察下次会换个做法替换它',
    );
    expect(text('iteration.unblocked', at)).toBe('demo 的迭代 #20 不再受阻，接着按依赖开工');
    expect(globalEventTone(ev('iteration.blocked', step))).toBe('attention');
    expect(globalEventTone(ev('iteration.unblocked', at))).toBe('neutral');
    setLang('en');
    expect(text('iteration.blocked', { ...step, reason: 'failed' })).toBe(
      'Iteration #20 of demo is blocked: step 2 (#22) failed after using up its attempts, so the steps depending on it cannot start; the next scout replaces it with another approach',
    );
    expect(text('iteration.blocked', { repo: 'demo' })).toBe(
      'Iteration of demo is blocked: a step was not done, so the steps depending on it cannot start; the next scout replaces it with another approach',
    );
    expect(text('iteration.unblocked', at)).toBe(
      'Iteration #20 of demo is no longer blocked and goes on in the order of its dependencies',
    );
  });

  it('says a human turned an iteration down, and a scout changed its plan', () => {
    const at = { repo: 'demo', iterationId: 'iteration-1', issue: 20 };
    expect(text('iteration.cancelled', { ...at, dropped: [2, 3], pending: false })).toBe(
      'demo 的迭代 #20 被人关掉了，2 个没完成的子项随之关成不做',
    );
    expect(text('iteration.cancelled', { ...at, dropped: [1, 2, 3], pending: true })).toBe(
      'demo 等采纳的迭代 #20 被人关掉了，3 个没完成的子项随之关成不做',
    );
    expect(text('iteration.cancelled', { ...at, dropped: [], pending: false })).toBe(
      'demo 的迭代 #20 被人关掉了',
    );
    const changed = {
      ...at,
      scoutId: 'scout-1',
      added: [5, 6],
      replaced: [{ position: 2, by: 5 }],
      leftOut: 1,
    };
    expect(text('iteration.adjusted', changed)).toBe(
      '侦察调整了 demo 的迭代 #20 的计划：补上 2 步，其中 1 步替换没做成的步骤，1 步没能加上',
    );
    expect(text('iteration.adjusted', { ...at, added: [5], replaced: [], leftOut: 0 })).toBe(
      '侦察调整了 demo 的迭代 #20 的计划：补上 1 步',
    );
    setLang('en');
    expect(text('iteration.cancelled', { ...at, dropped: [3], pending: true })).toBe(
      'Iteration #20 of demo, waiting to be accepted, was closed by a human; its 1 step not done was closed as not planned with it',
    );
    expect(text('iteration.cancelled', { ...at, dropped: [2, 3], pending: false })).toBe(
      'Iteration #20 of demo was closed by a human; its 2 steps not done were closed as not planned with it',
    );
    expect(text('iteration.adjusted', changed)).toBe(
      'A scout changed the plan of iteration #20 of demo: 2 steps added, 1 of them replacing a step that was not done; 1 step left out',
    );
    expect(text('iteration.adjusted', { repo: 'demo', added: [] })).toBe(
      'A scout changed the plan of an iteration of demo',
    );
  });

  it('tells an iteration of the local backlog by its steps being proposals, decided on the dashboard', () => {
    const at = { repo: 'demo', iterationId: 'iteration-1', backlog: true };
    expect(text('iteration.auto_accepted', at)).toBe(
      '整批自动采纳了 demo 的一个本地迭代，子项按依赖顺序开工',
    );
    expect(text('iteration.accepted', at)).toBe(
      'demo 的一个本地迭代已整批采纳，子项按依赖顺序开工',
    );
    expect(text('iteration.blocked', { ...at, position: 2, reason: 'failed' })).toBe(
      'demo 的迭代受阻：第 2 步没有做成（Run 用完重做次数后仍然失败、被终止，或需求评估结论为不做），依赖它的步骤开不了工；侦察下次会换个做法替换它',
    );
    const rejected = { ...at, dropped: [1, 2], pending: true, reason: '现在不做' };
    expect(text('iteration.cancelled', rejected)).toBe(
      '拒绝了 demo 的一个本地迭代，它的子项随之拒绝，理由：现在不做；之后的侦察会看到这条理由',
    );
    expect(text('iteration.cancelled', { ...at, dropped: [2, 3], pending: false })).toBe(
      'demo 的一个本地迭代被人在看板上终止了，2 个没完成的子项随之不做',
    );
    setLang('en');
    const english = [
      text('iteration.auto_accepted', at),
      text('iteration.accepted', at),
      text('iteration.blocked', { ...at, position: 2, reason: 'failed' }),
      text('iteration.cancelled', { ...rejected, reason: 'not now' }),
      text('iteration.cancelled', { ...at, dropped: [3], pending: false }),
    ];
    expect(english).toEqual([
      'Accepted a local iteration of demo automatically as a whole; its steps start in the order of their dependencies',
      'A local iteration of demo was accepted as a whole; its steps start in the order of their dependencies',
      'Iteration of demo is blocked: step 2 was not done (its Runs failed until its attempts were used up, its Run was terminated, or its assessment dropped it), so the steps depending on it cannot start; the next scout replaces it with another approach',
      'Rejected a local iteration of demo, its steps with it, because: not now; later scouts are shown the reason',
      'A local iteration of demo was cancelled on the dashboard; its 1 step not done was dropped with it',
    ]);
    expect(english.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('says a local proposal was accepted, by a human or not, or rejected and why', () => {
    const accepted = { repo: 'demo', proposalId: 'proposal-1', runId: 'run-7' };
    expect(text('proposal.auto_accepted', accepted)).toBe(
      '自动采纳了 demo 的一条本地提案，用它的正文建了 Run run-7',
    );
    expect(text('proposal.accepted', accepted)).toBe(
      '采纳了 demo 的一条本地提案，用它的正文建了 Run run-7',
    );
    const rejected = { repo: 'demo', proposalId: 'proposal-1', reason: '和已有的重复' };
    expect(text('proposal.rejected', rejected)).toBe(
      '拒绝了 demo 的一条本地提案，理由：和已有的重复；之后的侦察会看到这条理由',
    );
    expect(text('proposal.accepted', {})).toBe(
      '采纳了 某个仓库 的一条本地提案，用它的正文建了 Run',
    );
    setLang('en');
    expect(text('proposal.auto_accepted', accepted)).toBe(
      'Accepted a local proposal of demo automatically and created Run run-7 from its text',
    );
    expect(text('proposal.accepted', accepted)).toBe(
      'Accepted a local proposal of demo and created Run run-7 from its text',
    );
    expect(text('proposal.rejected', { ...rejected, reason: 'a duplicate' })).toBe(
      'Rejected a local proposal of demo because: a duplicate; later scouts are shown the reason',
    );
    expect(text('proposal.rejected', { repo: 'demo' })).toBe(
      'Rejected a local proposal of demo; later scouts are shown it with the reason',
    );
  });

  it('says a human wrote a requirement, started at once or kept for later', () => {
    const written = { repo: 'demo', proposalId: 'proposal-1', author: 'human' };
    expect(text('proposal.created', { ...written, started: true })).toBe(
      '有人给 demo 写了一条需求，马上开工',
    );
    expect(text('proposal.created', { ...written, started: false })).toBe(
      '有人给 demo 写了一条需求，先存在本地提案里，等人采纳后开工',
    );
    expect(text('proposal.created', {})).toBe('有人给 某个仓库 写了一条需求，存进了本地提案');
    expect(globalEventLink(ev('proposal.created', written))?.href).toBe('#/issues');
    setLang('en');
    expect(text('proposal.created', { ...written, started: true })).toBe(
      'A human wrote a requirement for demo, to start at once',
    );
    expect(text('proposal.created', { ...written, started: false })).toBe(
      'A human wrote a requirement for demo, kept in the local backlog until a human accepts it',
    );
  });

  it("says the Master filed and accepted a local proposal to fix the target branch, not a human's", () => {
    const filed = { repo: 'demo', proposalId: 'proposal-1', author: 'master', targetRepair: true };
    const accepted = { repo: 'demo', proposalId: 'proposal-1', runId: 'run-7', targetRepair: true };
    expect(text('proposal.created', filed)).toBe(
      'demo 的目标分支坏了，Master 在本地提案里建了一条修复它的提案',
    );
    expect(text('proposal.auto_accepted', accepted)).toBe(
      '自动采纳了 demo 修复目标分支的本地提案（不占当天的自动采纳额度），用它的正文建了 Run run-7',
    );
    expect(text('proposal.accepted', accepted)).toBe(
      '采纳了 demo 修复目标分支的本地提案，用它的正文建了 Run run-7',
    );
    setLang('en');
    const english = [
      text('proposal.created', filed),
      text('proposal.auto_accepted', accepted),
      text('proposal.accepted', accepted),
    ];
    expect(english).toEqual([
      'The target branch of demo is broken; the Master added a proposal to fix it to the local backlog',
      "Accepted the local proposal to fix the target branch of demo automatically (not counted toward today's auto-accept limit) and created Run run-7 from its text",
      'Accepted the local proposal to fix the target branch of demo and created Run run-7 from its text',
    ]);
    expect(english.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('says a human edited a local proposal, naming what they changed but not the text', () => {
    const edited = { repo: 'demo', proposalId: 'proposal-1' };
    expect(text('proposal.edited', { ...edited, fields: ['title', 'what', 'risk'] })).toBe(
      '有人改了 demo 的一条本地提案：改了标题、要做什么、风险',
    );
    expect(
      text('proposal.edited', {
        ...edited,
        fields: ['why', 'evidence', 'acceptance', 'category', 'size'],
      }),
    ).toBe('有人改了 demo 的一条本地提案：改了为什么、证据、验收标准、类别、大小');
    // A field it does not know keeps its name; missing or empty fields fall back to a sentence.
    expect(text('proposal.edited', { ...edited, fields: ['title', 'deadline'] })).toBe(
      '有人改了 demo 的一条本地提案：改了标题、deadline',
    );
    expect(text('proposal.edited', { ...edited, fields: [] })).toBe('有人改了 demo 的一条本地提案');
    expect(text('proposal.edited', {})).toBe('有人改了 某个仓库 的一条本地提案');
    expect(globalEventLink(ev('proposal.edited', edited))?.href).toBe('#/issues');
    setLang('en');
    expect(text('proposal.edited', { ...edited, fields: ['title', 'what', 'acceptance'] })).toBe(
      'A human edited a local proposal of demo: changed its title, what to do, acceptance criteria',
    );
    expect(text('proposal.edited', edited)).toBe('A human edited a local proposal of demo');
  });

  it('says a failed local proposal is redone, when and as which attempt, or given up', () => {
    const redoAt = '2026-11-23T13:00:00Z';
    const scheduled = {
      repo: 'demo',
      proposalId: 'proposal-1',
      runId: 'run-1',
      attempt: 2,
      maxAttempts: 3,
      redoAt,
    };
    expect(text('proposal.redo_scheduled', scheduled)).toBe(
      `demo 一条本地提案的 Run run-1 失败了，预计 ${formatTime(redoAt)} 带着失败原因自动重做，开始第 2/3 次尝试`,
    );
    const redone = {
      repo: 'demo',
      runId: 'run-2',
      failedRunId: 'run-1',
      attempt: 2,
      maxAttempts: 3,
    };
    expect(text('proposal.redone', redone)).toBe(
      '自动重做了 demo 一条失败的本地提案：Run run-2（第 2/3 次尝试），带着之前每次失败的原因',
    );
    expect(text('proposal.failed', { repo: 'demo', attempts: 3, maxAttempts: 3 })).toBe(
      'demo 的一条本地提案失败 3 次，达到尝试次数上限（max_run_attempts），不再自动重做；之后的侦察会看到每次失败的原因',
    );
    setLang('en');
    expect(text('proposal.redo_scheduled', scheduled)).toBe(
      `Run run-1 of a local proposal of demo failed; it is redone automatically with the reason at ${formatTime(redoAt)}, as attempt 2 of 3`,
    );
    expect(text('proposal.redone', redone)).toBe(
      'Redid a failed local proposal of demo automatically: Run run-2 (attempt 2 of 3), told why each earlier attempt failed',
    );
    expect(text('proposal.failed', { repo: 'demo', attempts: 1, maxAttempts: 1 })).toBe(
      'A local proposal of demo failed once, all the attempts it gets (max_run_attempts), and is not redone any more; later scouts are shown why each attempt failed',
    );
  });

  it('says a human started a failed local proposal or step over', () => {
    const restarted = { repo: 'demo', runId: 'run-4', attempts: 3, maxAttempts: 3 };
    expect(text('proposal.restarted', restarted)).toBe(
      '重新开始了 demo 一条失败的本地提案（之前失败 3 次）：次数从头算，最多 3 次，建了 Run run-4，带着之前每次失败的原因',
    );
    const step = { repo: 'demo', iterationId: 'iteration-1', attempts: 1 };
    expect(text('proposal.restarted', step)).toBe(
      '重新开始了 demo 迭代里一步失败的本地提案（之前失败 1 次）：次数从头算',
    );
    setLang('en');
    expect(text('proposal.restarted', restarted)).toBe(
      'Started a failed local proposal of demo over (it had failed 3 times): its attempts count from 1 again, 3 at most, with Run run-4, told why each earlier attempt failed',
    );
    expect(text('proposal.restarted', step)).toBe(
      'Started a failed step of an iteration of demo over (it had failed once): its attempts count from 1 again',
    );
  });

  it('describes every global event in both languages, without Chinese left in English', () => {
    for (const [type, data] of SAMPLES) {
      expect(text(type, data), type).toBeTruthy();
    }
    setLang('en');
    for (const [type, data] of SAMPLES) {
      const s = text(type, data);
      expect(s, type).toBeTruthy();
      expect(s, type).not.toMatch(/[一-鿿]/);
    }
  });

  it('falls back to a general sentence when the data lacks fields, and never throws', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      for (const [type] of SAMPLES) {
        if (type === 'master.working') continue;
        expect(text(type, {}), type).toBeTruthy();
        expect(text(type, { repo: 5, message: null, pid: 'x', bytes: 'big' }), type).toBeTruthy();
      }
    }
    setLang('en');
    expect(text('logs.pruned', {})).toBe(
      "Deleted raw logs past retention; the agent output on each Run's page is not affected",
    );
    expect(text('github.error', {})).toBe('GitHub request failed');
    expect(text('scout.failed', {})).toBe('Scouting a repo failed');
  });

  it('returns null for types it does not know, so the page shows the raw data', () => {
    expect(text('something.new', { a: 1 })).toBeNull();
    expect(text('run.status', { status: 'running' })).toBeNull();
    // The work switch without a state says nothing it can word.
    expect(text('master.working', {})).toBeNull();
  });
});

describe('globalEventTone', () => {
  it('marks errors red and what is worth a look orange', () => {
    for (const type of [
      'github.error',
      'notify.webhook_failed',
      'notify.system_failed',
      'config.reload_failed',
      'upgrade.failed',
      'scout.failed',
      'proposal.failed',
    ]) {
      expect(globalEventTone(ev(type)), type).toBe('danger');
    }
    for (const type of ['proposal.redo_scheduled', 'proposal.redone', 'proposal.restarted']) {
      expect(globalEventTone(ev(type)), type).toBe('neutral');
    }
    for (const type of [
      'master.restarted',
      'master.node_missing',
      'master.keep_awake_unavailable',
      'store.backup_restored',
      'scout.update_dropped',
    ]) {
      expect(globalEventTone(ev(type)), type).toBe('attention');
    }
    expect(globalEventTone(ev('config.reloaded', { errors: 1 }))).toBe('attention');
    expect(globalEventTone(ev('config.reloaded', { errors: 0 }))).toBe('neutral');
    for (const type of ['logs.pruned', 'upgrade.done', 'scout.completed', 'something.new']) {
      expect(globalEventTone(ev(type)), type).toBe('neutral');
    }
  });
});

describe('globalEventLink', () => {
  it('links scouts and auto-accepted proposals to the Issues page', () => {
    const issues = { href: '#/issues', label: '查看需求' };
    expect(globalEventLink(ev('scout.completed'))).toEqual(issues);
    expect(globalEventLink(ev('scout.failed'))).toEqual(issues);
    expect(globalEventLink(ev('scout.update_dropped'))).toEqual(issues);
    expect(globalEventLink(ev('issue.auto_accepted'))).toEqual(issues);
    expect(globalEventLink(ev('iteration.auto_accepted'))).toEqual(issues);
    expect(globalEventLink(ev('iteration.accepted'))).toEqual(issues);
    expect(globalEventLink(ev('logs.pruned'))).toBeNull();
    expect(globalEventLink(ev('master.restarted'))).toBeNull();
    setLang('en');
    expect(globalEventLink(ev('scout.completed'))).toEqual({
      href: '#/issues',
      label: 'See issues',
    });
  });

  it('links iteration events to the iteration, and those recorded without one to Issues', () => {
    const page = { href: '#/iterations/iteration-7', label: '查看迭代' };
    for (const type of [
      'iteration.accepted',
      'iteration.auto_accepted',
      'iteration.child_status',
      'iteration.blocked',
      'iteration.unblocked',
      'iteration.adjusted',
      'iteration.completed',
      'iteration.cancelled',
    ]) {
      expect(globalEventLink(ev(type, { repo: 'demo', iterationId: 'iteration-7' }))).toEqual(page);
    }
    expect(globalEventLink(ev('iteration.blocked', { iterationId: '' }))).toEqual({
      href: '#/issues',
      label: '查看需求',
    });
    // Not an iteration's event, even with an iterationId.
    expect(globalEventLink(ev('scout.completed', { iterationId: 'iteration-7' }))).toEqual({
      href: '#/issues',
      label: '查看需求',
    });
    setLang('en');
    expect(globalEventLink(ev('iteration.completed', { iterationId: 'iteration-7' }))).toEqual({
      href: '#/iterations/iteration-7',
      label: 'See the iteration',
    });
  });

  it('links an accepted local proposal to its Run, and a rejected one to the Issues page', () => {
    const run = { href: '#/runs/run-7', label: '查看 Run' };
    const issues = { href: '#/issues', label: '查看需求' };
    expect(globalEventLink(ev('proposal.auto_accepted', { runId: 'run-7' }))).toEqual(run);
    expect(globalEventLink(ev('proposal.accepted', { runId: 'run-7' }))).toEqual(run);
    expect(globalEventLink(ev('proposal.accepted'))).toEqual(issues);
    expect(globalEventLink(ev('proposal.rejected', { reason: 'x' }))).toEqual(issues);
    // A redo to its new Run; a failure to the proposal, which lists every attempt.
    expect(globalEventLink(ev('proposal.redone', { runId: 'run-7' }))).toEqual(run);
    // Started over by a human: to the new Run, a step's too.
    expect(
      globalEventLink(ev('proposal.restarted', { runId: 'run-7', iterationId: 'iteration-1' })),
    ).toEqual(run);
    expect(globalEventLink(ev('proposal.redo_scheduled', { runId: 'run-7' }))).toEqual(issues);
    expect(globalEventLink(ev('proposal.failed', { runId: 'run-7' }))).toEqual(issues);
    setLang('en');
    expect(globalEventLink(ev('proposal.rejected'))).toEqual({
      href: '#/issues',
      label: 'See issues',
    });
  });

  it('links a divergence handed to a Run, and the Run created for it, to that Run', () => {
    const run = { href: '#/runs/run-7', label: '查看 Run' };
    expect(globalEventLink(ev('github.diverged', { conflict: true, runId: 'run-7' }))).toEqual(run);
    expect(globalEventLink(ev('github.diverged_run', { runId: 'run-7' }))).toEqual(run);
    // For a human to merge: no Run to see.
    expect(globalEventLink(ev('github.diverged', { conflict: true }))).toBeNull();
    expect(globalEventLink(ev('github.diverged_run'))).toBeNull();
    expect(globalEventLink(ev('github.pushed', { runId: 'run-7' }))).toBeNull();
    setLang('en');
    expect(globalEventLink(ev('github.diverged_run', { runId: 'run-7' }))).toEqual({
      href: '#/runs/run-7',
      label: 'See the Run',
    });
  });
});

describe('event pages', () => {
  const row = (id: number): EventRow => ({
    id,
    runId: null,
    ts: '2026-11-23T00:00:00Z',
    type: 'x',
    data: {},
  });
  const rows = (...ids: number[]) => ids.map(row);
  const ids = (p: { events: EventRow[] }) => p.events.map((e) => e.id);

  it('starts from the newest page; a short page is all there is', () => {
    expect(withLatest(null, rows(9, 8, 7), 3)).toEqual({ events: rows(9, 8, 7), complete: false });
    expect(withLatest(null, rows(9, 8), 3)).toEqual({ events: rows(9, 8), complete: true });
    expect(withLatest(null, [], 3)).toEqual({ events: [], complete: true });
  });

  it('appends older pages and knows when the oldest is loaded', () => {
    let pages = withLatest(null, rows(9, 8, 7), 3);
    pages = withOlder(pages, 7, rows(6, 5, 4), 3);
    expect(ids(pages)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(pages.complete).toBe(false);
    pages = withOlder(pages, 4, rows(2), 3);
    expect(ids(pages)).toEqual([9, 8, 7, 6, 5, 4, 2]);
    expect(pages.complete).toBe(true);
  });

  it('merges a reloaded newest page with the older pages, each event once', () => {
    let pages = withLatest(null, rows(9, 8, 7), 3);
    pages = withOlder(pages, 7, rows(6, 5, 4), 3);
    pages = withLatest(pages, rows(11, 10, 9), 3);
    expect(ids(pages)).toEqual([11, 10, 9, 8, 7, 6, 5, 4]);
    expect(pages.complete).toBe(false);
    // A short newest page reaches the oldest event.
    pages = withLatest(withLatest(null, rows(3, 2), 3), rows(4, 3, 2), 5);
    expect(ids(pages)).toEqual([4, 3, 2]);
    expect(pages.complete).toBe(true);
  });

  it('starts over when a full newest page no longer reaches what is loaded', () => {
    let pages = withLatest(null, rows(9, 8, 7), 3);
    pages = withOlder(pages, 7, rows(6, 5, 4), 3);
    pages = withLatest(pages, rows(15, 14, 13), 3);
    expect(ids(pages)).toEqual([15, 14, 13]);
    expect(pages.complete).toBe(false);
  });

  it('drops an older page that no longer joins on', () => {
    const pages = withLatest(null, rows(15, 14, 13), 3);
    expect(withOlder(pages, 7, rows(6, 5, 4), 3)).toBe(pages);
  });
});
