import { afterEach, describe, expect, it } from 'vitest';
import type {
  RepoSourceView,
  RepoTrial,
  RepoTrialResult,
  RepoTrialService,
} from '../../../src/api/types.js';
import { REPO_SOURCE_DEFAULTS } from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import type { RepoContainer, RepoServe } from '../../../src/store/types.js';
import {
  backToStepLabel,
  commandsWarning,
  detectsOnEntry,
  ONBOARD_STEPS,
  type OnboardState,
  onboardBack,
  onboardCanGoBack,
  onboardCloseNote,
  onboardDoneLead,
  onboardEntryHint,
  onboardMarkLabel,
  onboardNext,
  onboardNextSteps,
  onboardReminders,
  onboardStart,
  onboardStepHeading,
  onboardStepNumber,
  onboardStepSummary,
  onboardSteps,
  onboardStepTitle,
  runtimeStepNext,
  secretsStepNext,
  skipTrialWarning,
  sourceStepNote,
  trialFailure,
  trialKindLabel,
  trialOutcome,
  trialStepView,
} from './onboard.js';

afterEach(() => setLang('zh'));

const CJK = /[　-〿一-鿿＀-￯]/;

const saved = {
  setupCommands: ['npm ci'],
  verifyCommands: ['npm run build', 'npm test'],
  serve: null as RepoServe | null,
  container: null as RepoContainer | null,
};
const serve: RepoServe = { command: 'npm run dev', readyPath: '/health', readyTimeoutSeconds: 30 };
const savedWithServe = { ...saved, serve };
const savedWithImage = { ...saved, container: { image: 'node:24' } };

function trial(extra: Partial<RepoTrial> = {}): RepoTrial {
  return {
    repoId: 'repo-1',
    status: 'passed',
    branch: 'main',
    sha: 'abcdef1234567890',
    image: null,
    startedAt: '2026-11-27T10:00:00.000Z',
    endedAt: '2026-11-27T10:00:42.000Z',
    setupCommands: saved.setupCommands,
    verifyCommands: saved.verifyCommands,
    serve: null,
    results: [],
    serviceResult: null,
    error: null,
    log: null,
    ...extra,
  };
}

function result(extra: Partial<RepoTrialResult>): RepoTrialResult {
  return {
    kind: 'verify',
    command: 'npm test',
    ok: false,
    exitCode: 1,
    timedOut: false,
    durationMs: 1200,
    outputTail: 'boom',
    missingProgram: null,
    ...extra,
  };
}

/** A trial that ran `npm ci` and `npm run build`, then `last`. */
function failedAt(last: Partial<RepoTrialResult>): RepoTrial {
  return trial({
    status: 'failed',
    results: [
      result({ kind: 'setup', command: 'npm ci', ok: true, exitCode: 0 }),
      result({ command: 'npm run build', ok: true, exitCode: 0 }),
      result(last),
    ],
  });
}

function service(extra: Partial<RepoTrialService>): RepoTrialService {
  return {
    ok: false,
    reason: 'timeout',
    exitCode: null,
    url: null,
    port: 41234,
    durationMs: 30_000,
    outputTail: 'listening on 5173',
    missingProgram: null,
    ...extra,
  };
}

/**
 * A failed trial of `serve` whose service went as `how`: `npm ci` passed, and so did the verify
 * commands unless `verify` says otherwise.
 */
function serviceFailed(
  how: Partial<RepoTrialService>,
  verify: Partial<RepoTrialResult> = { ok: true, exitCode: 0 },
): RepoTrial {
  return trial({
    status: 'failed',
    serve,
    serviceResult: service(how),
    results: [
      result({ kind: 'setup', command: 'npm ci', ok: true, exitCode: 0 }),
      result({ command: 'npm run build', ...verify }),
      result({ command: 'npm test', ok: true, exitCode: 0 }),
    ],
  });
}

const settings = {
  template: 'dev',
  scout: null,
  auto_accept: { max_risk: 'none' as const, max_size: 'L' as const, max_per_day: null },
  auto_merge: false,
  max_run_attempts: 3,
  daily_budget_usd: null,
};
const scout = {
  agent: 'claude-reviewer',
  fallback_agents: [],
  auto: REPO_SOURCE_DEFAULTS.scout.auto,
  interval_minutes: 0,
  max_proposals: 5,
};
const github: RepoSourceView = {
  source: 'github',
  issuesRepo: 'me/demo',
  settings: { ...settings, push: false, deliver: 'push', watch_ci: false },
};
const githubInferred: RepoSourceView = { ...github, issuesRepo: null };
const gitlab: RepoSourceView = {
  source: 'gitlab',
  host: 'gitlab.example.com',
  issuesRepo: 'team/demo',
  settings: { ...settings, scout, push: false, deliver: 'push', watch_ci: false },
};
const gitea: RepoSourceView = {
  source: 'gitea',
  url: 'https://codeberg.org',
  issuesRepo: 'org/demo',
  settings: { ...settings, scout, push: true, deliver: 'push', watch_ci: false },
};
const backlogSettings = { ...settings, push: false, remote: 'origin' };
const backlog: RepoSourceView = { source: 'backlog', settings: { ...backlogSettings, scout } };

/** Walks the wizard forward from its start, each step ended as given. */
function walk(...ends: ('done' | 'skipped')[]): OnboardState {
  return ends.reduce((s, how) => onboardNext(s, how), onboardStart());
}

describe('the steps', () => {
  it('go register, commands, secrets, runtime, trial, source, then the last page', () => {
    expect(ONBOARD_STEPS).toEqual([
      'register',
      'commands',
      'secrets',
      'runtime',
      'trial',
      'source',
    ]);
    let state = onboardStart();
    const visited = [state.at];
    for (let i = 0; i < 6; i++) {
      state = onboardNext(state);
      visited.push(state.at);
    }
    expect(visited).toEqual([
      'register',
      'commands',
      'secrets',
      'runtime',
      'trial',
      'source',
      'done',
    ]);
    expect(onboardNext(state)).toBe(state);
  });

  it('remember how each step ended', () => {
    const state = walk('done', 'done', 'skipped', 'skipped', 'skipped', 'skipped');
    expect(state.at).toBe('done');
    expect(state.ended).toEqual({
      register: 'done',
      commands: 'done',
      secrets: 'skipped',
      runtime: 'skipped',
      trial: 'skipped',
      source: 'skipped',
    });
  });

  it('go back to a step passed, never to registering', () => {
    const atTrial = walk('done', 'done', 'done', 'skipped');
    expect(atTrial.at).toBe('trial');
    expect(onboardCanGoBack(atTrial, 'register')).toBe(false);
    expect(onboardCanGoBack(atTrial, 'commands')).toBe(true);
    expect(onboardCanGoBack(atTrial, 'secrets')).toBe(true);
    // Skipped, the runtime environment step can be gone back to like any other.
    expect(onboardCanGoBack(atTrial, 'runtime')).toBe(true);
    expect(onboardCanGoBack(atTrial, 'trial')).toBe(false);
    expect(onboardCanGoBack(atTrial, 'source')).toBe(false);
    expect(onboardBack(atTrial, 'register')).toBe(atTrial);
    expect(onboardBack(atTrial, 'source')).toBe(atTrial);
    expect(onboardBack(atTrial, 'commands').at).toBe('commands');
    expect(onboardBack(atTrial, 'secrets').at).toBe('secrets');
    expect(onboardBack(atTrial, 'runtime').at).toBe('runtime');

    const done = walk('done', 'done', 'done', 'done', 'done', 'done');
    expect(onboardCanGoBack(done, 'source')).toBe(true);
    expect(onboardCanGoBack(done, 'trial')).toBe(true);
    expect(onboardCanGoBack(onboardStart(), 'commands')).toBe(false);
  });

  it('go forward again one by one after going back, ending each step again', () => {
    const done = walk('done', 'done', 'done', 'skipped', 'done', 'done');
    let state = onboardBack(done, 'runtime');
    expect(state.at).toBe('runtime');
    // The mark of the last time stays until the step ends again.
    expect(state.ended.runtime).toBe('skipped');
    state = onboardNext(state);
    expect(state.at).toBe('trial');
    expect(state.ended.runtime).toBe('done');

    state = onboardBack(done, 'commands');
    expect(state.at).toBe('commands');
    state = onboardNext(state);
    expect(state.at).toBe('secrets');
    state = onboardNext(state);
    expect(state.at).toBe('runtime');
    state = onboardNext(state, 'skipped');
    expect(state.at).toBe('trial');
    state = onboardNext(state, 'skipped');
    expect(state.at).toBe('source');
    expect(state.ended.trial).toBe('skipped');
  });

  it('mark the steps passed, the current one and those ahead', () => {
    const marks = (s: OnboardState) => onboardSteps(s).map((i) => i.mark);
    expect(marks(onboardStart())).toEqual(['current', 'todo', 'todo', 'todo', 'todo', 'todo']);
    expect(marks(walk('done', 'done', 'skipped', 'skipped', 'skipped'))).toEqual([
      'done',
      'done',
      'skipped',
      'skipped',
      'skipped',
      'current',
    ]);
    expect(marks(walk('done', 'done', 'done', 'done', 'skipped', 'done'))).toEqual([
      'done',
      'done',
      'done',
      'done',
      'skipped',
      'done',
    ]);
    // Steps passed before going back are ahead again.
    const back = onboardBack(walk('done', 'done', 'done', 'done', 'done', 'done'), 'commands');
    expect(marks(back)).toEqual(['done', 'current', 'todo', 'todo', 'todo', 'todo']);
    const items = onboardSteps(walk('done', 'done', 'done', 'done', 'done'));
    expect(items.map((i) => i.n)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(items.map((i) => i.canGoBack)).toEqual([false, true, true, true, true, false]);
    expect(items.map((i) => i.title)).toEqual([
      '登记仓库',
      '检查命令',
      '环境变量和私密文件',
      '运行环境',
      '试运行',
      '需求来源',
    ]);
  });

  it('say what each step is', () => {
    expect(onboardStepHeading('register')).toBe('第 1 步：登记仓库');
    expect(onboardStepHeading('secrets')).toBe('第 3 步：环境变量和私密文件');
    expect(onboardStepHeading('runtime')).toBe('第 4 步：运行环境');
    expect(onboardStepHeading('trial')).toBe('第 5 步：试运行');
    expect(onboardStepHeading('source')).toBe('第 6 步：需求来源');
    expect(backToStepLabel('commands')).toBe('回到第 2 步');
    expect(backToStepLabel('secrets')).toBe('回到第 3 步');
    expect(backToStepLabel('runtime')).toBe('回到第 4 步');
    expect(ONBOARD_STEPS.map(onboardStepNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const step of ONBOARD_STEPS) expect(onboardStepSummary(step)).not.toBe('');
    expect(onboardStepSummary('secrets')).toContain('跳过');
    expect(onboardStepSummary('secrets')).toContain('只看得到名字和路径');
    expect(onboardStepSummary('trial')).toContain('不建 Run');
    expect(onboardStepSummary('trial')).toContain('环境变量和私密文件');
    expect(onboardStepSummary('trial')).toContain('镜像');
    expect(onboardStepSummary('source')).toContain('ares1:ready');
    // A local backlog repo pushes to a git remote of its clone too.
    expect(onboardStepSummary('source')).toContain('本地提案池的仓库也能推送');
    expect(onboardEntryHint()).toContain('环境变量和私密文件');
  });

  it('speak of the runtime environment as optional, suggested from the project files', () => {
    const summary = onboardStepSummary('runtime');
    expect(summary).toContain('可选');
    expect(summary).toContain('镜像');
    expect(summary).toContain('devcontainer.json');
    expect(summary).toContain('.nvmrc');
    expect(summary).toContain('采用建议');
    expect(summary).toContain('跳过');
    expect(summary).toContain('本机的 shell');
    expect(onboardEntryHint()).toContain('运行环境');
    expect(onboardCloseNote('runtime')).toContain('运行环境');

    setLang('en');
    const en = onboardStepSummary('runtime');
    expect(en).toContain('Optional');
    expect(en).toContain('devcontainer.json');
    expect(en).toContain("this machine's shell");
    expect(onboardStepTitle('runtime')).toBe('Runtime environment');
    expect(onboardEntryHint()).toContain('runtime environment');
    expect(onboardCloseNote('runtime')).toContain('runtime environment');
  });

  it('speak of the start command where the commands are filled in and tried', () => {
    expect(onboardStepSummary('commands')).toContain('启动命令');
    expect(onboardStepSummary('commands')).toContain('采用建议');
    expect(onboardStepSummary('trial')).toContain('起服务');
    expect(onboardEntryHint()).toContain('启动命令');
    expect(skipTrialWarning()).toContain('服务起不来');
  });

  it('say that closing keeps the repo once it is registered', () => {
    expect(onboardCloseNote('register')).toBeNull();
    expect(onboardCloseNote('done')).toBeNull();
    for (const at of ['commands', 'secrets', 'runtime', 'trial', 'source'] as const) {
      expect(onboardCloseNote(at)).toContain('不会撤销');
    }
  });
});

describe('the variables and secret files step', () => {
  it('saves what the variables form has first, then goes on', () => {
    for (const registered of [true, false]) {
      expect(secretsStepNext({ envChanged: true, registered })).toEqual({
        saves: true,
        end: 'done',
        label: '保存变量，下一步',
      });
    }
  });

  it('goes on once the repo has variables or secret files, and is skipped while it has none', () => {
    expect(secretsStepNext({ envChanged: false, registered: true })).toEqual({
      saves: false,
      end: 'done',
      label: '下一步',
    });
    expect(secretsStepNext({ envChanged: false, registered: false })).toEqual({
      saves: false,
      end: 'skipped',
      label: '不需要，跳过',
    });
  });
});

describe('the runtime environment step', () => {
  const node24: RepoContainer = { image: 'node:24' };

  it('is skipped while the repo has no image and none is typed', () => {
    for (const image of ['', '  ']) {
      expect(runtimeStepNext({ image }, null)).toEqual({
        saves: false,
        end: 'skipped',
        label: '不需要，跳过',
      });
    }
  });

  it('saves an image typed first, then counts as done', () => {
    const saving = { saves: true, end: 'done', label: '保存，下一步' };
    expect(runtimeStepNext({ image: 'node:24' }, null)).toEqual(saving);
    // Another image than the one registered.
    expect(runtimeStepNext({ image: 'python:3.12' }, node24)).toEqual(saving);
  });

  it('goes on with the image the repo has already, as typed or with blanks around it', () => {
    for (const image of ['node:24', ' node:24 ']) {
      expect(runtimeStepNext({ image }, node24)).toEqual({
        saves: false,
        end: 'done',
        label: '下一步',
      });
    }
  });

  it('clears the image registered when the box is emptied, then counts as skipped', () => {
    expect(runtimeStepNext({ image: '' }, node24)).toEqual({
      saves: true,
      end: 'skipped',
      label: '清除镜像，下一步',
    });
  });

  it('labels its button in English without Chinese', () => {
    setLang('en');
    expect(runtimeStepNext({ image: '' }, null).label).toBe('None needed, skip');
    expect(runtimeStepNext({ image: 'node:24' }, null).label).toBe('Save and go on');
    expect(runtimeStepNext({ image: 'node:24' }, node24).label).toBe('Next');
    expect(runtimeStepNext({ image: '' }, node24).label).toBe('Clear the image and go on');
  });
});

describe('the commands step', () => {
  it('detects by itself only while the repo has no commands and no service saved', () => {
    expect(detectsOnEntry({ verifyCommands: [], setupCommands: [], serve: null })).toBe(true);
    expect(detectsOnEntry({ verifyCommands: [' '], setupCommands: [], serve: null })).toBe(true);
    expect(detectsOnEntry({ verifyCommands: [], setupCommands: ['npm ci'], serve: null })).toBe(
      false,
    );
    expect(detectsOnEntry({ verifyCommands: [], setupCommands: [], serve })).toBe(false);
    expect(detectsOnEntry(saved)).toBe(false);
  });

  it('warns while there is no verify command', () => {
    expect(commandsWarning('')).toContain('还没有检查命令');
    expect(commandsWarning('  \n \n')).toContain('还没有检查命令');
    expect(commandsWarning('npm test')).toBeNull();
  });
});

describe('the trial step', () => {
  it('counts the latest trial only when it tried the saved commands', () => {
    expect(trialOutcome(undefined, saved)).toBe('none');
    expect(trialOutcome(null, saved)).toBe('none');
    expect(trialOutcome(trial(), saved)).toBe('passed');
    expect(trialOutcome(trial({ status: 'failed' }), saved)).toBe('failed');
    // Tried before the commands changed, or from the edit form.
    expect(trialOutcome(trial({ verifyCommands: ['npm test'] }), saved)).toBe('none');
    expect(trialOutcome(trial({ setupCommands: [] }), saved)).toBe('none');
    expect(trialOutcome(trial({ verifyCommands: ['npm test', 'npm run build'] }), saved)).toBe(
      'none',
    );
    // One under way blocks another, whatever it tries.
    expect(trialOutcome(trial({ status: 'running', setupCommands: [] }), saved)).toBe('running');
  });

  it('counts the latest trial only when it tried the saved service', () => {
    expect(trialOutcome(trial({ serve }), savedWithServe)).toBe('passed');
    expect(trialOutcome(trial({ serve: { ...serve } }), savedWithServe)).toBe('passed');
    expect(trialOutcome(trial({ status: 'failed', serve }), savedWithServe)).toBe('failed');
    // A service saved since, or removed since, or tried from the edit form.
    expect(trialOutcome(trial(), savedWithServe)).toBe('none');
    expect(trialOutcome(trial({ serve }), saved)).toBe('none');
    // Every setting counts: the start command, the ready path and the ready timeout.
    expect(trialOutcome(trial({ serve: { ...serve, command: 'npm start' } }), savedWithServe)).toBe(
      'none',
    );
    expect(trialOutcome(trial({ serve: { ...serve, readyPath: '/' } }), savedWithServe)).toBe(
      'none',
    );
    expect(
      trialOutcome(trial({ serve: { ...serve, readyTimeoutSeconds: 120 } }), savedWithServe),
    ).toBe('none');
    expect(trialOutcome(trial({ status: 'running' }), savedWithServe)).toBe('running');
  });

  it('counts the latest trial only when it ran in the image the repo has now', () => {
    expect(trialOutcome(trial({ image: 'node:24' }), savedWithImage)).toBe('passed');
    expect(trialOutcome(trial({ status: 'failed', image: 'node:24' }), savedWithImage)).toBe(
      'failed',
    );
    // In this machine's shell before an image was registered, in an image cleared since, or in
    // another image.
    expect(trialOutcome(trial(), savedWithImage)).toBe('none');
    expect(trialOutcome(trial({ image: 'node:24' }), saved)).toBe('none');
    expect(trialOutcome(trial({ image: 'node:22' }), savedWithImage)).toBe('none');
    // One under way blocks another, whatever it runs in.
    expect(trialOutcome(trial({ status: 'running', image: 'node:22' }), savedWithImage)).toBe(
      'running',
    );
  });

  it('goes on only once the trial passed, and can be skipped otherwise', () => {
    const none = trialStepView('none', false);
    expect(none).toMatchObject({ startLabel: '试运行', canStart: true, canContinue: false });
    expect(none.skipWarning).toBe(skipTrialWarning());

    const running = trialStepView('running', false);
    expect(running).toMatchObject({ startLabel: '试运行中…', canStart: false, canContinue: false });
    expect(running.skipWarning).not.toBeNull();

    const failed = trialStepView('failed', false);
    expect(failed).toMatchObject({ startLabel: '再试一次', canStart: true, canContinue: false });
    expect(failed.note).toContain('回到第 2 步');
    expect(failed.note).toContain('回到第 3 步补');
    expect(failed.note).toContain('回到第 4 步换');
    expect(failed.skipWarning).not.toBeNull();
    // A command to blame: the same.
    expect(trialStepView('failed', false, { back: null }).note).toBe(failed.note);

    const passed = trialStepView('passed', false);
    expect(passed).toMatchObject({ startLabel: '再试一次', canStart: true, canContinue: true });
    expect(passed.skipWarning).toBeNull();

    expect(trialStepView('none', true)).toMatchObject({ startLabel: '试运行中…', canStart: false });
    expect(trialStepView('none', false).note).toContain('运行环境');
  });

  it('sends a problem of the runtime environment back to its step, not to the commands', () => {
    const image = 'node:24';
    const failures = [
      failedAt({ exitCode: null, missingProgram: 'docker', container: { kind: 'docker', image } }),
      failedAt({ exitCode: 125, missingProgram: image, container: { kind: 'image', image } }),
      failedAt({ exitCode: 127, missingProgram: 'npm', container: { kind: 'program', image } }),
      // Missing from this machine, with no image: an image that has it is a way out too.
      failedAt({ exitCode: null, missingProgram: 'node' }),
      trial({
        status: 'failed',
        serve,
        serviceResult: service({
          reason: 'exited',
          exitCode: 125,
          missingProgram: image,
          container: { kind: 'image', image },
        }),
      }),
    ].map(trialFailure);
    for (const failure of failures) {
      expect(failure?.back).toBe('runtime');
      expect(failure?.advice).toContain('回到第 4 步');
      expect(failure?.advice).not.toContain('回到第 2 步');
      const note = trialStepView('failed', false, failure).note;
      expect(note).toContain('运行环境的问题');
      expect(note).toContain('不用改命令');
      expect(note).toContain('回到第 4 步');
      expect(note).not.toContain('回到第 2 步');
    }
    const [docker, noImage, noProgram, local] = failures;
    expect(docker?.advice).toContain('在本机装好 docker');
    expect(docker?.advice).toContain('回到第 4 步清除镜像');
    expect(noImage?.advice).toContain('回到第 4 步检查镜像名');
    expect(noProgram?.advice).toContain('回到第 4 步换一个带有 npm 的镜像');
    expect(local?.advice).toContain('装好 node');
    expect(local?.advice).toContain('回到第 4 步选一个带有 node 的镜像');

    // Commands and services to blame keep to the commands step.
    for (const failure of [
      trialFailure(failedAt({ exitCode: 2 })),
      trialFailure(failedAt({ exitCode: null, timedOut: true })),
      trialFailure(serviceFailed({ reason: 'timeout' })),
      trialFailure(serviceFailed({ reason: 'exited', exitCode: 1 })),
      trialFailure(trial({ status: 'failed', error: '读不到目标分支 main' })),
    ]) {
      expect(failure?.back).toBeNull();
      expect(failure?.advice).not.toContain('回到第 4 步');
    }

    setLang('en');
    const en = [
      failedAt({ exitCode: null, missingProgram: 'docker', container: { kind: 'docker', image } }),
      failedAt({ exitCode: 125, missingProgram: image, container: { kind: 'image', image } }),
      failedAt({ exitCode: 127, missingProgram: 'npm', container: { kind: 'program', image } }),
      failedAt({ exitCode: null, missingProgram: 'node' }),
    ].map(trialFailure);
    expect(en[0]?.advice).toContain('go back to step 4 and clear the image');
    expect(en[1]?.advice).toContain('go back to step 4');
    expect(en[2]?.advice).toContain('go back to step 4 and use an image that has npm');
    expect(en[3]?.advice).toContain('go back to step 4 and choose an image that has node');
    const note = trialStepView('failed', false, en[0] ?? null).note;
    expect(note).toContain('A problem of the runtime environment');
    expect(note).toContain('go back to step 4');
    expect(JSON.stringify([...en, note])).not.toMatch(CJK);
  });

  it('says which command failed and why', () => {
    expect(trialFailure(trial())).toBeNull();
    expect(trialFailure(trial({ status: 'running' }))).toBeNull();

    const exit = trialFailure(failedAt({ command: 'npm test', exitCode: 2 }));
    expect(exit).toMatchObject({ kind: 'verify', command: 'npm test' });
    expect(exit?.reason).toBe('没通过：退出码 2。');
    expect(exit?.advice).toContain('回到第 2 步');

    const timedOut = trialFailure(failedAt({ exitCode: null, timedOut: true }));
    expect(timedOut?.reason).toBe('超时了。');
    expect(timedOut?.advice).toContain('command_timeout_minutes');

    const stopped = trialFailure(failedAt({ exitCode: null }));
    expect(stopped?.reason).toBe('被中止了。');
  });

  it('tells a missing program from a wrong command', () => {
    const missing = trialFailure(
      trial({
        status: 'failed',
        results: [
          result({ kind: 'setup', command: 'npm ci', exitCode: null, missingProgram: 'node' }),
        ],
      }),
    );
    expect(missing).toMatchObject({ kind: 'setup', command: 'npm ci' });
    expect(missing?.reason).toContain('找不到 node');
    expect(missing?.advice).toContain('不用改命令');
    expect(trialKindLabel('setup')).toBe('准备命令');
    expect(trialKindLabel('verify')).toBe('检查命令');
    expect(trialKindLabel('serve')).toBe('启动命令');
  });

  it("tells what kept a command from running in the repo's image, in both languages", () => {
    const image = 'node:24';
    const failure = (extra: Partial<RepoTrialResult>) =>
      trialFailure(
        trial({
          status: 'failed',
          results: [result({ kind: 'setup', command: 'npm ci', exitCode: null, ...extra })],
        }),
      );
    const failures = () => [
      failure({ missingProgram: 'docker', container: { kind: 'docker', image } }),
      failure({ missingProgram: '/opt/bin/docker', container: { kind: 'docker', image } }),
      failure({ exitCode: 125, missingProgram: image, container: { kind: 'image', image } }),
      failure({ exitCode: 127, missingProgram: 'npm', container: { kind: 'program', image } }),
    ];
    const [docker, dockerAt, noImage, noProgram] = failures();
    for (const f of failures()) expect(f).toMatchObject({ kind: 'setup', command: 'npm ci' });
    expect(docker?.reason).toBe('没能运行：本机找不到 docker。');
    expect(docker?.advice).toContain('镜像 node:24');
    expect(docker?.advice).toContain('bins.docker');
    expect(dockerAt?.reason).toBe('没能运行：本机找不到 docker（/opt/bin/docker）。');
    expect(noImage?.reason).toBe('没能运行：docker 没能用镜像 node:24 运行容器（退出码 125）。');
    expect(noImage?.advice).toContain('检查镜像名');
    expect(noProgram?.reason).toBe('没能运行：镜像 node:24 里找不到 npm。');
    expect(noProgram?.advice).toContain('换一个带有 npm 的镜像');
    // Nothing of this machine's PATH, which says nothing of the image's.
    for (const f of failures()) expect(JSON.stringify(f)).not.toContain('PATH');

    setLang('en');
    const [enDocker, enDockerAt, enImage, enProgram] = failures();
    expect(enDocker?.reason).toBe('could not run: docker is not found on this machine.');
    expect(enDockerAt?.reason).toBe(
      'could not run: docker (/opt/bin/docker) is not found on this machine.',
    );
    expect(enImage?.reason).toBe(
      'could not run: docker could not run a container of the image node:24 (exit code 125).',
    );
    expect(enProgram?.reason).toBe('could not run: npm is not found in the image node:24.');
    expect(JSON.stringify(failures())).not.toMatch(/[一-鿿]/);
  });

  it('tells a service that timed out from one that exited, with what to do', () => {
    const timedOut = trialFailure(serviceFailed({ reason: 'timeout' }));
    expect(timedOut).toMatchObject({ kind: 'serve', command: 'npm run dev' });
    expect(timedOut?.reason).toBe('超时了：30 秒内服务没有就绪。');
    expect(timedOut?.advice).toContain('PORT');
    expect(timedOut?.advice).toContain('/health');
    expect(timedOut?.advice).toContain('调大就绪超时');
    expect(timedOut?.advice).toContain('回到第 2 步');

    const exited = trialFailure(serviceFailed({ reason: 'exited', exitCode: 1 }));
    expect(exited).toMatchObject({ kind: 'serve', command: 'npm run dev' });
    expect(exited?.reason).toBe('在服务就绪之前就退出了（退出码 1）。');
    expect(exited?.advice).toContain('前台');
    expect(exited?.advice).toContain('PORT');
    expect(exited?.advice).toContain('回到第 2 步');
    // Ended by a signal, or not started at all.
    expect(trialFailure(serviceFailed({ reason: 'exited', exitCode: null }))?.reason).toBe(
      '在服务就绪之前就退出了。',
    );

    const stopped = trialFailure(serviceFailed({ reason: 'aborted' }));
    expect(stopped).toMatchObject({ kind: 'serve', reason: '被中止了。' });
    expect(stopped?.advice).toContain('再试一次');
  });

  it("blames the environment, not the start command, when the start command's program is missing", () => {
    // Found before anything ran, or once the shell said so: the same advice.
    const missing = (how: Partial<RepoTrialService>) =>
      trialFailure(
        trial({
          status: 'failed',
          serve,
          serviceResult: service({ missingProgram: 'uv', ...how }),
        }),
      );
    for (const failure of [
      missing({ reason: 'exited', exitCode: null, port: null, durationMs: 0, outputTail: '' }),
      missing({ reason: 'exited', exitCode: 127 }),
    ]) {
      expect(failure).toMatchObject({
        kind: 'serve',
        command: 'npm run dev',
        reason: '没能运行：运行环境里找不到 uv。',
      });
      expect(failure?.advice).toContain('装好 uv');
      expect(failure?.advice).toContain('不用改命令');
      expect(failure?.advice).not.toContain('回到第 2 步');
    }
  });

  it("tells what kept the service from running in the repo's image, in both languages", () => {
    const image = 'node:24';
    const failure = (how: Partial<RepoTrialService>) =>
      trialFailure(trial({ status: 'failed', serve, serviceResult: service(how) }));
    const failures = () => [
      // Found before anything ran.
      failure({
        reason: 'exited',
        port: null,
        durationMs: 0,
        outputTail: '',
        missingProgram: 'docker',
        container: { kind: 'docker', image },
      }),
      failure({
        reason: 'exited',
        exitCode: 125,
        missingProgram: image,
        container: { kind: 'image', image },
      }),
      failure({
        reason: 'exited',
        exitCode: 127,
        missingProgram: 'pnpm',
        container: { kind: 'program', image },
      }),
    ];
    const [docker, noImage, noProgram] = failures();
    for (const f of failures()) expect(f).toMatchObject({ kind: 'serve', command: 'npm run dev' });
    expect(docker?.reason).toBe('没能运行：本机找不到 docker。');
    expect(docker?.advice).toContain('服务都要在它的容器里执行');
    expect(docker?.advice).toContain('bins.docker');
    expect(noImage?.reason).toBe('没能运行：docker 没能用镜像 node:24 运行容器（退出码 125）。');
    expect(noImage?.advice).toContain('检查镜像名');
    expect(noProgram?.reason).toBe('没能运行：镜像 node:24 里找不到 pnpm。');
    expect(noProgram?.advice).toContain('换一个带有 pnpm 的镜像');
    // Not this machine's PATH, nor the start command or its port to blame.
    for (const f of failures()) {
      expect(JSON.stringify(f)).not.toContain('PATH');
      expect(f?.advice).not.toContain('回到第 2 步');
    }

    setLang('en');
    const [enDocker, enImage, enProgram] = failures();
    expect(enDocker?.reason).toBe('could not run: docker is not found on this machine.');
    expect(enDocker?.advice).toContain('and its service run in containers of it');
    expect(enImage?.reason).toBe(
      'could not run: docker could not run a container of the image node:24 (exit code 125).',
    );
    expect(enProgram?.reason).toBe('could not run: pnpm is not found in the image node:24.');
    expect(JSON.stringify(failures())).not.toMatch(/[一-鿿]/);
  });

  it('tells the first thing that went wrong: setup, then the service, then verify', () => {
    // The service before a verify command that failed after it.
    const both = trialFailure(serviceFailed({ reason: 'timeout' }, { exitCode: 2 }));
    expect(both?.kind).toBe('serve');
    // A service that answered leaves the verify command to blame.
    const verify = trialFailure(
      serviceFailed({ ok: true, reason: null, url: 'http://127.0.0.1:41234' }, { exitCode: 2 }),
    );
    expect(verify).toMatchObject({ kind: 'verify', command: 'npm run build' });
    // A setup command that failed: the service was never started.
    const setup = trialFailure(
      trial({
        status: 'failed',
        serve,
        results: [result({ kind: 'setup', command: 'npm ci', exitCode: 1 })],
      }),
    );
    expect(setup).toMatchObject({ kind: 'setup', command: 'npm ci' });
    // A missing program of a verify command is found before anything runs.
    const missing = trialFailure(
      trial({
        status: 'failed',
        serve,
        results: [result({ command: 'npm test', exitCode: null, missingProgram: 'npm' })],
      }),
    );
    expect(missing).toMatchObject({ kind: 'verify', command: 'npm test' });
    // A service never started and no command to blame: the trial's error.
    const error = trialFailure(trial({ status: 'failed', serve, error: 'Master 停止了' }));
    expect(error).toMatchObject({ kind: null, command: null });
  });

  it('says why when no command is to blame', () => {
    const error = trialFailure(trial({ status: 'failed', error: '读不到目标分支 main' }));
    expect(error).toMatchObject({ kind: null, command: null });
    expect(error?.reason).toBe('试运行没能进行：读不到目标分支 main');
    expect(trialFailure(trial({ status: 'failed' }))?.reason).toBe('试运行没通过。');
  });
});

describe('the source step', () => {
  it('says when config.yaml has the repo already', () => {
    expect(sourceStepNote(null)).toContain('跳过');
    expect(sourceStepNote(github)).toContain('需求来源：GitHub');
    expect(sourceStepNote(gitlab)).toContain('GitLab（gitlab.example.com）');
    expect(sourceStepNote(backlog)).toContain('本地提案池');
  });

  it('has the form start from a Gitea entry as from the others', () => {
    expect(sourceStepNote(gitea)).toBe(
      'config.yaml 里已经有这个仓库的条目（需求来源：Gitea（codeberg.org）），表单按它填好了；不用改的话可以直接跳过。',
    );
    setLang('en');
    expect(sourceStepNote(gitea)).toBe(
      'config.yaml has an entry for this repo already, its requirements coming from Gitea (codeberg.org); the form starts from it, and this step can be skipped if it needs no change.',
    );
  });

  it('offers Gitea among the sources, its section in config.yaml first', () => {
    const summary = onboardStepSummary('source');
    expect(summary).toContain('GitHub、GitLab 或 Gitea（Forgejo）上打了 ares1:ready 标签的 issue');
    expect(summary).toContain('gitea 段');
    expect(summary).toContain('token_env');
    setLang('en');
    const en = onboardStepSummary('source');
    expect(en).toContain('issues labeled ares1:ready on GitHub, GitLab or Gitea (Forgejo)');
    expect(en).toContain('the gitea section of config.yaml');
    expect(en).not.toMatch(/[一-鿿]/);
  });
});

describe('the last page', () => {
  it('has GitHub repos label an issue, linking to a new one', () => {
    expect(onboardDoneLead('demo', github)).toBe('demo 接入好了，需求来源：GitHub。接下来：');
    const steps = onboardNextSteps('demo', github);
    expect(steps[0]?.text).toContain('ares1:ready');
    expect(steps[0]?.link).toEqual({
      href: 'https://github.com/me/demo/issues/new?labels=ares1%3Aready',
      label: '在 GitHub 上新建 issue',
      external: true,
    });
    expect(steps[1]?.link?.href).toBe(
      `https://github.com/me/demo/issues?q=${encodeURIComponent('is:issue is:open')}`,
    );
    // No scout: going back to choose one.
    expect(steps[2]).toMatchObject({ link: null, back: 'source' });
    expect(steps[2]?.text).toContain('侦察 Agent');
    expect(steps[2]?.text).toContain('回到第 6 步');
  });

  it('sends GitHub repos without issues_repo to the Issues page', () => {
    const steps = onboardNextSteps('demo', githubInferred);
    expect(steps[0]?.link).toEqual({ href: '#/issues', label: '去「需求」页', external: false });
    expect(steps).toHaveLength(2);
  });

  it('has GitLab repos label an issue on their GitLab, or scout by hand', () => {
    const steps = onboardNextSteps('demo', gitlab);
    expect(steps[0]?.text).toContain('GitLab（gitlab.example.com）');
    expect(steps[0]?.link?.href).toMatch(
      /^https:\/\/gitlab\.example\.com\/team\/demo\/-\/issues\/new\?/,
    );
    const last = steps[steps.length - 1];
    expect(last?.text).toContain('让 AI 找活');
    expect(last?.text).toContain('自动侦察');
    expect(last?.link).toEqual({ href: '#/issues', label: '去「需求」页', external: false });
  });

  it('has Gitea repos label an issue on their Gitea, linked under its address', () => {
    expect(onboardDoneLead('demo', gitea)).toBe(
      'demo 接入好了，需求来源：Gitea（codeberg.org）。接下来：',
    );
    const steps = onboardNextSteps('demo', gitea);
    expect(steps[0]?.text).toContain('在 Gitea（codeberg.org） 上给要做的 issue 打上 ares1:ready');
    expect(steps[0]?.link).toEqual({
      href: 'https://codeberg.org/org/demo/issues/new',
      label: '在 Gitea（codeberg.org） 上新建 issue',
      external: true,
    });
    expect(steps[1]?.link?.href).toBe('https://codeberg.org/org/demo/issues');
    for (const step of steps) {
      expect(step.text).not.toContain('GitHub');
      expect(step.link?.href ?? '').not.toContain('github.com');
    }
  });

  it('has local backlog repos write a requirement, or scout by hand', () => {
    expect(onboardDoneLead('demo', backlog)).toContain('本地提案池');
    const steps = onboardNextSteps('demo', backlog);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.text).toContain('写需求');
    expect(steps[0]?.link?.href).toBe('#/issues');
    expect(steps[1]?.text).toContain('让 AI 找活');
    const manual = onboardNextSteps('demo', {
      ...backlog,
      settings: { ...backlogSettings, scout: { ...scout, auto: false } },
    });
    expect(manual[1]?.text).not.toContain('自动侦察');
  });

  it('has nothing to start without a source, and says so', () => {
    expect(onboardNextSteps('demo', null)).toEqual([]);
    expect(onboardDoneLead('demo', null)).toContain('还不会有 Run');
  });

  it('reminds of what was left out, each with the step to go back to', () => {
    expect(onboardReminders({ repo: saved, trial: 'done', source: github })).toEqual([]);
    const all = onboardReminders({
      repo: { verifyCommands: [] },
      trial: 'skipped',
      source: null,
    });
    expect(all.map((r) => r.step)).toEqual(['commands', 'trial', 'source']);
    expect(all[0]?.text).toContain('没有检查命令');
    expect(all[1]?.text).toContain('试运行跳过了');
    expect(all[1]?.text).toContain(skipTrialWarning());
    expect(all[2]?.text).toContain('没有需求来源');
  });
});

describe('in English', () => {
  it('leaves no Chinese', () => {
    setLang('en');
    const texts: string[] = [onboardEntryHint(), skipTrialWarning()];
    for (const step of ONBOARD_STEPS) {
      texts.push(
        onboardStepTitle(step),
        onboardStepHeading(step),
        onboardStepSummary(step),
        backToStepLabel(step),
        onboardCloseNote(step) ?? '',
      );
    }
    for (const mark of ['done', 'skipped', 'current', 'todo'] as const) {
      texts.push(onboardMarkLabel(mark));
    }
    texts.push(...onboardSteps(walk('done', 'skipped')).map((i) => i.title));
    texts.push(commandsWarning('') ?? '');
    for (const envChanged of [true, false]) {
      for (const registered of [true, false]) {
        texts.push(secretsStepNext({ envChanged, registered }).label);
      }
    }
    for (const image of ['', 'node:24', 'python:3.12']) {
      for (const container of [null, { image: 'node:24' }]) {
        texts.push(runtimeStepNext({ image }, container).label);
      }
    }
    for (const outcome of ['none', 'running', 'passed', 'failed'] as const) {
      const view = trialStepView(outcome, false);
      texts.push(view.startLabel, view.note, view.skipWarning ?? '');
    }
    texts.push(trialStepView('failed', false, { back: 'runtime' }).note);
    const failures = [
      failedAt({ exitCode: 2 }),
      failedAt({ exitCode: null, timedOut: true }),
      failedAt({ exitCode: null }),
      failedAt({ exitCode: null, missingProgram: 'node' }),
      failedAt({
        exitCode: null,
        missingProgram: 'docker',
        container: { kind: 'docker', image: 'node:24' },
      }),
      failedAt({
        exitCode: 125,
        missingProgram: 'node:24',
        container: { kind: 'image', image: 'node:24' },
      }),
      failedAt({
        exitCode: 127,
        missingProgram: 'npm',
        container: { kind: 'program', image: 'node:24' },
      }),
      trial({ status: 'failed', error: 'cannot read the target branch main' }),
      trial({ status: 'failed' }),
      serviceFailed({ reason: 'timeout' }),
      serviceFailed({ reason: 'exited', exitCode: 1 }),
      serviceFailed({ reason: 'exited', exitCode: null }),
      serviceFailed({ reason: 'aborted' }),
      serviceFailed({ reason: 'exited', exitCode: 127, missingProgram: 'uv' }),
    ];
    for (const f of failures) {
      const failure = trialFailure(f);
      expect(failure).not.toBeNull();
      texts.push(failure?.reason ?? '', failure?.advice ?? '');
    }
    texts.push(trialKindLabel('setup'), trialKindLabel('verify'), trialKindLabel('serve'));
    for (const source of [github, githubInferred, gitlab, gitea, backlog, null]) {
      texts.push(sourceStepNote(source), onboardDoneLead('demo', source));
      for (const step of onboardNextSteps('demo', source)) {
        texts.push(step.text, step.link?.label ?? '');
      }
    }
    for (const r of onboardReminders({
      repo: { verifyCommands: [] },
      trial: 'skipped',
      source: null,
    })) {
      texts.push(r.text);
    }
    for (const text of texts) expect(text).not.toMatch(CJK);

    expect(onboardStepHeading('secrets')).toBe('Step 3: Variables and secret files');
    expect(onboardStepHeading('runtime')).toBe('Step 4: Runtime environment');
    expect(onboardStepHeading('trial')).toBe('Step 5: Trial run');
    expect(trialFailure(failedAt({ exitCode: 2 }))?.reason).toBe('failed with exit code 2.');
    expect(trialFailure(serviceFailed({ reason: 'timeout' }))?.reason).toBe(
      'timed out: the service was not ready within 30 seconds.',
    );
    expect(trialFailure(serviceFailed({ reason: 'exited', exitCode: 1 }))?.reason).toBe(
      'exited before the service was ready (exit code 1).',
    );
    expect(trialKindLabel('serve')).toBe('The start command');
    expect(onboardEntryHint()).toContain('start command');
    expect(onboardDoneLead('demo', backlog)).toBe(
      'demo is in, its requirements coming from the local backlog. Next:',
    );
    expect(onboardNextSteps('demo', github)[0]?.link?.label).toBe('New issue on GitHub');
  });
});
