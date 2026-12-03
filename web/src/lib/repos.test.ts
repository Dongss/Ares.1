import { afterEach, describe, expect, it } from 'vitest';
import type {
  RepoDetection,
  RepoTrial,
  RepoTrialResult,
  RepoTrialService,
} from '../../../src/api/types.js';
import {
  MAX_REPO_FILE_BYTES,
  repoEnvNameProblem,
  repoFilePathProblem,
} from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import {
  type AddRepoForm,
  adoptServeSuggestion,
  adoptSuggestionLabel,
  cardEnvNamesMissing,
  cardEnvReminder,
  detectedBox,
  detectionNote,
  detectLabel,
  type EnvForm,
  emptyServeForm,
  envAddNamedRow,
  envAddRow,
  envEditLabel,
  envEmptyValueNames,
  envFormChanged,
  envFormInit,
  envNamesNotRegistered,
  envRejectionShown,
  envRemovedNames,
  envRemoveRow,
  envRequest,
  envRowProblems,
  envSetLabel,
  envSetRow,
  envSuggestionLabel,
  envSuggestions,
  envSuggestionsLead,
  lacksVerify,
  missingProgramNote,
  newRepoInput,
  noServeNote,
  noServeSuggestionNote,
  noVerifyBadge,
  noVerifyWarning,
  outputMentionsUnset,
  pickedFilePath,
  pickedFileProblem,
  REPO_ORIGINS,
  registerLabel,
  repoOriginHint,
  repoOriginLabel,
  repoPatch,
  repoPathLabel,
  type SecretFileForm,
  type ServeForm,
  secretFileContentProblem,
  secretFileDeletion,
  secretFileFormProblems,
  secretFilePath,
  secretFilePathProblem,
  secretFileRegistered,
  secretFileRequest,
  serveFormBlank,
  serveFormInit,
  serveFormProblems,
  serveHint,
  serveInput,
  serveLabel,
  serveReadyPathHint,
  serveSuggestionAdopted,
  serveSummary,
  serveTimeoutHint,
  targetBranchPlaceholder,
  trialEnvironmentProblem,
  trialHint,
  trialLabel,
  trialMentionsUnset,
  trialNothingNote,
  trialRowNote,
  trialRows,
  trialServiceLabel,
  trialServiceView,
  trialStatusBadge,
  trialSummary,
  trialUnsetHint,
  trialWhere,
} from './repos.js';

afterEach(() => setLang('zh'));

function form(extra: Partial<AddRepoForm> = {}): AddRepoForm {
  return {
    origin: 'local',
    name: ' demo ',
    path: ' /tmp/demo ',
    url: ' git@example.com:me/demo.git ',
    targetBranch: ' ',
    verify: 'npm test\n\n npm run lint \n',
    setup: '',
    ...extra,
  };
}

describe('newRepoInput', () => {
  it('registers a local repo without a source, as before', () => {
    expect(newRepoInput(form())).toEqual({
      name: 'demo',
      path: '/tmp/demo',
      targetBranch: undefined,
      verifyCommands: ['npm test', 'npm run lint'],
      setupCommands: [],
    });
  });

  it('asks the Master to clone the trimmed address', () => {
    const input = newRepoInput(form({ origin: 'clone', targetBranch: ' dev ' }));
    expect(input.source).toEqual({ kind: 'clone', url: 'git@example.com:me/demo.git' });
    expect(input.targetBranch).toBe('dev');
  });

  it('asks the Master to make a new repo, without the address', () => {
    expect(newRepoInput(form({ origin: 'init' })).source).toEqual({ kind: 'init' });
  });
});

describe('register form texts', () => {
  it('names the three ways in both languages', () => {
    expect(REPO_ORIGINS.map(repoOriginLabel)).toEqual(['已有本地仓库', '从远端克隆', '新建空项目']);
    expect(registerLabel('clone', true)).toBe('正在克隆…');
    expect(registerLabel('clone', false)).toBe('登记');
    setLang('en');
    expect(REPO_ORIGINS.map(repoOriginLabel)).toEqual([
      'Existing local repo',
      'Clone from a remote',
      'New empty project',
    ]);
    const texts = REPO_ORIGINS.flatMap((origin) => [
      repoOriginLabel(origin),
      repoOriginHint(origin),
      repoPathLabel(origin),
      targetBranchPlaceholder(origin),
      registerLabel(origin, true),
      registerLabel(origin, false),
    ]);
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('tells where the target branch comes from by default', () => {
    expect(targetBranchPlaceholder('clone')).toBe('默认：远端的默认分支');
    expect(targetBranchPlaceholder('init')).toBe('默认：main');
  });
});

describe('repos without verify commands', () => {
  it('are told apart by their verify commands only', () => {
    expect(lacksVerify({ verifyCommands: [] })).toBe(true);
    expect(lacksVerify({ verifyCommands: [' ', ''] })).toBe(true);
    expect(lacksVerify({ verifyCommands: ['npm test'] })).toBe(false);
  });

  it('get a badge and a warning in both languages', () => {
    expect(noVerifyBadge()).toBe('没有检查命令');
    expect(noVerifyWarning()).toContain('没有检查命令：Run 的改动不经检查就会进入评审和合并');
    setLang('en');
    expect(noVerifyBadge()).toBe('No verify commands');
    expect(noVerifyWarning()).toMatch(/^No verify commands: /);
    expect(`${noVerifyBadge()}\n${noVerifyWarning()}`).not.toMatch(/[一-鿿]/);
  });
});

describe('detecting commands on the edit form', () => {
  const suggested = {
    command: 'npm run dev',
    readyPath: '/',
    basis: 'Node：package.json 的 scripts 里有 dev',
  };
  const detection = (
    verify: string[],
    setup: string[],
    serve: RepoDetection['serve'] = null,
  ): RepoDetection => ({
    branch: 'main',
    commit: '0123456789abcdef',
    verify,
    setup,
    serve,
    envVars: null,
    image: null,
    imageSkipped: [],
    basis: ['Go：go.mod'],
  });

  it('tells the human to adopt a suggested start command, which fills no box by itself', () => {
    const both = detectionNote(detection(['npm test'], ['npm ci'], suggested));
    expect(both).toContain('点「保存」才生效');
    expect(both).toContain('建议的启动命令不会自动填进「服务」一栏，要用就点那里的「采用建议」');
    const serveOnly = detectionNote(detection([], [], suggested));
    expect(serveOnly).toContain('准备命令和检查命令没有可填的建议');
    expect(serveOnly).toContain('「采用建议」');
    expect(serveOnly).not.toContain('。没有可填的建议');
    // Without one, it is not mentioned.
    expect(detectionNote(detection(['npm test'], []))).not.toContain('启动命令');
    expect(detectionNote(detection([], []))).not.toContain('启动命令');
    expect(adoptSuggestionLabel()).toBe('采用建议');
    expect(noServeSuggestionNote()).toContain('没有建议启动命令');
    setLang('en');
    const texts = [
      detectionNote(detection(['npm test'], ['npm ci'], suggested)),
      detectionNote(detection([], [], suggested)),
      adoptSuggestionLabel(),
      noServeSuggestionNote(),
    ];
    expect(texts[0]).toContain('choose Use the suggestion there');
    expect(texts[1]).toContain('No setup or verify commands to suggest');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('puts a suggested start command and ready path in the service boxes, keeping the timeout', () => {
    const typed: ServeForm = {
      command: 'node x.js',
      readyPath: '/health',
      readyTimeoutSeconds: '30',
    };
    expect(adoptServeSuggestion(typed, suggested)).toEqual({
      command: 'npm run dev',
      readyPath: '/',
      readyTimeoutSeconds: '30',
    });
    expect(adoptServeSuggestion(emptyServeForm(), suggested)).toEqual({
      command: 'npm run dev',
      readyPath: '/',
      readyTimeoutSeconds: '',
    });
    expect(typed.command).toBe('node x.js');
  });

  it('knows when the service boxes hold the suggestion already', () => {
    const form = (command: string, readyPath: string): ServeForm => ({
      command,
      readyPath,
      readyTimeoutSeconds: '45',
    });
    expect(serveSuggestionAdopted(form('npm run dev', '/'), suggested)).toBe(true);
    expect(serveSuggestionAdopted(form(' npm run dev ', ' / '), suggested)).toBe(true);
    // A blank ready path is the default one, which is what is suggested.
    expect(serveSuggestionAdopted(form('npm run dev', ''), suggested)).toBe(true);
    expect(serveSuggestionAdopted(form('npm run dev', '/health'), suggested)).toBe(false);
    expect(serveSuggestionAdopted(form('npm start', '/'), suggested)).toBe(false);
    expect(serveSuggestionAdopted(emptyServeForm(), suggested)).toBe(false);
    expect(
      serveSuggestionAdopted(form('npm run dev', ''), { ...suggested, readyPath: '/health' }),
    ).toBe(false);
  });

  it('fills a box with its suggestions and leaves one without as typed', () => {
    expect(detectedBox(['go build ./...', 'go test ./...'], 'make')).toBe(
      'go build ./...\ngo test ./...',
    );
    expect(detectedBox([], 'npm test\nnpm run lint')).toBe('npm test\nnpm run lint');
  });

  it('says what it read and what became of the boxes, in both languages', () => {
    const found = detection(['go test ./...'], ['go mod download']);
    expect(detectionNote(found)).toContain('目标分支 main（提交 01234567）');
    expect(detectionNote(found)).toContain('点「保存」才生效');
    expect(detectionNote(detection([], []))).toContain('没有可填的建议');
    expect(detectLabel(false)).toBe('按项目文件探测');
    setLang('en');
    const texts = [
      detectionNote(found),
      detectionNote(detection([], [])),
      detectLabel(false),
      detectLabel(true),
    ];
    expect(texts[0]).toContain('target branch main (commit 01234567)');
    expect(texts[1]).toContain('Nothing to suggest');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('a trial of the commands', () => {
  const result = (
    kind: RepoTrialResult['kind'],
    command: string,
    extra: Partial<RepoTrialResult> = {},
  ): RepoTrialResult => ({
    kind,
    command,
    ok: true,
    exitCode: 0,
    timedOut: false,
    durationMs: 1500,
    outputTail: '',
    missingProgram: null,
    ...extra,
  });
  const trial = (extra: Partial<RepoTrial> = {}): RepoTrial => ({
    repoId: 'repo-1',
    status: 'running',
    branch: 'main',
    sha: '0123456789abcdef',
    image: null,
    startedAt: '2026-11-27T10:00:00.000Z',
    endedAt: null,
    setupCommands: ['npm ci'],
    verifyCommands: ['npm test', 'npm run lint'],
    serve: null,
    results: [],
    serviceResult: null,
    error: null,
    log: null,
    ...extra,
  });
  const states = (t: RepoTrial) => trialRows(t).map((r) => `${r.kind}:${r.command}:${r.state}`);

  it('shows the command running, those waiting, and the results so far', () => {
    expect(states(trial())).toEqual([
      'setup:npm ci:running',
      'verify:npm test:waiting',
      'verify:npm run lint:waiting',
    ]);
    const going = trial({ results: [result('setup', 'npm ci')] });
    expect(states(going)).toEqual([
      'setup:npm ci:passed',
      'verify:npm test:running',
      'verify:npm run lint:waiting',
    ]);
    expect(trialRows(going)[0]?.result).toEqual(result('setup', 'npm ci'));
  });

  it('marks the commands after a failure as not run once it is over', () => {
    const failed = trial({
      status: 'failed',
      results: [
        result('setup', 'npm ci'),
        result('verify', 'npm test', { ok: false, exitCode: 1 }),
      ],
    });
    expect(states(failed)).toEqual([
      'setup:npm ci:passed',
      'verify:npm test:failed',
      'verify:npm run lint:skipped',
    ]);
    // A missing program: only its command has a result, wherever it is.
    const missing = trial({
      status: 'failed',
      results: [
        result('verify', 'npm run lint', { ok: false, exitCode: null, missingProgram: 'npm' }),
      ],
    });
    expect(states(missing)).toEqual([
      'setup:npm ci:skipped',
      'verify:npm test:skipped',
      'verify:npm run lint:failed',
    ]);
  });

  it('gives each result to its own command when one is listed twice or in both groups', () => {
    const twice = trial({
      status: 'passed',
      setupCommands: ['make'],
      verifyCommands: ['make', 'make'],
      results: [result('setup', 'make'), result('verify', 'make'), result('verify', 'make')],
    });
    expect(states(twice)).toEqual([
      'setup:make:passed',
      'verify:make:passed',
      'verify:make:passed',
    ]);
    expect(trialRows(trial({ setupCommands: [], verifyCommands: [] }))).toEqual([]);
  });

  it('says how each command went, in both languages', () => {
    const rows = trialRows(
      trial({
        status: 'failed',
        verifyCommands: ['a', 'b', 'c', 'd', 'e'],
        results: [
          result('setup', 'npm ci'),
          result('verify', 'a', { ok: false, exitCode: 2 }),
          result('verify', 'b', { ok: false, exitCode: null, timedOut: true }),
          result('verify', 'c', { ok: false, exitCode: null }),
          result('verify', 'd', { ok: false, exitCode: null, missingProgram: 'pnpm' }),
        ],
      }),
    );
    const notes = () => rows.map(trialRowNote);
    expect(notes()).toEqual([
      '通过（2 秒）',
      '退出码 2',
      '超时',
      '被中止',
      '找不到 pnpm',
      '没有运行',
    ]);
    expect(trialStatusBadge('failed')).toEqual({ label: '没通过', tone: 'danger' });
    expect(missingProgramNote('pnpm')).toContain('运行环境里找不到 `pnpm`');
    expect(trialLabel(false, true)).toBe('试运行表单里的命令和服务');
    const now = Date.parse('2026-11-27T10:00:05.000Z');
    expect(trialSummary(trial(), now)).toContain('目标分支 main（提交 01234567）');
    expect(trialSummary(trial(), now)).toContain('已用 5 秒');

    setLang('en');
    const texts = [
      ...notes(),
      ...trialRows(trial()).map(trialRowNote),
      ...(['running', 'passed', 'failed'] as const).map((s) => trialStatusBadge(s).label),
      missingProgramNote('pnpm'),
      trialLabel(false, false),
      trialLabel(false, true),
      trialLabel(true, false),
      trialSummary(trial(), now),
      trialSummary(trial({ sha: null, status: 'failed', endedAt: '2026-11-27T10:01:05.000Z' })),
    ];
    expect(texts[0]).toBe('passed (2s)');
    expect(texts.at(-1)).toContain('target branch main · started at');
    expect(texts.at(-1)).toContain('took 1m 5s');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it("tells what kept a command from running in the repo's image, in both languages", () => {
    const image = 'node:24';
    const rows = trialRows(
      trial({
        status: 'failed',
        setupCommands: [],
        verifyCommands: ['a', 'b', 'c', 'd'],
        results: [
          result('verify', 'a', {
            ok: false,
            exitCode: null,
            missingProgram: 'docker',
            container: { kind: 'docker', image },
          }),
          result('verify', 'b', {
            ok: false,
            exitCode: null,
            missingProgram: '/opt/bin/docker',
            container: { kind: 'docker', image },
          }),
          result('verify', 'c', {
            ok: false,
            exitCode: 125,
            missingProgram: image,
            container: { kind: 'image', image },
          }),
          result('verify', 'd', {
            ok: false,
            exitCode: 127,
            missingProgram: 'pnpm',
            container: { kind: 'program', image },
          }),
        ],
      }),
    );
    const notes = () => [
      ...rows.map(trialRowNote),
      ...rows.map((row) =>
        missingProgramNote(row.result?.missingProgram ?? '', row.result?.container),
      ),
    ];
    expect(notes()).toEqual([
      '本机找不到 docker',
      '本机找不到 docker（/opt/bin/docker）',
      'docker 运行不了镜像 node:24',
      '镜像里找不到 pnpm',
      expect.stringContaining('本机找不到 docker：这个仓库登记了镜像 node:24'),
      expect.stringContaining('本机找不到 docker（/opt/bin/docker）'),
      expect.stringContaining('docker 没能用镜像 node:24 运行容器（退出码 125）'),
      expect.stringContaining('镜像 node:24 里找不到 `pnpm`'),
    ]);
    // Not this machine's PATH: that is for programs missing here.
    expect(notes().slice(4).join('\n')).not.toContain('PATH');
    expect(notes()[4]).toContain('bins.docker');
    // Without a container, as before.
    expect(missingProgramNote('pnpm', undefined)).toBe(missingProgramNote('pnpm'));
    expect(missingProgramNote('pnpm')).toContain('PATH');

    setLang('en');
    expect(notes()).toEqual([
      'docker not found on this machine',
      'docker (/opt/bin/docker) not found on this machine',
      'docker could not run the image node:24',
      'pnpm not found in the image',
      expect.stringContaining('docker is not found on this machine: this repo registered'),
      expect.stringContaining('docker (/opt/bin/docker) is not found on this machine'),
      expect.stringContaining('docker could not run a container of the image node:24'),
      expect.stringContaining('`pnpm` is not found in the image node:24'),
    ]);
    expect(notes().join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('says where the trial runs: in containers of the image, or this machine’s shell', () => {
    expect(trialWhere(trial())).toBe('在本机的 shell 里运行');
    expect(trialWhere(trial({ image: 'node:24' }))).toBe('在镜像 node:24 的容器里运行');

    setLang('en');
    expect(trialWhere(trial())).toBe("Runs in this machine's shell");
    expect(trialWhere(trial({ image: 'node:24' }))).toBe('Runs in containers of the image node:24');
  });

  it('sets apart what the environment kept from running: no docker, an image docker cannot run', () => {
    const image = 'ghcr.io/acme/tools:1';
    const docker = (program: string) =>
      result('setup', 'npm ci', {
        ok: false,
        exitCode: null,
        missingProgram: program,
        container: { kind: 'docker', image },
      });
    const pull = (kind: 'setup' | 'verify', command: string) =>
      result(kind, command, {
        ok: false,
        exitCode: 125,
        missingProgram: image,
        container: { kind: 'image', image },
      });
    const service = (extra: Partial<RepoTrialService>): RepoTrialService => ({
      ok: false,
      reason: 'exited',
      exitCode: 125,
      url: null,
      port: 4000,
      durationMs: 300,
      outputTail: '',
      missingProgram: image,
      container: { kind: 'image', image },
      ...extra,
    });
    const failed = (extra: Partial<RepoTrial>) => trial({ status: 'failed', image, ...extra });

    const noDocker = failed({ results: [docker('docker')] });
    const noDockerAt = failed({ results: [docker('/opt/bin/docker')] });
    const noPull = failed({ results: [pull('setup', 'npm ci')] });
    const noServicePull = failed({
      setupCommands: [],
      serve: { command: 'npm start', readyPath: '/', readyTimeoutSeconds: 30 },
      serviceResult: service({}),
      results: [pull('verify', 'npm test')],
    });
    const texts = () => [
      trialEnvironmentProblem(noDocker),
      trialEnvironmentProblem(noDockerAt),
      trialEnvironmentProblem(noPull),
      trialEnvironmentProblem(noServicePull),
    ];
    const [dockerNote, dockerAtNote, pullNote, servicePullNote] = texts();
    expect(dockerNote).toContain('运行环境的问题，不是命令写错了：本机找不到 docker，');
    expect(dockerNote).toContain(`镜像 ${image} 的容器`);
    expect(dockerNote).toContain('bins.docker');
    expect(dockerAtNote).toContain('本机找不到 docker（/opt/bin/docker）');
    expect(pullNote).toContain(`运行环境的问题，不是命令写错了：docker 运行不了镜像 ${image}`);
    expect(pullNote).toContain('退出码 125');
    expect(pullNote).toContain('拉不到');
    // The service's and a verify command's are one problem, said once.
    expect(servicePullNote).toBe(pullNote);
    // Each row keeps its own note as well, classified the same way.
    expect(trialRows(noPull).map(trialRowNote)[0]).toBe(`docker 运行不了镜像 ${image}`);
    expect(trialRows(noDocker).map(trialRowNote)[0]).toBe('本机找不到 docker');
    expect(trialServiceView(noServicePull).note).toBe(`docker 运行不了镜像 ${image}`);

    // Not the environment's: no note. A program the image lacks is left to its row, as is one
    // missing from this machine's PATH, a failing command, or a service that did not answer.
    const none = [
      trial(),
      trial({ status: 'passed', image, results: [result('setup', 'npm ci')] }),
      failed({
        results: [
          result('setup', 'npm ci', {
            ok: false,
            exitCode: 127,
            missingProgram: 'pnpm',
            container: { kind: 'program', image },
          }),
        ],
      }),
      trial({
        status: 'failed',
        results: [result('setup', 'npm ci', { ok: false, exitCode: null, missingProgram: 'npm' })],
      }),
      failed({ results: [result('verify', 'npm test', { ok: false, exitCode: 1 })] }),
      failed({
        serve: { command: 'npm start', readyPath: '/', readyTimeoutSeconds: 30 },
        serviceResult: service({ reason: 'timeout', exitCode: null, missingProgram: null }),
      }),
    ];
    expect(none.map(trialEnvironmentProblem)).toEqual(none.map(() => null));

    setLang('en');
    const [enDocker, enDockerAt, enPull, enServicePull] = texts();
    expect(enDocker).toContain(
      'A problem of the environment, not a wrong command: docker is not found on this machine',
    );
    expect(enDocker).toContain('bins.docker');
    expect(enDockerAt).toContain('docker (/opt/bin/docker) is not found on this machine');
    expect(enPull).toContain(`docker could not run the image ${image} (exit code 125)`);
    expect(enServicePull).toBe(enPull);
    expect(texts().join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('runs no verify command while the service is still to start or starting', () => {
    const serve = { command: 'npm run dev', readyPath: '/', readyTimeoutSeconds: 120 };
    const starting = trial({ serve, results: [result('setup', 'npm ci')] });
    expect(states(starting)).toEqual([
      'setup:npm ci:passed',
      'verify:npm test:waiting',
      'verify:npm run lint:waiting',
    ]);
    expect(states(trial({ serve }))).toEqual([
      'setup:npm ci:running',
      'verify:npm test:waiting',
      'verify:npm run lint:waiting',
    ]);
    // Once it answered or was given up on, the verify commands run.
    const answered = trial({
      serve,
      results: [result('setup', 'npm ci')],
      serviceResult: {
        ok: false,
        reason: 'timeout',
        exitCode: null,
        url: null,
        port: 4000,
        durationMs: 120_000,
        outputTail: '',
        missingProgram: null,
      },
    });
    expect(states(answered)).toEqual([
      'setup:npm ci:passed',
      'verify:npm test:running',
      'verify:npm run lint:waiting',
    ]);
  });
});

describe('the service of a trial', () => {
  const serve = { command: 'npm run dev', readyPath: '/', readyTimeoutSeconds: 30 };
  const passed = (command: string): RepoTrialResult => ({
    kind: 'setup',
    command,
    ok: true,
    exitCode: 0,
    timedOut: false,
    durationMs: 1000,
    outputTail: '',
    missingProgram: null,
  });
  const service = (extra: Partial<RepoTrialService>): RepoTrialService => ({
    ok: false,
    reason: 'exited',
    exitCode: 1,
    url: null,
    port: 53817,
    durationMs: 2400,
    outputTail: 'Error: listen EADDRINUSE',
    missingProgram: null,
    ...extra,
  });
  const trial = (
    extra: Partial<
      Pick<RepoTrial, 'status' | 'setupCommands' | 'results' | 'serve' | 'serviceResult'>
    > = {},
  ) => ({
    status: 'running' as RepoTrial['status'],
    setupCommands: ['npm ci', 'npm run build'],
    results: [] as RepoTrialResult[],
    serve: serve as RepoTrial['serve'],
    serviceResult: null as RepoTrialService | null,
    ...extra,
  });
  const ready = service({
    ok: true,
    reason: null,
    exitCode: null,
    url: 'http://127.0.0.1:53817',
    outputTail: 'listening',
  });
  const setupDone = [passed('npm ci'), passed('npm run build')];

  it('is not tried without a start command', () => {
    const view = trialServiceView(trial({ serve: null }));
    expect(view).toEqual({
      state: 'none',
      row: 'skipped',
      command: null,
      note: '没有启动命令，不试服务',
      outputTail: null,
      missingProgram: null,
    });
    expect(trialServiceView(trial({ serve: null, status: 'passed' })).state).toBe('none');
  });

  it('waits for the setup commands, then starts', () => {
    expect(trialServiceView(trial())).toMatchObject({
      state: 'waiting',
      row: 'waiting',
      command: 'npm run dev',
      note: '等准备命令通过后起服务',
      outputTail: null,
    });
    expect(trialServiceView(trial({ results: [passed('npm ci')] })).state).toBe('waiting');
    expect(trialServiceView(trial({ results: setupDone }))).toMatchObject({
      state: 'starting',
      row: 'running',
      note: '起服务中…（最多等 30 秒就绪）',
    });
    // Without setup commands it starts at once.
    expect(trialServiceView(trial({ setupCommands: [] })).state).toBe('starting');
  });

  it('says where it was ready and how long it took', () => {
    const view = trialServiceView(
      trial({ status: 'passed', results: setupDone, serviceResult: ready }),
    );
    expect(view).toEqual({
      state: 'ready',
      row: 'passed',
      command: 'npm run dev',
      note: '已就绪：http://127.0.0.1:53817，用时 2 秒，随后已停掉',
      outputTail: 'listening',
      missingProgram: null,
    });
    // The verify commands may still run after it.
    expect(trialServiceView(trial({ results: setupDone, serviceResult: ready })).state).toBe(
      'ready',
    );
  });

  it('tells a timeout from an early exit, with the end of its output', () => {
    const timedOut = trialServiceView(
      trial({
        status: 'failed',
        results: setupDone,
        serviceResult: service({ reason: 'timeout', exitCode: null, durationMs: 30_000 }),
      }),
    );
    expect(timedOut).toMatchObject({
      state: 'timeout',
      row: 'failed',
      note: '超时：30 秒内没有就绪',
      outputTail: 'Error: listen EADDRINUSE',
    });
    const exited = trialServiceView(
      trial({ status: 'failed', results: setupDone, serviceResult: service({}) }),
    );
    expect(exited).toMatchObject({
      state: 'exited',
      row: 'failed',
      note: '进程提前退出（退出码 1）',
    });
    const signalled = trialServiceView(
      trial({ status: 'failed', results: setupDone, serviceResult: service({ exitCode: null }) }),
    );
    expect(signalled.note).toBe('进程提前退出');
    const aborted = trialServiceView(
      trial({
        status: 'failed',
        results: setupDone,
        serviceResult: service({ reason: 'aborted', exitCode: null, outputTail: '' }),
      }),
    );
    expect(aborted).toMatchObject({
      state: 'aborted',
      row: 'failed',
      note: '被中止（Master 停止了）',
      outputTail: '',
    });
  });

  it('names the program its start command could not find', () => {
    // Found before anything ran: nothing did, the service was not started.
    const notStarted = service({ exitCode: null, port: null, durationMs: 0, outputTail: '' });
    const missing = { ...notStarted, missingProgram: 'uv' };
    expect(trialServiceView(trial({ status: 'failed', serviceResult: missing }))).toEqual({
      state: 'missing',
      row: 'failed',
      command: 'npm run dev',
      note: '找不到 uv',
      outputTail: '',
      missingProgram: 'uv',
    });
    // Found once it exited, as the shell does.
    const exited = service({ exitCode: 127, missingProgram: 'uv' });
    expect(
      trialServiceView(trial({ status: 'failed', results: setupDone, serviceResult: exited })),
    ).toMatchObject({ state: 'missing', note: '找不到 uv', missingProgram: 'uv' });
    expect(
      trialRows({
        ...trial({ status: 'failed', serviceResult: missing }),
        verifyCommands: ['npm test'],
      }).map((r) => r.state),
    ).toEqual(['skipped', 'skipped', 'skipped']);
  });

  it("tells what kept it from running in the repo's image, in both languages", () => {
    const image = 'node:24';
    const notStarted = service({ exitCode: null, port: null, durationMs: 0, outputTail: '' });
    const results: RepoTrialService[] = [
      // Found before anything ran.
      { ...notStarted, missingProgram: 'docker', container: { kind: 'docker', image } },
      { ...notStarted, missingProgram: '/opt/bin/docker', container: { kind: 'docker', image } },
      service({ exitCode: 125, missingProgram: image, container: { kind: 'image', image } }),
      service({ exitCode: 127, missingProgram: 'pnpm', container: { kind: 'program', image } }),
    ];
    const views = () =>
      results.map((serviceResult) => trialServiceView(trial({ status: 'failed', serviceResult })));
    for (const [i, view] of views().entries()) {
      expect(view).toMatchObject({
        state: 'missing',
        row: 'failed',
        missingProgram: results[i]?.missingProgram,
        container: results[i]?.container,
      });
    }
    /** Each view's note, then the note under it, as the service row shows them. */
    const notes = () => {
      const all = views();
      return [
        ...all.map((v) => v.note),
        ...all.map((v) => missingProgramNote(v.missingProgram ?? '', v.container)),
      ];
    };
    expect(notes()).toEqual([
      '本机找不到 docker',
      '本机找不到 docker（/opt/bin/docker）',
      'docker 运行不了镜像 node:24',
      '镜像里找不到 pnpm',
      expect.stringContaining('准备命令、检查命令和服务都要在它的容器里执行'),
      expect.stringContaining('本机找不到 docker（/opt/bin/docker）'),
      expect.stringContaining('docker 没能用镜像 node:24 运行容器（退出码 125）'),
      expect.stringContaining('镜像 node:24 里找不到 `pnpm`'),
    ]);
    expect(notes().slice(4).join('\n')).not.toContain('PATH');
    // A program missing from this machine has no container to tell of.
    const here = trialServiceView(
      trial({ status: 'failed', serviceResult: { ...notStarted, missingProgram: 'uv' } }),
    );
    expect(here).not.toHaveProperty('container');
    expect(missingProgramNote(here.missingProgram ?? '', here.container)).toContain('PATH');

    setLang('en');
    expect(notes()).toEqual([
      'docker not found on this machine',
      'docker (/opt/bin/docker) not found on this machine',
      'docker could not run the image node:24',
      'pnpm not found in the image',
      expect.stringContaining('setup and verify commands and its service run in containers of it'),
      expect.stringContaining('docker (/opt/bin/docker) is not found on this machine'),
      expect.stringContaining('docker could not run a container of the image node:24'),
      expect.stringContaining('`pnpm` is not found in the image node:24'),
    ]);
    expect(notes().join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('is not run after a setup command failed, or when the trial ended before it', () => {
    const failedSetup = [passed('npm ci'), { ...passed('npm run build'), ok: false, exitCode: 2 }];
    for (const status of ['running', 'failed'] as const) {
      expect(trialServiceView(trial({ status, results: failedSetup }))).toMatchObject({
        state: 'skipped',
        row: 'skipped',
        note: '没有运行（准备命令没通过）',
        outputTail: null,
      });
    }
    // The target branch could not be read, say.
    expect(trialServiceView(trial({ status: 'failed' }))).toMatchObject({
      state: 'skipped',
      note: '没有运行',
    });
    // A missing program keeps every command from running.
    const missing = {
      ...passed('npm test'),
      kind: 'verify' as const,
      ok: false,
      exitCode: null,
      missingProgram: 'npm',
    };
    expect(trialServiceView(trial({ status: 'failed', results: [missing] })).note).toBe('没有运行');
  });

  it('is described in both languages', () => {
    expect(trialServiceLabel()).toBe('服务');
    expect(trialHint('main', false)).toContain('起登记的服务');
    expect(trialHint('main', true)).toContain('用表单里的命令和服务设置（不保存）');
    expect(trialNothingNote()).toContain('也没有启动命令');
    setLang('en');
    const views = [
      trial({ serve: null }),
      trial(),
      trial({ results: setupDone }),
      trial({ results: setupDone, serviceResult: ready }),
      trial({ results: setupDone, serviceResult: service({ reason: 'timeout', exitCode: null }) }),
      trial({ results: setupDone, serviceResult: service({}) }),
      trial({ results: setupDone, serviceResult: service({ exitCode: null }) }),
      trial({ results: setupDone, serviceResult: service({ reason: 'aborted', exitCode: null }) }),
      trial({ status: 'failed', results: [{ ...passed('npm ci'), ok: false, exitCode: 1 }] }),
      trial({ status: 'failed' }),
      trial({ status: 'failed', serviceResult: service({ missingProgram: 'uv' }) }),
    ].map((t) => trialServiceView(t).note);
    expect(views).toEqual([
      'no start command, so no service to try',
      'starts once the setup commands pass',
      'starting… (ready within 30 seconds at most)',
      'ready at http://127.0.0.1:53817 after 2s, then stopped',
      'timed out: not ready within 30 seconds',
      'exited before it was ready (exit code 1)',
      'exited before it was ready',
      'stopped (the Master stopped)',
      'not run (a setup command failed)',
      'not run',
      'uv not found',
    ]);
    expect(
      trialServiceView(
        trial({
          serve: { ...serve, readyTimeoutSeconds: 1 },
          serviceResult: service({ reason: 'timeout', exitCode: null }),
        }),
      ).note,
    ).toBe('timed out: not ready within 1 second');
    const texts = [
      ...views,
      trialServiceLabel(),
      trialHint('main', false),
      trialHint('main', true),
      trialNothingNote(),
    ];
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('the service boxes of the edit form', () => {
  const serve = (extra: Partial<ServeForm> = {}): ServeForm => ({
    command: ' npm start ',
    readyPath: ' /health ',
    readyTimeoutSeconds: ' 30 ',
    ...extra,
  });

  it('start from the saved service, or blank without one', () => {
    expect(
      serveFormInit({ command: 'npm start', readyPath: '/health', readyTimeoutSeconds: 30 }),
    ).toEqual({ command: 'npm start', readyPath: '/health', readyTimeoutSeconds: '30' });
    expect(serveFormInit(null)).toEqual(emptyServeForm());
    expect(serveFormBlank(emptyServeForm())).toBe(true);
    expect(serveFormBlank(serve({ command: ' ', readyPath: '', readyTimeoutSeconds: '' }))).toBe(
      true,
    );
    expect(serveFormBlank(serve({ command: '', readyPath: '', readyTimeoutSeconds: '30' }))).toBe(
      false,
    );
  });

  it('send the trimmed settings', () => {
    expect(serveInput(serve())).toEqual({
      command: 'npm start',
      readyPath: '/health',
      readyTimeoutSeconds: 30,
    });
  });

  it('send the defaults for a blank ready path or timeout', () => {
    expect(serveInput(serve({ readyPath: ' ', readyTimeoutSeconds: '' }))).toEqual({
      command: 'npm start',
      readyPath: '/',
      readyTimeoutSeconds: 120,
    });
  });

  it('send null, which removes the service, without a start command', () => {
    expect(serveInput(serve({ command: '  ' }))).toBeNull();
    expect(serveInput(emptyServeForm())).toBeNull();
  });

  it('check the ready path and timeout by the rules of the API', () => {
    expect(serveFormProblems(serve())).toEqual([]);
    expect(serveFormProblems(serve({ readyPath: '', readyTimeoutSeconds: '' }))).toEqual([]);
    expect(serveFormProblems(serve({ readyTimeoutSeconds: '1' }))).toEqual([]);
    expect(serveFormProblems(serve({ readyTimeoutSeconds: '3600' }))).toEqual([]);
    expect(serveFormProblems(serve({ readyPath: 'health' }))).toEqual(['就绪路径必须以 / 开头']);
    for (const readyTimeoutSeconds of ['0', '3601', '1.5', '-1', 'abc', '1e3']) {
      expect(serveFormProblems(serve({ readyTimeoutSeconds }))).toEqual([
        '就绪超时必须是 1 到 3600 之间的整数（秒）',
      ]);
    }
    expect(serveFormProblems(serve({ readyPath: 'x', readyTimeoutSeconds: '0' }))).toHaveLength(2);
  });

  it('have nothing to check without a start command: the other boxes are not sent', () => {
    expect(
      serveFormProblems(serve({ command: '', readyPath: 'x', readyTimeoutSeconds: '0' })),
    ).toEqual([]);
  });

  it('go into the PATCH body with the rest of the edit form', () => {
    expect(
      repoPatch({
        targetBranch: ' main ',
        verify: 'npm test\n\n',
        setup: ' npm ci ',
        serve: serve(),
      }),
    ).toEqual({
      targetBranch: 'main',
      verifyCommands: ['npm test'],
      setupCommands: ['npm ci'],
      serve: { command: 'npm start', readyPath: '/health', readyTimeoutSeconds: 30 },
    });
    expect(
      repoPatch({ targetBranch: 'main', verify: '', setup: '', serve: emptyServeForm() }).serve,
    ).toBeNull();
  });

  it('are described in both languages', () => {
    expect(serveLabel()).toBe('服务启动命令');
    expect(serveSummary({ readyPath: '/health', readyTimeoutSeconds: 30 })).toBe(
      '就绪路径 /health，最多等 30 秒',
    );
    expect(serveTimeoutHint()).toContain('1–3600');
    expect(noServeNote()).toMatch(/^无/);
    setLang('en');
    expect(serveSummary({ readyPath: '/', readyTimeoutSeconds: 1 })).toBe(
      'ready at /, within 1 second',
    );
    expect(serveSummary({ readyPath: '/', readyTimeoutSeconds: 120 })).toBe(
      'ready at /, within 120 seconds',
    );
    const texts = [
      serveLabel(),
      serveHint(),
      serveReadyPathHint(),
      serveTimeoutHint(),
      noServeNote(),
      ...serveFormProblems(serve({ readyPath: 'x', readyTimeoutSeconds: '0' })),
    ];
    expect(texts.at(-2)).toBe('The ready path must start with /');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('secret file form', () => {
  const file = (path: string, content = ''): SecretFileForm => ({ path, content });

  it('saves the trimmed path with the content as it is, the other files left out', () => {
    const request = secretFileRequest(file('  config/local.json ', ' {"key": "v"}\n'));
    expect(request).toEqual({ 'config/local.json': ' {"key": "v"}\n' });
    expect(secretFilePath(file(' .env\t'))).toBe('.env');
  });

  it('keeps a path such as __proto__ a path of its own', () => {
    const request = secretFileRequest(file('__proto__', 'x'));
    expect(Object.keys(request)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(request))).toEqual(Object.fromEntries([['__proto__', 'x']]));
    expect(Object.keys(secretFileDeletion('__proto__'))).toEqual(['__proto__']);
  });

  it('deletes one path with null', () => {
    expect(secretFileDeletion('.env')).toEqual({ '.env': null });
  });

  it('needs a path, and a content within the limit counted in UTF-8 bytes', () => {
    expect(secretFileFormProblems(file('.env', 'A=1'), [])).toEqual([]);
    // An empty file is a file too.
    expect(secretFileFormProblems(file('.env'), [])).toEqual([]);
    expect(secretFileFormProblems(file('  ', 'A=1'), [])).toEqual(['要填文件的路径']);
    expect(secretFileFormProblems(file('.env', 'x'.repeat(MAX_REPO_FILE_BYTES)), [])).toEqual([]);
    expect(secretFileFormProblems(file('.env', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)), [])).toEqual([
      '内容超过了 1.0 MB 的上限',
    ]);
    expect(secretFileContentProblem(file('.env', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)))).toBe(
      '内容超过了 1.0 MB 的上限',
    );
    // Three bytes each: fewer characters than the limit, more bytes.
    const wide = '密'.repeat(Math.floor(MAX_REPO_FILE_BYTES / 3) + 1);
    expect(wide.length).toBeLessThan(MAX_REPO_FILE_BYTES);
    expect(secretFileFormProblems(file('.env', wide), [])).toHaveLength(1);
  });

  it('checks the path by the rules the API has, saying which path is wrong', () => {
    for (const path of ['.env', 'config/local.json', ' .env.local ', '.github/key.json']) {
      expect(secretFilePathProblem(file(path), []), path).toBeNull();
    }
    expect(secretFilePathProblem(file('../x'), [])).toContain('"../x"');
    expect(secretFilePathProblem(file('.git/config'), [])).toContain('.git');
    expect(secretFilePathProblem(file('/etc/hosts'), [])).toContain('不能以 / 开头');
    expect(secretFilePathProblem(file('a\\b'), [])).toContain('反斜杠');
    expect(secretFilePathProblem(file('config/'), [])).toContain('空的一级');
    // The same check as the Master's, word for word.
    for (const path of ['../x', '.git/config', '/etc/hosts', 'a//b', '.GIT/x']) {
      expect(secretFilePathProblem(file(path), [])).toBe(repoFilePathProblem(path));
      expect(secretFileFormProblems(file(path, 'x'), [])).toEqual([repoFilePathProblem(path)]);
    }
  });

  it("checks the path against the repo's other secret files", () => {
    const files = [{ path: '.env' }, { path: 'config/local.json' }];
    // A path registered already is replaced, not a clash.
    expect(secretFilePathProblem(file('.env'), files)).toBeNull();
    expect(secretFilePathProblem(file('config/other.json'), files)).toBeNull();
    expect(secretFilePathProblem(file('.ENV'), files)).toBe(
      '私密文件 .env 和 .ENV 只有大小写不同，在不区分大小写的文件系统（比如 macOS）上是同一个文件',
    );
    expect(secretFilePathProblem(file('config'), files)).toBe(
      '私密文件 config/local.json 会在 config 这个目录里，而 config 自己也是私密文件',
    );
    expect(secretFilePathProblem(file('.env/x'), files)).toContain('会在 .env 这个目录里');
  });

  it('reads a picked file within the limit only', () => {
    expect(pickedFileProblem('.env', 12)).toBeNull();
    expect(pickedFileProblem('.env', MAX_REPO_FILE_BYTES)).toBeNull();
    expect(pickedFileProblem('key.json', 3 * 1024 * 1024)).toBe(
      'key.json 有 3.0 MB，超过了私密文件 1.0 MB 的上限，没有读进来',
    );
  });

  it('names the path after a picked file only when none was typed', () => {
    expect(pickedFilePath('', '.env')).toBe('.env');
    expect(pickedFilePath('  ', 'key.json')).toBe('key.json');
    expect(pickedFilePath('config/key.json', 'downloaded.json')).toBe('config/key.json');
  });

  it('tells when the path added is registered already', () => {
    const files = [{ path: '.env' }, { path: 'config/local.json' }];
    expect(secretFileRegistered(file(' .env '), files)).toBe(true);
    expect(secretFileRegistered(file('.env.local'), files)).toBe(false);
    expect(secretFileRegistered(file('.env'), [])).toBe(false);
  });

  it('is described in English without Chinese left', () => {
    setLang('en');
    const texts = [
      ...secretFileFormProblems(file('', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)), []),
      pickedFileProblem('key.json', 2 * MAX_REPO_FILE_BYTES) ?? '',
    ];
    expect(texts).toEqual([
      "The file's path is needed",
      'The content is larger than the limit of 1.0 MB',
      'key.json is 2.0 MB, over the limit of 1.0 MB for a secret file, so it was not read',
    ]);
    for (const path of ['../x', '.git/config', '/etc/hosts', 'a\\b', 'a//b', '.ENV', 'config']) {
      texts.push(secretFilePathProblem(file(path), [{ path: '.env' }, { path: 'config/a' }]) ?? '');
    }
    expect(texts.every((text) => text !== '')).toBe(true);
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('environment variables form', () => {
  const saved = [
    { name: 'API_KEY', set: true as const },
    { name: 'DATABASE_URL', set: true as const },
  ];
  /** The form for `saved` with the rows added after them. */
  const withRows = (...rows: [string, string][]): EnvForm =>
    rows.reduce((form, [name, value]) => {
      const added = envAddRow(form);
      const id = added.rows[added.rows.length - 1]?.id ?? -1;
      return envSetRow(added, id, { name, value });
    }, envFormInit(saved));

  it('starts from the names the repo has, each with a blank value', () => {
    const form = envFormInit(saved);
    expect(form.rows).toEqual([
      { id: 0, name: 'API_KEY', value: '', saved: true },
      { id: 1, name: 'DATABASE_URL', value: '', saved: true },
    ]);
    expect(form.savedNames).toEqual(['API_KEY', 'DATABASE_URL']);
    // A repo without variables starts with one blank row to fill in.
    expect(envFormInit([]).rows).toEqual([{ id: 0, name: '', value: '', saved: false }]);
    expect(envSetLabel()).toBe('已设置');
  });

  it('keeps every value left blank when saved unchanged', () => {
    const form = envFormInit(saved);
    expect(envRequest(form)).toEqual({ API_KEY: null, DATABASE_URL: null });
    expect(envFormChanged(form)).toBe(false);
    expect(envRowProblems(form).size).toBe(0);
  });

  it('replaces a value typed, keeps the others, and adds the rows added', () => {
    let form = envSetRow(envFormInit(saved), 0, { value: 'sk-new' });
    form = envAddRow(form);
    form = envSetRow(form, 2, { name: ' REDIS_URL ', value: ' redis://127.0.0.1 ' });
    expect(envRequest(form)).toEqual({
      API_KEY: 'sk-new',
      DATABASE_URL: null,
      // The name trimmed, the value as typed.
      REDIS_URL: ' redis://127.0.0.1 ',
    });
    expect(envFormChanged(form)).toBe(true);
    // The name of a variable the repo has stays as it is.
    expect(envSetRow(form, 0, { name: 'OTHER' }).rows[0]?.name).toBe('API_KEY');
  });

  it('deletes the variables whose rows were removed', () => {
    const form = envRemoveRow(envFormInit(saved), 1);
    expect(envRequest(form)).toEqual({ API_KEY: null });
    expect(envRemovedNames(form)).toEqual(['DATABASE_URL']);
    expect(envFormChanged(form)).toBe(true);
    // Removing every row deletes all of them.
    expect(envRequest(envRemoveRow(form, 0))).toEqual({});
    // A row added with the name again sets it anew.
    let again = envAddRow(form);
    again = envSetRow(again, 2, { name: 'DATABASE_URL', value: 'postgres://x' });
    expect(envRequest(again)).toEqual({ API_KEY: null, DATABASE_URL: 'postgres://x' });
    expect(envRemovedNames(again)).toEqual(['DATABASE_URL']);
    expect(envRowProblems(again).size).toBe(0);
  });

  it('leaves out the rows left blank, and sets an empty value a name was given', () => {
    const blank = envAddRow(envFormInit(saved));
    expect(envRequest(blank)).toEqual({ API_KEY: null, DATABASE_URL: null });
    expect(envFormChanged(blank)).toBe(false);
    expect(envRowProblems(blank).size).toBe(0);
    expect(envRequest(withRows(['EMPTY', '']))).toMatchObject({ EMPTY: '' });
  });

  it('keeps a name such as __proto__ a variable of its own, and refuses it as the API does', () => {
    const form = withRows(['__proto__', 'x']);
    const request = envRequest(form);
    expect(Object.keys(request)).toContain('__proto__');
    expect(JSON.stringify(request)).toContain('"__proto__":"x"');
    expect(envRowProblems(form).get(2)).toBe(repoEnvNameProblem('__proto__'));
    expect(repoEnvNameProblem('__proto__')).toContain('原型');
  });

  it('shows what the Master refused on the rows it names, the rest under the form', () => {
    const sent = withRows(['NEW', 'v'], ['OTHER', 'w']);
    const rejection = {
      sent,
      variables: [
        { name: 'API_KEY', problem: 'gone from the repo' },
        { name: 'NEW', problem: 'refused' },
        { name: 'NOWHERE', problem: 'no row sent it' },
      ],
    };
    const shown = envRejectionShown(sent, rejection);
    // Rows 0 and 1 are the repo's, 2 is NEW.
    expect([...shown.byRow]).toEqual([
      [0, 'gone from the repo'],
      [2, 'refused'],
    ]);
    expect(shown.rest).toEqual(['no row sent it']);
    // A row changed since, or removed, has its problem no more: it may be fixed.
    const edited = envRemoveRow(envSetRow(sent, 2, { value: 'fixed' }), 0);
    const after = envRejectionShown(edited, rejection);
    expect(after.byRow.size).toBe(0);
    expect(after.rest).toEqual(['no row sent it']);
  });

  it('says which row is wrong, by the rules the API has', () => {
    const form = withRows(
      ['GOOD', 'v'],
      ['', 'value without a name'],
      ['1BAD', 'v'],
      ['GH_TOKEN', 'v'],
      ['ARES1_X', 'v'],
      ['API_KEY', 'twice'],
      ['GOOD', 'again'],
      ['NUL', 'a\0b'],
    );
    const problems = envRowProblems(form);
    const byName = (id: number) => problems.get(id);
    // Rows 0 and 1 are the repo's, 2 is GOOD.
    expect([...problems.keys()]).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(byName(2)).toBeUndefined();
    expect(byName(3)).toBe('要填变量名');
    expect(byName(4)).toBe(repoEnvNameProblem('1BAD'));
    expect(byName(4)).toContain('"1BAD"');
    expect(byName(5)).toBe(repoEnvNameProblem('GH_TOKEN'));
    expect(byName(5)).toContain('保留');
    expect(byName(6)).toContain('保留');
    expect(byName(7)).toBe('变量名 API_KEY 重复了：一个名字只能有一行');
    expect(byName(8)).toBe('变量名 GOOD 重复了：一个名字只能有一行');
    expect(byName(9)).toContain('空字符');
  });

  it('is described in English without Chinese left', () => {
    setLang('en');
    const problems = envRowProblems(
      withRows(['', 'v'], ['1BAD', 'v'], ['PATH', 'v'], ['API_KEY', 'v'], ['NUL', '\0']),
    );
    const texts = [envSetLabel(), ...problems.values()];
    expect(texts).toHaveLength(6);
    expect(texts[0]).toBe('Set');
    expect(texts[1]).toBe('The variable needs a name');
    expect(texts[4]).toBe('API_KEY is there twice: a name may have one row only');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('the variables an example env file suggests', () => {
  const vars = (...names: string[]) => names.map((name) => ({ name, set: true as const }));
  const suggested = { names: ['DATABASE_URL', 'API_KEY', 'REDIS_URL'], file: '.env.example' };

  it('tells the names the repo has not registered, in the file order', () => {
    expect(envNamesNotRegistered(suggested.names, [])).toEqual(suggested.names);
    expect(envNamesNotRegistered(suggested.names, vars('API_KEY', 'OTHER'))).toEqual([
      'DATABASE_URL',
      'REDIS_URL',
    ]);
    expect(
      envNamesNotRegistered(suggested.names, vars('DATABASE_URL', 'API_KEY', 'REDIS_URL')),
    ).toEqual([]);
  });

  it('reminds on the card of what is not registered, never once DATABASE_URL is', () => {
    const one = { names: ['DATABASE_URL'], file: '.env.example' };
    expect(cardEnvNamesMissing(one, { env: [], files: [] })).toEqual(['DATABASE_URL']);
    expect(cardEnvNamesMissing(one, { env: vars('DATABASE_URL'), files: [] })).toEqual([]);
    // Names are case-sensitive, like the environment.
    expect(cardEnvNamesMissing(one, { env: vars('database_url'), files: [] })).toEqual([
      'DATABASE_URL',
    ]);
    // A secret file .env may give them all; one elsewhere does not.
    expect(cardEnvNamesMissing(one, { env: [], files: [{ path: '.env' }] })).toEqual([]);
    expect(cardEnvNamesMissing(one, { env: [], files: [{ path: 'app/.env' }] })).toEqual([
      'DATABASE_URL',
    ]);
    // Nothing detected (yet, or it could not be read), or no file: nothing to remind of.
    expect(cardEnvNamesMissing(null, { env: [], files: [] })).toEqual([]);
    expect(cardEnvNamesMissing(undefined, { env: [], files: [] })).toEqual([]);
    expect(
      cardEnvNamesMissing({ names: [], file: '.env.example' }, { env: [], files: [] }),
    ).toEqual([]);
    expect(cardEnvReminder('.env.example', ['DATABASE_URL', 'API_KEY'], [])).toBe(
      '项目的 .env.example 列了还没登记的变量：DATABASE_URL、API_KEY。项目跑起来要用的话，点「添加环境变量」补上。',
    );
    expect(cardEnvReminder('.env.sample', ['A'], vars('B'))).toContain('点「编辑环境变量」补上');
  });

  it('marks each name as the form stands: set, added, or missing', () => {
    let form = envFormInit(vars('API_KEY'));
    expect(envSuggestions(form, suggested.names)).toEqual([
      { name: 'DATABASE_URL', state: 'missing' },
      { name: 'API_KEY', state: 'set' },
      { name: 'REDIS_URL', state: 'missing' },
    ]);
    form = envAddNamedRow(form, 'DATABASE_URL');
    expect(envSuggestions(form, suggested.names).map((s) => s.state)).toEqual([
      'added',
      'set',
      'missing',
    ]);
    // A variable whose row was removed is missing again: saving would delete it.
    const removed = envRemoveRow(form, 0);
    expect(envSuggestions(removed, ['API_KEY'])).toEqual([{ name: 'API_KEY', state: 'missing' }]);
    // A row typed by hand counts, its name trimmed.
    const typed = envSetRow(envAddRow(form), 2, { name: ' REDIS_URL ' });
    expect(envSuggestions(typed, ['REDIS_URL'])).toEqual([{ name: 'REDIS_URL', state: 'added' }]);
    expect(envSuggestionLabel('set')).toBe('已设置');
    expect(envSuggestionLabel('missing')).toBe('还没登记');
  });

  it('adds a row with the name and a blank value, in the blank row first, saving nothing', () => {
    // A repo without variables starts with one blank row, which takes the name.
    const empty = envFormInit([]);
    const first = envAddNamedRow(empty, 'DATABASE_URL');
    expect(first.rows).toEqual([{ id: 0, name: 'DATABASE_URL', value: '', saved: false }]);
    const second = envAddNamedRow(first, 'API_KEY');
    expect(second.rows).toEqual([
      { id: 0, name: 'DATABASE_URL', value: '', saved: false },
      { id: 1, name: 'API_KEY', value: '', saved: false },
    ]);
    // Rows of the repo's are left as they are.
    const withSaved = envAddNamedRow(envFormInit(vars('API_KEY')), 'DATABASE_URL');
    expect(withSaved.rows).toEqual([
      { id: 0, name: 'API_KEY', value: '', saved: true },
      { id: 1, name: 'DATABASE_URL', value: '', saved: false },
    ]);
    // Saved as it is, the value would be empty, which the form points out.
    expect(envRowProblems(second).size).toBe(0);
    expect(envRequest(second)).toEqual({ DATABASE_URL: '', API_KEY: '' });
    expect(envEmptyValueNames(second)).toEqual(['DATABASE_URL', 'API_KEY']);
    const filled = envSetRow(second, 0, { value: 'postgres://x' });
    expect(envEmptyValueNames(filled)).toEqual(['API_KEY']);
    // A variable the repo has keeps its value when left blank: nothing to point out.
    expect(envEmptyValueNames(envFormInit(vars('API_KEY')))).toEqual([]);
  });

  it('says where the names come from, and that a secret file .env may give them', () => {
    expect(envSuggestionsLead('.env.example', [])).toContain(
      '项目的 .env.example 列了下面这些变量',
    );
    expect(envSuggestionsLead('.env.example', [])).not.toContain('私密文件');
    expect(envSuggestionsLead('.env.example', [{ path: '.env' }])).toContain(
      '仓库登记了私密文件 .env',
    );
  });

  it('is described in English without Chinese left', () => {
    setLang('en');
    const texts = [
      cardEnvReminder('.env.example', ['DATABASE_URL'], []),
      cardEnvReminder('.env.example', ['A', 'B'], vars('C')),
      envSuggestionsLead('.env.sample', [{ path: '.env' }]),
      envSuggestionLabel('set'),
      envSuggestionLabel('added'),
      envSuggestionLabel('missing'),
      envEditLabel([]),
      envEditLabel(vars('A')),
    ];
    expect(texts[0]).toBe(
      "The project's .env.example lists a variable not registered yet: DATABASE_URL. If the project needs it to run, add it with Add environment variables.",
    );
    expect(texts[1]).toBe(
      "The project's .env.example lists variables not registered yet: A, B. If the project needs them to run, add them with Edit environment variables.",
    );
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});

describe('a trial that speaks of something not set', () => {
  const failed = (outputTail: string, extra: Partial<RepoTrialResult> = {}): RepoTrialResult => ({
    kind: 'verify',
    command: 'npm test',
    ok: false,
    exitCode: 1,
    timedOut: false,
    durationMs: 10,
    outputTail,
    missingProgram: null,
    ...extra,
  });
  const trial = (
    results: RepoTrialResult[],
    extra: Partial<Pick<RepoTrial, 'status' | 'serviceResult'>> = {},
  ) => ({ status: 'failed' as const, results, serviceResult: null, ...extra });

  it('is told by the output of what failed', () => {
    for (const output of [
      'Error: OPENAI_API_KEY is not set',
      'error: environment variable DATABASE_URL not defined',
      [
        '/app/config.js:3',
        "const hosts = process.env.ALLOWED_HOSTS.split(',');",
        '                                        ^',
        '',
        "TypeError: Cannot read properties of undefined (reading 'split')",
      ].join('\n'),
      "KeyError: 'SECRET_KEY'",
      '配置项 API_KEY 未设置',
      'Missing env var STRIPE_KEY',
      "Error: ENOENT: no such file or directory, open '/w/.env'",
    ]) {
      expect(trialMentionsUnset(trial([failed(output)])), output).toBe(true);
    }
    expect(trialMentionsUnset(trial([failed('AssertionError: expected 1 to be 2')]))).toBe(false);
  });

  it('takes undefined and KeyError for a missing variable only with the environment near', () => {
    // What any failing test in JavaScript or Python may say.
    for (const output of [
      "AssertionError: expected undefined to be 'foo'",
      "TypeError: Cannot read properties of undefined (reading 'split')",
      "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: undefined !== 'x'",
      "KeyError: 'name'",
      // A variable named, but far from it.
      ['KeyError: 1', '', '', '', '', 'Using DATABASE_URL from the test settings'].join('\n'),
    ]) {
      expect(outputMentionsUnset(output), output).toBe(false);
    }
    for (const output of [
      "KeyError: 'DATABASE_URL'",
      'process.env.API_KEY is undefined',
      ["  File 'app.py', line 3", "    key = os.environ['key']", "KeyError: 'key'"].join('\n'),
    ]) {
      expect(outputMentionsUnset(output), output).toBe(true);
    }
    // Clear words need no clue.
    expect(outputMentionsUnset('the token is not set')).toBe(true);
  });

  it('looks at failed commands and a service that did not become ready only', () => {
    const passed = failed('API_KEY not set, using a default', { ok: true, exitCode: 0 });
    expect(trialMentionsUnset(trial([passed, failed('1 test failed')]))).toBe(false);
    const service: RepoTrialService = {
      ok: false,
      reason: 'exited',
      exitCode: 1,
      url: null,
      port: 4000,
      durationMs: 200,
      outputTail: 'Error: SESSION_SECRET is not set',
      missingProgram: null,
    };
    expect(trialMentionsUnset(trial([], { serviceResult: service }))).toBe(true);
    expect(
      trialMentionsUnset(trial([], { serviceResult: { ...service, ok: true, reason: null } })),
    ).toBe(false);
    // Only once it failed.
    expect(trialMentionsUnset(trial([failed('x is not set')], { status: 'running' }))).toBe(false);
    expect(trialMentionsUnset(trial([failed('x is not set')], { status: 'passed' }))).toBe(false);
  });

  it('says where to fill them in, without guessing which', () => {
    expect(trialUnsetHint('card')).toContain('「环境变量」「私密文件」');
    expect(trialUnsetHint({ wizardStep: 3 })).toContain('回到第 3 步');
    setLang('en');
    const texts = [trialUnsetHint('card'), trialUnsetHint({ wizardStep: 3 })];
    expect(texts[1]).toContain('go back to step 3');
    expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
  });
});
