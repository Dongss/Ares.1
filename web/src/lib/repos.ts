import type {
  DetectedEnvVars,
  RepoDetection,
  RepoEnvInput,
  RepoEnvVar,
  RepoEnvVarProblem,
  RepoFile,
  RepoFilesInput,
  RepoInput,
  RepoPatchInput,
  RepoServeInput,
  RepoTrial,
  RepoTrialContainerProblem,
  RepoTrialResult,
  RepoTrialStatus,
} from '../../../src/api/types.js';
import {
  MAX_REPO_FILE_BYTES,
  REPO_SERVE_DEFAULTS,
  REPO_SERVE_TIMEOUT_SECONDS,
  repoEnvNameProblem,
  repoEnvValueProblem,
  repoFilePathProblem,
  repoFilePathsClash,
  serveReadyPathValid,
  serveReadyTimeoutValid,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import type { Repo, RepoServe } from '../../../src/store/types.js';
import {
  formatBytes,
  formatDuration,
  formatSpan,
  formatTime,
  parseLines,
  shortSha,
  type Tone,
} from './format.js';

/**
 * Where the repo registered on the Repos page comes from: already on this machine, cloned by
 * the Master, or a new empty project the Master makes.
 */
export const REPO_ORIGINS = ['local', 'clone', 'init'] as const;
export type RepoOrigin = (typeof REPO_ORIGINS)[number];

export function repoOriginLabel(origin: RepoOrigin): string {
  switch (origin) {
    case 'local':
      return t({ zh: '已有本地仓库', en: 'Existing local repo' });
    case 'clone':
      return t({ zh: '从远端克隆', en: 'Clone from a remote' });
    case 'init':
      return t({ zh: '新建空项目', en: 'New empty project' });
  }
}

export function repoOriginHint(origin: RepoOrigin): string {
  switch (origin) {
    case 'local':
      return t({
        zh: '登记本机已有的 git 仓库，目标分支要已经存在。',
        en: 'Registers a git repo already on this machine; the target branch must exist.',
      });
    case 'clone':
      return t({
        zh: 'Master 用本机的 git 凭据把仓库克隆到下面的路径（不存在或为空的目录）再登记。地址可以是 https://、ssh://、user@host:path 或本机的绝对路径。',
        en: "The Master clones the repo with this machine's git credentials to the path below (missing or an empty directory), then registers it. The address may be https://, ssh://, user@host:path or an absolute path on this machine.",
      });
    case 'init':
      return t({
        zh: 'Master 在下面的路径（不存在或为空的目录）新建一个 git 仓库，在目标分支上做一次空的初始提交再登记。',
        en: 'The Master makes a new git repo at the path below (missing or an empty directory) with an empty first commit on the target branch, then registers it.',
      });
  }
}

export function repoPathLabel(origin: RepoOrigin): string {
  return origin === 'local'
    ? t({ zh: '本机路径（绝对路径）', en: 'Local path (absolute)' })
    : t({
        zh: '放到本机哪里（绝对路径，不存在或为空的目录）',
        en: 'Where on this machine (absolute path, missing or an empty directory)',
      });
}

export function targetBranchPlaceholder(origin: RepoOrigin): string {
  switch (origin) {
    case 'local':
      return t({ zh: '默认：当前检出的分支', en: 'Default: the branch checked out now' });
    case 'clone':
      return t({ zh: '默认：远端的默认分支', en: "Default: the remote's default branch" });
    case 'init':
      return t({ zh: '默认：main', en: 'Default: main' });
  }
}

/** The register button's text; `busy`: the request is under way (a clone may take a while). */
export function registerLabel(origin: RepoOrigin, busy: boolean): string {
  if (!busy) return t({ zh: '登记', en: 'Register' });
  switch (origin) {
    case 'local':
      return t({ zh: '登记中…', en: 'Registering…' });
    case 'clone':
      return t({ zh: '正在克隆…', en: 'Cloning…' });
    case 'init':
      return t({ zh: '正在新建…', en: 'Creating…' });
  }
}

/** What the human filled in on the register form, as typed. */
export interface AddRepoForm {
  origin: RepoOrigin;
  name: string;
  path: string;
  /** The address to clone; only read for `clone`. */
  url: string;
  targetBranch: string;
  /** Commands, one per line. */
  verify: string;
  setup: string;
}

/** The body of POST /api/repos for the form: trimmed, blank optional fields left out. */
export function newRepoInput(form: AddRepoForm): RepoInput {
  const input: RepoInput = {
    name: form.name.trim(),
    path: form.path.trim(),
    targetBranch: form.targetBranch.trim() || undefined,
    verifyCommands: parseLines(form.verify),
    setupCommands: parseLines(form.setup),
  };
  if (form.origin === 'clone') input.source = { kind: 'clone', url: form.url.trim() };
  if (form.origin === 'init') input.source = { kind: 'init' };
  return input;
}

export function verifyLabel(): string {
  return t({ zh: '检查命令', en: 'Verify commands' });
}

export function setupLabel(): string {
  return t({ zh: '准备命令', en: 'Setup commands' });
}

/** What the verify commands are for, by their box. */
export function verifyHint(): string {
  return t({
    zh: '每个 Task 完成后执行，全部通过才算验收通过（模板阶段没有设置时使用）',
    en: 'Run after each Task; it passes only when all of them pass (used when the template stage sets none)',
  });
}

/** What the setup commands are for, by their box. */
export function setupHint(): string {
  return t({
    zh: '每个 Run 创建工作目录后执行一次，例如 npm ci',
    en: 'Run once after each Run creates its working directory, e.g. npm ci',
  });
}

/**
 * The repo has no verify commands: a Run's changes then go to review and merge unchecked (a
 * template stage's own `verify.commands` aside, which this does not look at).
 */
export function lacksVerify(repo: Pick<Repo, 'verifyCommands'>): boolean {
  return repo.verifyCommands.every((command) => command.trim() === '');
}

/** The badge on the card of a repo without verify commands. */
export function noVerifyBadge(): string {
  return t({ zh: '没有检查命令', en: 'No verify commands' });
}

/** Why that badge matters, next to the empty verify commands. */
export function noVerifyWarning(): string {
  return t({
    zh: '没有检查命令：Run 的改动不经检查就会进入评审和合并。点「修改」可以按项目文件探测该填什么。',
    en: "No verify commands: a Run's changes go to review and merge without any check. Choose Edit to detect them from the project files.",
  });
}

/**
 * A commands box of the edit form once detected: the suggested commands, one per line; what was
 * typed when there is no suggestion for it. Nothing is saved.
 */
export function detectedBox(suggested: readonly string[], typed: string): string {
  return suggested.length > 0 ? suggested.join('\n') : typed;
}

/**
 * What the edit form says after detecting: what was read, and what became of the boxes. The
 * suggested start command is not put in the service boxes: they may hold a service saved on
 * purpose, so the human adopts it there (`adoptServeSuggestion`).
 */
export function detectionNote(detection: RepoDetection): string {
  const read = t({
    zh: `读自目标分支 ${detection.branch}（提交 ${shortSha(detection.commit)}）已提交的文件。`,
    en: `Read from the files committed on the target branch ${detection.branch} (commit ${shortSha(detection.commit)}).`,
  });
  const commands = detection.verify.length > 0 || detection.setup.length > 0;
  if (!commands && !detection.serve) {
    return `${read}${t({
      zh: '没有可填的建议，输入框没有改动。',
      en: ' Nothing to suggest; the boxes are left as they were.',
    })}`;
  }
  const boxes = commands
    ? t({
        zh: '建议已填进下面的输入框（没有建议的那一栏不动），检查无误后点「保存」才生效。',
        en: ' The suggestions are in the boxes below (a box without one is left as it was); they take effect once you check them and choose Save.',
      })
    : t({
        zh: '准备命令和检查命令没有可填的建议，输入框没有改动。',
        en: ' No setup or verify commands to suggest; their boxes are left as they were.',
      });
  if (!detection.serve) return `${read}${boxes}`;
  const adopt = adoptSuggestionLabel();
  return `${read}${boxes}${t({
    zh: `建议的启动命令不会自动填进「服务」一栏，要用就点那里的「${adopt}」，同样保存后才生效。`,
    en: ` The suggested start command is not put in the Service boxes by itself: choose ${adopt} there to use it, and Save as well.`,
  })}`;
}

/** The suggested service of a detection: the start command, its ready path and why. */
export type ServeSuggestion = NonNullable<RepoDetection['serve']>;

/** The button by a suggested start command that puts it in the service boxes. */
export function adoptSuggestionLabel(): string {
  return t({ zh: '采用建议', en: 'Use the suggestion' });
}

/**
 * The service boxes with the suggested start command and ready path in them; the ready timeout
 * stays as typed, the suggestion having none (the default is left to it).
 */
export function adoptServeSuggestion(
  form: ServeForm,
  suggestion: Pick<ServeSuggestion, 'command' | 'readyPath'>,
): ServeForm {
  return { ...form, command: suggestion.command, readyPath: suggestion.readyPath };
}

/**
 * Whether the service boxes hold the suggestion already, so that adopting it would change
 * nothing: the same start command and ready path once trimmed, a blank ready path being the
 * default one.
 */
export function serveSuggestionAdopted(
  form: ServeForm,
  suggestion: Pick<ServeSuggestion, 'command' | 'readyPath'>,
): boolean {
  return (
    form.command.trim() === suggestion.command &&
    (form.readyPath.trim() || REPO_SERVE_DEFAULTS.readyPath) === suggestion.readyPath
  );
}

/** What the service boxes say when detecting suggested no start command. */
export function noServeSuggestionNote(): string {
  return t({
    zh: '按项目文件探测没有建议启动命令，原因见上面探测结果的最后一条。',
    en: 'Detecting from the project files suggested no start command; the last line of what it found above says why.',
  });
}

/** The detect button's text; `busy`: the request is under way. */
export function detectLabel(busy: boolean): string {
  return busy
    ? t({ zh: '探测中…', en: 'Detecting…' })
    : t({ zh: '按项目文件探测', en: 'Detect from project files' });
}

/**
 * The service boxes of the edit form, as typed. A blank ready path or timeout takes the
 * default (`REPO_SERVE_DEFAULTS`), which the boxes show as their placeholders.
 */
export interface ServeForm {
  command: string;
  readyPath: string;
  /** Whole seconds. */
  readyTimeoutSeconds: string;
}

/** The service boxes for the repo's saved service; all blank when it has none. */
export function serveFormInit(serve: RepoServe | null): ServeForm {
  if (!serve) return emptyServeForm();
  return {
    command: serve.command,
    readyPath: serve.readyPath,
    readyTimeoutSeconds: String(serve.readyTimeoutSeconds),
  };
}

/** The service boxes cleared: saved like this, the repo has no service. */
export function emptyServeForm(): ServeForm {
  return { command: '', readyPath: '', readyTimeoutSeconds: '' };
}

/** Whether every service box is blank, so that clearing them would change nothing. */
export function serveFormBlank(form: ServeForm): boolean {
  return [form.command, form.readyPath, form.readyTimeoutSeconds].every((v) => v.trim() === '');
}

/** A typed ready timeout: the default when blank, NaN when it is not a whole number. */
function typedTimeout(typed: string): number {
  const s = typed.trim();
  if (s === '') return REPO_SERVE_DEFAULTS.readyTimeoutSeconds;
  return /^\d+$/.test(s) ? Number(s) : Number.NaN;
}

/**
 * What keeps the service boxes from being saved, one line each, by the rules the API checks.
 * None without a start command: saving then removes the service, and the other two boxes are
 * not sent.
 */
export function serveFormProblems(form: ServeForm): string[] {
  if (form.command.trim() === '') return [];
  const problems: string[] = [];
  const path = form.readyPath.trim();
  if (path !== '' && !serveReadyPathValid(path)) {
    problems.push(t({ zh: '就绪路径必须以 / 开头', en: 'The ready path must start with /' }));
  }
  if (!serveReadyTimeoutValid(typedTimeout(form.readyTimeoutSeconds))) {
    const { min, max } = REPO_SERVE_TIMEOUT_SECONDS;
    problems.push(
      t({
        zh: `就绪超时必须是 ${min} 到 ${max} 之间的整数（秒）`,
        en: `The ready timeout must be a whole number of seconds from ${min} to ${max}`,
      }),
    );
  }
  return problems;
}

/**
 * `serve` of PATCH /api/repos/:id for the service boxes: null, which removes the service, without
 * a start command; blank boxes take the defaults. For boxes without problems (`serveFormProblems`).
 */
export function serveInput(form: ServeForm): RepoServeInput | null {
  const command = form.command.trim();
  if (command === '') return null;
  return {
    command,
    readyPath: form.readyPath.trim() || REPO_SERVE_DEFAULTS.readyPath,
    readyTimeoutSeconds: typedTimeout(form.readyTimeoutSeconds),
  };
}

/** What the edit form of a repo holds, as typed. */
export interface EditRepoForm {
  targetBranch: string;
  /** Commands, one per line. */
  verify: string;
  setup: string;
  serve: ServeForm;
}

/** The body of PATCH /api/repos/:id for the edit form: every setting it shows, trimmed. */
export function repoPatch(form: EditRepoForm): RepoPatchInput {
  return {
    targetBranch: form.targetBranch.trim(),
    verifyCommands: parseLines(form.verify),
    setupCommands: parseLines(form.setup),
    serve: serveInput(form.serve),
  };
}

export function serveLabel(): string {
  return t({ zh: '服务启动命令', en: 'Service start command' });
}

/** What the start command is for, by its box. */
export function serveHint(): string {
  return t({
    zh: '写了 serve: true 的命令阶段先在 Run 的工作目录里运行它起服务，等服务就绪再跑命令，命令跑完停掉。服务要监听环境变量 PORT 给的端口；留空就是不起服务',
    en: "A command stage with serve: true first runs it in the Run's working directory to start the service, runs its commands once the service is ready, and stops it after them. The service must listen on the port in the PORT environment variable; leave it empty for no service",
  });
}

/** What the ready path is for, by its box. */
export function serveReadyPathHint(): string {
  return t({
    zh: '对这个路径的请求收到状态码小于 500 的响应就算就绪',
    en: 'The service is ready once a request to this path gets an answer with a status below 500',
  });
}

/** What the ready timeout is for, by its box. */
export function serveTimeoutHint(): string {
  const { min, max } = REPO_SERVE_TIMEOUT_SECONDS;
  return t({
    zh: `这么久还没就绪，阶段就按命令失败处理（${min}–${max}）`,
    en: `Not ready by then, the stage fails as a failed command would (${min}–${max})`,
  });
}

/** How a repo's card describes its saved service, after the start command. */
export function serveSummary(serve: Pick<RepoServe, 'readyPath' | 'readyTimeoutSeconds'>): string {
  const n = serve.readyTimeoutSeconds;
  return t({
    zh: `就绪路径 ${serve.readyPath}，最多等 ${n} 秒`,
    en: `ready at ${serve.readyPath}, within ${n} ${n === 1 ? 'second' : 'seconds'}`,
  });
}

/** What a repo's card says when it has no service. */
export function noServeNote(): string {
  return t({
    zh: '无（写了 serve: true 的命令阶段不起服务，命令照常运行）',
    en: 'None (a command stage with serve: true starts no service and runs its commands as usual)',
  });
}

/** Where a command of a trial is, as its row on the dashboard shows it. */
export type TrialRowState = 'passed' | 'failed' | 'running' | 'waiting' | 'skipped';

/** One command of a trial, run or not: its result once it has one. */
export interface TrialRow {
  kind: RepoTrialResult['kind'];
  command: string;
  state: TrialRowState;
  result: RepoTrialResult | null;
}

/**
 * Every command a trial tries, setup commands first, each with its result when it has one.
 * While the trial runs, the first without a result is the one running and the rest wait; once
 * it is over, those without a result were not run (an earlier command failed, or a missing
 * program kept all of them from running). A result goes to the first command of its kind with
 * its text that has none yet. The service, which `trialServiceView` shows, comes between the
 * setup and the verify commands: while it is still to start or starting, no verify command runs.
 */
export function trialRows(
  trial: Pick<
    RepoTrial,
    'status' | 'setupCommands' | 'verifyCommands' | 'results' | 'serve' | 'serviceResult'
  >,
): TrialRow[] {
  const rows: TrialRow[] = [
    ...trial.setupCommands.map((command) => ({ kind: 'setup' as const, command })),
    ...trial.verifyCommands.map((command) => ({ kind: 'verify' as const, command })),
  ].map((c) => ({ ...c, state: 'waiting' as TrialRowState, result: null }));
  for (const result of trial.results) {
    const row = rows.find(
      (r) => r.result === null && r.kind === result.kind && r.command === result.command,
    );
    if (row) {
      row.result = result;
      row.state = result.ok ? 'passed' : 'failed';
    }
  }
  const servicePending = trial.serve !== null && trial.serviceResult === null;
  let next = trial.status === 'running';
  for (const row of rows) {
    if (row.kind === 'verify' && servicePending) next = false;
    if (row.result) continue;
    if (trial.status !== 'running') row.state = 'skipped';
    else if (next) {
      row.state = 'running';
      next = false;
    }
  }
  return rows;
}

/**
 * Where a trial's service is: `none`, no start command to try; `waiting` for the setup commands;
 * `starting`, waiting for it to answer; `ready`, it answered (and was stopped); not ready by its
 * timeout (`timeout`), ended before it was (`exited`), or stopped with the Master (`aborted`);
 * `missing`, it could not run for the environment: its start command's program is not found in
 * the environment (`missingProgram`), or, for a repo that registered an image, what `container`
 * says kept it from running in a container of it;
 * `skipped`, never started (a setup command failed, or the trial ended before it got there).
 */
export type TrialServiceState =
  | 'none'
  | 'waiting'
  | 'starting'
  | 'ready'
  | 'timeout'
  | 'exited'
  | 'aborted'
  | 'missing'
  | 'skipped';

/** A trial's service as its row between the setup and the verify commands shows it. */
export interface TrialServiceView {
  state: TrialServiceState;
  /** How its row looks: as a command's row in the same state would. */
  row: TrialRowState;
  /** The start command tried; null without one. */
  command: string | null;
  /** What its row says after the start command. */
  note: string;
  /** The end of its output, once it answered or was given up on; null before. */
  outputTail: string | null;
  /**
   * The program its start command could not find (`missing`), or in a container the docker
   * executable, the image or the program the image lacks; null otherwise.
   */
  missingProgram: string | null;
  /**
   * With `missingProgram`, what kept it from running in a container of the repo's image
   * (`RepoTrialService.container`); left out for a program missing from this machine.
   */
  container?: RepoTrialContainerProblem;
}

/** The name of a trial's service row, before its start command. */
export function trialServiceLabel(): string {
  return t({ zh: '服务', en: 'Service' });
}

/** How a trial's service went, or where it is while the trial runs. */
export function trialServiceView(
  trial: Pick<RepoTrial, 'status' | 'setupCommands' | 'results' | 'serve' | 'serviceResult'>,
): TrialServiceView {
  const { serve } = trial;
  if (!serve) {
    return {
      state: 'none',
      row: 'skipped',
      command: null,
      note: t({ zh: '没有启动命令，不试服务', en: 'no start command, so no service to try' }),
      outputTail: null,
      missingProgram: null,
    };
  }
  const seconds = serve.readyTimeoutSeconds;
  const view = (state: TrialServiceState, row: TrialRowState, note: string): TrialServiceView => ({
    state,
    row,
    command: serve.command,
    note,
    outputTail: trial.serviceResult?.outputTail ?? null,
    missingProgram: null,
  });
  const r = trial.serviceResult;
  if (r?.missingProgram) {
    return {
      ...view('missing', 'failed', missingProgramShort(r.missingProgram, r.container)),
      missingProgram: r.missingProgram,
      ...(r.container ? { container: r.container } : {}),
    };
  }
  if (r?.ok) {
    const took = formatDuration(r.durationMs);
    return view(
      'ready',
      'passed',
      t({
        zh: `已就绪：${r.url ?? ''}，用时 ${took}，随后已停掉`,
        en: `ready at ${r.url ?? ''} after ${took}, then stopped`,
      }),
    );
  }
  if (r) {
    switch (r.reason) {
      case 'timeout':
        return view(
          'timeout',
          'failed',
          t({
            zh: `超时：${seconds} 秒内没有就绪`,
            en: `timed out: not ready within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
          }),
        );
      case 'aborted':
        return view(
          'aborted',
          'failed',
          t({ zh: '被中止（Master 停止了）', en: 'stopped (the Master stopped)' }),
        );
      default:
        return view(
          'exited',
          'failed',
          r.exitCode === null
            ? t({ zh: '进程提前退出', en: 'exited before it was ready' })
            : t({
                zh: `进程提前退出（退出码 ${r.exitCode}）`,
                en: `exited before it was ready (exit code ${r.exitCode})`,
              }),
        );
    }
  }
  // Not started yet: the trial runs it once every setup command passed, never after a failure.
  if (trial.results.some((result) => !result.ok)) {
    return view(
      'skipped',
      'skipped',
      trial.results.some((result) => result.kind === 'setup' && !result.ok)
        ? t({ zh: '没有运行（准备命令没通过）', en: 'not run (a setup command failed)' })
        : t({ zh: '没有运行', en: 'not run' }),
    );
  }
  if (trial.status !== 'running') {
    return view('skipped', 'skipped', t({ zh: '没有运行', en: 'not run' }));
  }
  const setupPassed = trial.results.filter((result) => result.kind === 'setup').length;
  if (setupPassed < trial.setupCommands.length) {
    return view(
      'waiting',
      'waiting',
      t({ zh: '等准备命令通过后起服务', en: 'starts once the setup commands pass' }),
    );
  }
  return view(
    'starting',
    'running',
    t({
      zh: `起服务中…（最多等 ${seconds} 秒就绪）`,
      en: `starting… (ready within ${seconds} ${seconds === 1 ? 'second' : 'seconds'} at most)`,
    }),
  );
}

/** The badge of a trial's status. */
export function trialStatusBadge(status: RepoTrialStatus): { label: string; tone: Tone } {
  switch (status) {
    case 'running':
      return { label: t({ zh: '试运行中', en: 'Trying' }), tone: 'active' };
    case 'passed':
      return { label: t({ zh: '全部通过', en: 'All passed' }), tone: 'success' };
    case 'failed':
      return { label: t({ zh: '没通过', en: 'Failed' }), tone: 'danger' };
  }
}

/** What a command's row says after its command: how it went, or that it has not run. */
export function trialRowNote(row: TrialRow): string {
  const r = row.result;
  switch (row.state) {
    case 'running':
      return t({ zh: '运行中…', en: 'running…' });
    case 'waiting':
      return t({ zh: '等待', en: 'waiting' });
    case 'skipped':
      return t({ zh: '没有运行', en: 'not run' });
    case 'passed':
      return t({
        zh: `通过（${formatDuration(r?.durationMs ?? 0)}）`,
        en: `passed (${formatDuration(r?.durationMs ?? 0)})`,
      });
    case 'failed':
      if (r?.missingProgram) return missingProgramShort(r.missingProgram, r.container);
      if (r?.timedOut) return t({ zh: '超时', en: 'timed out' });
      if (r?.exitCode === null || r?.exitCode === undefined) {
        return t({ zh: '被中止', en: 'stopped' });
      }
      return t({ zh: `退出码 ${r.exitCode}`, en: `exit code ${r.exitCode}` });
  }
}

/**
 * What a command's row, or the service's, says when it could not run for the environment
 * (`missingProgram`): its program not found on this machine, or what kept it from running in a
 * container of the repo's image (`container`).
 */
function missingProgramShort(program: string, container?: RepoTrialContainerProblem): string {
  switch (container?.kind) {
    case 'docker':
      return t({
        zh: `本机找不到 ${dockerName(program)}`,
        en: `${dockerName(program)} not found on this machine`,
      });
    case 'image':
      return t({
        zh: `docker 运行不了镜像 ${container.image}`,
        en: `docker could not run the image ${container.image}`,
      });
    case 'program':
      return t({ zh: `镜像里找不到 ${program}`, en: `${program} not found in the image` });
    default:
      return t({ zh: `找不到 ${program}`, en: `${program} not found` });
  }
}

/**
 * docker as a text names it, by the executable looked for (bins.docker in config.yaml): `docker`
 * when it is just that, else with the path, 「docker（/opt/bin/docker）」.
 */
export function dockerName(bin: string): string {
  if (bin === 'docker') return 'docker';
  return t({ zh: `docker（${bin}）`, en: `docker (${bin})` });
}

/**
 * Why a command, or the service's start command, could not find its program (`missingProgram`):
 * the Master's environment, not the repo, and what to do about it. For one meant for a container
 * of the repo's image (`container`), what kept it from running there: no docker on this machine,
 * an image docker cannot run, or a program the image lacks.
 */
export function missingProgramNote(program: string, container?: RepoTrialContainerProblem): string {
  switch (container?.kind) {
    case 'docker':
      return t({
        zh: `本机找不到 ${dockerName(program)}：这个仓库登记了镜像 ${container.image}，准备命令、检查命令和服务都要在它的容器里执行。这是 Master 运行环境的问题，不是仓库的问题：装好 docker，或者在 config.yaml 的 bins.docker 写明它的路径，再试一次。Run 遇到这种情况会停下来等环境修好，不返工、不消耗重做次数。`,
        en: `${dockerName(program)} is not found on this machine: this repo registered the image ${container.image}, and its setup and verify commands and its service run in containers of it. That is a problem of the Master's environment, not of the repo: install docker or set its path as bins.docker in config.yaml, then try again. A Run that meets it waits for the environment to be fixed, without rework or using up a redo.`,
      });
    case 'image':
      return t({
        zh: `docker 没能用镜像 ${container.image} 运行容器（退出码 125），命令没有运行。这是运行环境的问题，不是仓库的问题：检查镜像名对不对、网络和镜像仓库的登录，以及 docker 服务有没有在运行，处理好之后再试一次。Run 遇到这种情况会停下来等人处理，不返工、不消耗重做次数。`,
        en: `docker could not run a container of the image ${container.image} (exit code 125), so the command did not run. That is a problem of the environment, not of the repo: check the image's name, the network and the login to its registry, and whether the docker service is running, then try again. A Run that meets it waits for it to be fixed, without rework or using up a redo.`,
      });
    case 'program':
      return t({
        zh: `镜像 ${container.image} 里找不到 \`${program}\`：命令在容器里的退出码是 127（找不到命令）。这是运行环境的问题，不是仓库的问题：换一个带有 ${program} 的镜像，或者在镜像里装上它，再试一次。Run 遇到这种情况会停下来等人处理，不返工、不消耗重做次数。`,
        en: `\`${program}\` is not found in the image ${container.image}: the command exited with 127 (command not found) in its container. That is a problem of the environment, not of the repo: use an image that has ${program}, or install it in the image, then try again. A Run that meets it waits for it to be fixed, without rework or using up a redo.`,
      });
    default:
      return t({
        zh: `运行环境里找不到 \`${program}\`。这是 Master 运行环境的问题，不是仓库的问题：装好 ${program}，或者让 Master 的 PATH 里能找到它（比如换 Node 版本后重启 Master），再试一次。Run 遇到这种情况会停下来等环境修好，不返工、不消耗重做次数。`,
        en: `\`${program}\` is not found in the environment. That is a problem of the Master's environment, not of the repo: install ${program} or make the Master's PATH find it (restart the Master after switching Node versions, say), then try again. A Run that meets it waits for the environment to be fixed, without rework or using up a redo.`,
      });
  }
}

/**
 * Where a trial's commands and service run, said at the top of its result: in containers of the
 * image the repo registered as it started (`RepoTrial.image`), or in this machine's shell.
 */
export function trialWhere(trial: Pick<RepoTrial, 'image'>): string {
  return trial.image === null
    ? t({ zh: '在本机的 shell 里运行', en: "Runs in this machine's shell" })
    : t({
        zh: `在镜像 ${trial.image} 的容器里运行`,
        en: `Runs in containers of the image ${trial.image}`,
      });
}

/**
 * The note set apart at the top of a trial's result when what kept a command, or the service,
 * from running was the environment of the repo's image rather than the command: no docker on
 * this machine (`docker`), or an image docker could not run (`image`: it could not be pulled,
 * say). The first such problem in the order the trial goes, setup commands, service, verify
 * commands, as each row's own note (`missingProgramShort` / `missingProgramNote`) classifies it;
 * null when the trial met neither. A program missing from the image is left to its row.
 */
export function trialEnvironmentProblem(
  trial: Pick<RepoTrial, 'results' | 'serviceResult'>,
): string | null {
  const ran = [
    ...trial.results.filter((r) => r.kind === 'setup'),
    ...(trial.serviceResult ? [trial.serviceResult] : []),
    ...trial.results.filter((r) => r.kind === 'verify'),
  ];
  for (const r of ran) {
    const container = r.missingProgram ? r.container : undefined;
    switch (container?.kind) {
      case 'docker':
        return t({
          zh: `运行环境的问题，不是命令写错了：本机找不到 ${dockerName(r.missingProgram ?? '')}，没法在镜像 ${container.image} 的容器里执行，所以什么都没有运行。装好 docker，或者在 config.yaml 的 bins.docker 写明它的路径，再试一次，不用改命令。`,
          en: `A problem of the environment, not a wrong command: ${dockerName(r.missingProgram ?? '')} is not found on this machine, so nothing could run in containers of the image ${container.image}. Install docker or set its path as bins.docker in config.yaml, then try again without changing the commands.`,
        });
      case 'image':
        return t({
          zh: `运行环境的问题，不是命令写错了：docker 运行不了镜像 ${container.image}（退出码 125），比如拉不到这个镜像。检查镜像名对不对、网络和镜像仓库的登录，以及 docker 服务有没有在运行，处理好之后再试一次，不用改命令。`,
          en: `A problem of the environment, not a wrong command: docker could not run the image ${container.image} (exit code 125); it could not be pulled, say. Check the image's name, the network and the login to its registry, and whether the docker service is running, then try again without changing the commands.`,
        });
    }
  }
  return null;
}

/**
 * The line under a trial's badge: the commit tried, and when it started or how long it took
 * (`now` for a trial under way).
 */
export function trialSummary(
  trial: Pick<RepoTrial, 'branch' | 'sha' | 'startedAt' | 'endedAt' | 'status'>,
  now = Date.now(),
): string {
  const where = trial.sha
    ? t({
        zh: `目标分支 ${trial.branch}（提交 ${shortSha(trial.sha)}）`,
        en: `target branch ${trial.branch} (commit ${shortSha(trial.sha)})`,
      })
    : t({ zh: `目标分支 ${trial.branch}`, en: `target branch ${trial.branch}` });
  const span = formatSpan(trial.startedAt, trial.endedAt, now);
  const when =
    trial.status === 'running'
      ? t({
          zh: `${formatTime(trial.startedAt)} 开始，已用 ${span}`,
          en: `started at ${formatTime(trial.startedAt)}, ${span} so far`,
        })
      : t({
          zh: `${formatTime(trial.startedAt)} 开始，用时 ${span}`,
          en: `started at ${formatTime(trial.startedAt)}, took ${span}`,
        });
  return `${where} · ${when}`;
}

/**
 * The trial button's text; `form`: it tries the commands and service of the edit form, not the
 * saved ones.
 */
export function trialLabel(running: boolean, form: boolean): string {
  if (running) return t({ zh: '试运行中…', en: 'Trying…' });
  return form
    ? t({ zh: '试运行表单里的命令和服务', en: 'Try the commands and service in the form' })
    : t({ zh: '试运行', en: 'Try the commands' });
}

/**
 * What the trial button does, by it: on the commit the saved target branch `branch` is at, the
 * setup commands, the service started and stopped once it answers, then the verify commands.
 * `form`: those of the edit form, unsaved; else the saved ones.
 */
export function trialHint(branch: string, form: boolean): string {
  return form
    ? t({
        zh: `用表单里的命令和服务设置（不保存），在已保存的目标分支 ${branch} 当前的提交上依次跑准备命令、起服务（就绪后马上停掉）、跑检查命令，和 Run 用的环境一样，不建 Run；服务一栏没有启动命令时不试服务`,
        en: `Runs the setup commands, starts the service (stopping it once it is ready) and runs the verify commands of the form (without saving them) on the commit the saved target branch ${branch} is at, in the environment Runs use; no Run is created, and no service is tried without a start command in the Service boxes`,
      })
    : t({
        zh: `在目标分支 ${branch} 当前的提交上依次跑准备命令、起登记的服务（有的话，就绪后马上停掉）、跑检查命令，和 Run 用的环境一样，不建 Run、什么都不改`,
        en: `Runs the setup commands, starts the registered service if there is one (stopping it once it is ready) and runs the verify commands on the commit the target branch ${branch} is at, in the environment Runs use; no Run is created and nothing changes`,
      });
}

/**
 * What the output of a program says when a variable or a file it needs is missing: 「未设置」,
 * "not set", an environment variable named, a .env not found, and the like.
 */
const UNSET_WORDS: readonly RegExp[] = [
  /未设置|没有设置|未定义|未配置|缺少环境变量/,
  /\bnot (?:set|defined|configured)\b/i,
  /\benv(?:ironment)? var(?:iable)?s?\b/i,
  /(?:ENOENT|no such file or directory)[^\n]*\.env\b/i,
];

/**
 * Words a missing variable often brings too ("undefined", Python's KeyError), but so does any
 * failing test in JavaScript or Python ("expected undefined to be …", `KeyError: 'name'`).
 */
const WEAK_UNSET_WORDS: readonly RegExp[] = [/\bundefined\b/i, /\bKeyError\b/];

/**
 * What makes weak words (`WEAK_UNSET_WORDS`) clearer: the environment read by name (process.env,
 * os.environ, getenv, ENV[…]) or a name such as variables have (DATABASE_URL), but not one of
 * Node's error codes (ERR_ASSERTION).
 */
const ENV_CLUE =
  /\bprocess\.env\b|\bos\.environ\b|\bgetenv\b|\bENV\[|\b(?!ERR_)[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

/**
 * How many lines from weak words a clue (`ENV_CLUE`) may be: Node prints the line of code that
 * threw two lines over the error.
 */
const CLUE_LINES = 3;

/**
 * Whether `output` says something is not set: words that say so clearly (`UNSET_WORDS`)
 * anywhere, or weak ones (`WEAK_UNSET_WORDS`) with a line naming the environment or a variable
 * (`ENV_CLUE`) near them.
 */
export function outputMentionsUnset(output: string): boolean {
  if (UNSET_WORDS.some((words) => words.test(output))) return true;
  const lines = output.split('\n');
  const clues = lines.map((line) => ENV_CLUE.test(line));
  return lines.some(
    (line, i) =>
      WEAK_UNSET_WORDS.some((words) => words.test(line)) &&
      clues.slice(Math.max(0, i - CLUE_LINES), i + CLUE_LINES + 1).includes(true),
  );
}

/**
 * Whether the trial failed with output that says something is not set (`outputMentionsUnset`):
 * that of a command that failed, or of a service that did not become ready. Which variable or
 * file is missing, if any, is not guessed; the dashboard only says where to fill them in.
 */
export function trialMentionsUnset(
  trial: Pick<RepoTrial, 'status' | 'results' | 'serviceResult'>,
): boolean {
  if (trial.status !== 'failed') return false;
  const outputs = trial.results.filter((r) => !r.ok).map((r) => r.outputTail);
  if (trial.serviceResult && !trial.serviceResult.ok) outputs.push(trial.serviceResult.outputTail);
  return outputs.some(outputMentionsUnset);
}

/**
 * What a failed trial says under its result when its output has words of something not set
 * (`trialMentionsUnset`): where the repo's variables and secret files are filled in, on its card
 * (`card`) or in the wizard's step `wizardStep` (its number), without guessing which.
 */
export function trialUnsetHint(where: { wizardStep: number } | 'card'): string {
  const lead = t({
    zh: '没通过的输出里提到了没有设置或者未定义的东西。',
    en: 'The output of what failed mentions something not set or undefined.',
  });
  if (where === 'card') {
    return `${lead}${t({
      zh: '如果项目要的环境变量或者不提交的文件（比如 .env）还没登记，可以在这个仓库卡片的「环境变量」「私密文件」里补上，再试一次。',
      en: " If the project needs environment variables or files kept out of its commits (.env, say) that are not registered yet, add them under Environment variables and Secret files on the repo's card, then try again.",
    })}`;
  }
  const n = where.wizardStep;
  return `${lead}${t({
    zh: `如果项目要的环境变量或者不提交的文件（比如 .env）还没登记，可以回到第 ${n} 步补上，再试一次。`,
    en: ` If the project needs environment variables or files kept out of its commits (.env, say) that are not registered yet, go back to step ${n} to add them, then try again.`,
  })}`;
}

/** What a trial says when it has nothing to try. */
export function trialNothingNote(): string {
  return t({
    zh: '没有准备命令、检查命令，也没有启动命令，没什么可跑的。',
    en: 'There are no setup, verify or start commands: nothing to run.',
  });
}

/**
 * The form that sets one of a repo's secret files, as typed: where it goes (relative to the repo's
 * root) and its whole content. Replacing a registered file's content starts from an empty box:
 * the Master never gives a content back.
 */
export interface SecretFileForm {
  path: string;
  content: string;
}

/** The path the form saves at: as typed, without the blanks around it. */
export function secretFilePath(form: Pick<SecretFileForm, 'path'>): string {
  return form.path.trim();
}

/** Bytes of `text` in UTF-8, what the size limit counts. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The size limit as people read it: "1.0 MB". */
function secretFileLimit(): string {
  return formatBytes(MAX_REPO_FILE_BYTES);
}

/**
 * What is wrong with the path the form saves at, said by the path's box, or null: none typed, a
 * path the API refuses (`repoFilePathProblem`: not relative, `..`, in `.git`, …), or one that
 * cannot be in a worktree with the repo's other secret files (`files`; `repoFilePathsClash`).
 * The path of a registered file is fine, saving replaces its content. Whether the target branch
 * has committed a file there is the Master's to say: its answer shows by the box too.
 */
export function secretFilePathProblem(
  form: Pick<SecretFileForm, 'path'>,
  files: readonly RepoFile[],
): string | null {
  const path = secretFilePath(form);
  if (path === '') return t({ zh: '要填文件的路径', en: "The file's path is needed" });
  const problem = repoFilePathProblem(path);
  if (problem) return problem;
  const others = files.map((f) => f.path).filter((p) => p !== path);
  return repoFilePathsClash([...others, path]);
}

/** What is wrong with the content the form saves, said by its box, or null: over the limit. */
export function secretFileContentProblem(form: Pick<SecretFileForm, 'content'>): string | null {
  if (utf8Bytes(form.content) <= MAX_REPO_FILE_BYTES) return null;
  return t({
    zh: `内容超过了 ${secretFileLimit()} 的上限`,
    en: `The content is larger than the limit of ${secretFileLimit()}`,
  });
}

/**
 * What keeps the form from being saved, one line each: its path's problem
 * (`secretFilePathProblem`, against the repo's other secret files `files`), then its content's.
 */
export function secretFileFormProblems(form: SecretFileForm, files: readonly RepoFile[]): string[] {
  return [secretFilePathProblem(form, files), secretFileContentProblem(form)].filter(
    (p): p is string => p !== null,
  );
}

/**
 * Why the file picked on this computer (`name`, `bytes` long) is not read into the content's box,
 * or null when it is: it is over the size limit, which reading it would not change.
 */
export function pickedFileProblem(name: string, bytes: number): string | null {
  if (bytes <= MAX_REPO_FILE_BYTES) return null;
  return t({
    zh: `${name} 有 ${formatBytes(bytes)}，超过了私密文件 ${secretFileLimit()} 的上限，没有读进来`,
    en: `${name} is ${formatBytes(bytes)}, over the limit of ${secretFileLimit()} for a secret file, so it was not read`,
  });
}

/**
 * The path box once a file is picked on this computer: the file's name when the box is blank, so
 * that picking `.env` puts it at the repo's root; what was typed otherwise.
 */
export function pickedFilePath(typed: string, name: string): string {
  return typed.trim() === '' ? name : typed;
}

/**
 * Whether the form adding a file names a path the repo has a secret file at already, whose
 * content saving replaces.
 */
export function secretFileRegistered(
  form: Pick<SecretFileForm, 'path'>,
  files: readonly RepoFile[],
): boolean {
  const path = secretFilePath(form);
  return files.some((f) => f.path === path);
}

/**
 * `files` of PUT /api/repos/:id/files that saves the form: its path → its content, the repo's
 * other files left as they are. For a form without problems (`secretFileFormProblems`).
 */
export function secretFileRequest(form: SecretFileForm): RepoFilesInput['files'] {
  // From entries: a path such as __proto__ stays a path.
  return Object.fromEntries([[secretFilePath(form), form.content]]);
}

/** `files` of PUT /api/repos/:id/files that deletes the secret file at `path`, and only it. */
export function secretFileDeletion(path: string): RepoFilesInput['files'] {
  return Object.fromEntries([[path, null]]);
}

/** What a variable the repo has shows instead of its value, which the Master never gives. */
export function envSetLabel(): string {
  return t({ zh: '已设置', en: 'Set' });
}

/**
 * One row of the form that edits a repo's environment variables, as typed. The Master never gives
 * a value back, so a variable the repo has (`saved`) starts with a blank value box.
 */
export interface EnvRow {
  /** Tells the rows apart while the form is open, whatever their names. */
  id: number;
  /** Fixed on a variable the repo has; typed on a row added. */
  name: string;
  /** A new value; on a variable the repo has, blank keeps the value it has. */
  value: string;
  /** The repo has the variable: its name is fixed and a blank value keeps its value. */
  saved: boolean;
}

/** The form that edits a repo's environment variables: its rows, the repo's variables first. */
export interface EnvForm {
  rows: EnvRow[];
  /** The names of the variables the repo had when the form opened. */
  savedNames: readonly string[];
  /** The id of the next row added. */
  nextId: number;
}

/**
 * The form for the repo's variables `env` (names only): a row each, its value blank; one blank
 * row to fill in when the repo has none.
 */
export function envFormInit(env: readonly RepoEnvVar[]): EnvForm {
  const rows = env.map((v, i) => ({ id: i, name: v.name, value: '', saved: true }));
  const form = { rows, savedNames: env.map((v) => v.name), nextId: rows.length };
  return rows.length === 0 ? envAddRow(form) : form;
}

/** The form with a blank row added at the end. */
export function envAddRow(form: EnvForm): EnvForm {
  const row: EnvRow = { id: form.nextId, name: '', value: '', saved: false };
  return { ...form, rows: [...form.rows, row], nextId: form.nextId + 1 };
}

/**
 * The form without the row `id`: saved like this, a variable the repo has is deleted, and a row
 * added is not saved.
 */
export function envRemoveRow(form: EnvForm, id: number): EnvForm {
  return { ...form, rows: form.rows.filter((row) => row.id !== id) };
}

/** The form with what was typed in the row `id`; a saved row's name stays as it is. */
export function envSetRow(
  form: EnvForm,
  id: number,
  typed: Partial<Pick<EnvRow, 'name' | 'value'>>,
): EnvForm {
  return {
    ...form,
    rows: form.rows.map((row) => {
      if (row.id !== id) return row;
      return {
        ...row,
        name: row.saved ? row.name : (typed.name ?? row.name),
        value: typed.value ?? row.value,
      };
    }),
  };
}

/** The name a row saves under: as typed, without the blanks around it. */
function envRowName(row: EnvRow): string {
  return row.saved ? row.name : row.name.trim();
}

/** A row added and left blank, neither name nor value typed: saving leaves it out. */
function envRowBlank(row: EnvRow): boolean {
  return !row.saved && envRowName(row) === '' && row.value === '';
}

/**
 * What keeps each row from being saved, by the row's id (rows without a problem are not in it):
 * a value without a name, a name the API refuses (`repoEnvNameProblem`: not a valid name, or a
 * reserved one), a name an earlier row has already, or a value the API refuses
 * (`repoEnvValueProblem`). The Master checks again when saving; what it answers shows on the rows
 * it names (`envRejectionShown`), the rest under the form.
 */
export function envRowProblems(form: EnvForm): Map<number, string> {
  const problems = new Map<number, string>();
  const seen = new Set<string>();
  for (const row of form.rows) {
    if (envRowBlank(row)) continue;
    const name = envRowName(row);
    const problem =
      name === ''
        ? t({ zh: '要填变量名', en: 'The variable needs a name' })
        : (repoEnvNameProblem(name) ??
          (seen.has(name)
            ? t({
                zh: `变量名 ${name} 重复了：一个名字只能有一行`,
                en: `${name} is there twice: a name may have one row only`,
              })
            : repoEnvValueProblem(name, row.value)));
    if (problem) problems.set(row.id, problem);
    seen.add(name);
  }
  return problems;
}

/**
 * The Master's answer refusing a save of the form (`RepoEnvRejected`), with the form as it was
 * sent (`sent`).
 */
export interface EnvRejection {
  sent: EnvForm;
  variables: readonly RepoEnvVarProblem[];
}

/**
 * Where the problems of a refused save (`rejection`) show in the form as it is now: each on the
 * row that sent the variable (`byRow`, by the row's id), as long as the row is still there with
 * what it sent, or else not at all, being out of date; under the form (`rest`) when no row sent
 * it.
 */
export function envRejectionShown(
  form: EnvForm,
  rejection: EnvRejection,
): { byRow: Map<number, string>; rest: string[] } {
  const byRow = new Map<number, string>();
  const rest: string[] = [];
  for (const { name, problem } of rejection.variables) {
    const sent = rejection.sent.rows.find((row) => !envRowBlank(row) && envRowName(row) === name);
    if (!sent) {
      rest.push(problem);
      continue;
    }
    const now = form.rows.find((row) => row.id === sent.id);
    if (now && now.name === sent.name && now.value === sent.value && !byRow.has(now.id)) {
      byRow.set(now.id, problem);
    }
  }
  return { byRow, rest };
}

/**
 * `env` of PUT /api/repos/:id/env for the form, the repo's variables as a whole: each row by its
 * name, with its value, or null on a variable the repo has whose value box is blank (the value it
 * has is kept); blank rows are left out, and so are the variables whose rows were removed, which
 * deletes them. For a form without problems (`envRowProblems`).
 */
export function envRequest(form: EnvForm): RepoEnvInput['env'] {
  // From entries: a name such as __proto__ stays a variable.
  return Object.fromEntries(
    form.rows
      .filter((row) => !envRowBlank(row))
      .map((row) => [envRowName(row), row.saved && row.value === '' ? null : row.value]),
  );
}

/**
 * The variables of the repo whose rows were removed, which saving deletes (unless a row added has
 * the name again, which sets it anew).
 */
export function envRemovedNames(form: EnvForm): string[] {
  const kept = new Set(form.rows.filter((row) => row.saved).map((row) => row.name));
  return form.savedNames.filter((name) => !kept.has(name));
}

/**
 * Whether saving the form would change the repo's variables: a value typed, a row added, or a
 * variable's row removed.
 */
export function envFormChanged(form: EnvForm): boolean {
  return (
    Object.values(envRequest(form)).some((value) => value !== null) ||
    envRemovedNames(form).length > 0
  );
}

/** The button on the card that opens the variables' form: to add some, or to edit them. */
export function envEditLabel(env: readonly RepoEnvVar[]): string {
  return env.length === 0
    ? t({ zh: '添加环境变量', en: 'Add environment variables' })
    : t({ zh: '编辑环境变量', en: 'Edit environment variables' });
}

/** The secret file whose variables a project loads by itself, as the example env file suggests. */
const DOT_ENV = '.env';

/** Of `names`, those the repo has not registered among its variables `env`, in their order. */
export function envNamesNotRegistered(
  names: readonly string[],
  env: readonly Pick<RepoEnvVar, 'name'>[],
): string[] {
  const registered = new Set(env.map((v) => v.name));
  return names.filter((name) => !registered.has(name));
}

/**
 * The variables the example env file (`suggested`, detect's `envVars`) lists that the repo has not
 * registered, for its card to remind of; none when the repo has a secret file `.env`, which may
 * give them all, or when nothing was detected (not yet, or it could not be read).
 */
export function cardEnvNamesMissing(
  suggested: DetectedEnvVars | null | undefined,
  repo: { env: readonly Pick<RepoEnvVar, 'name'>[]; files: readonly Pick<RepoFile, 'path'>[] },
): string[] {
  if (!suggested || repo.files.some((f) => f.path === DOT_ENV)) return [];
  return envNamesNotRegistered(suggested.names, repo.env);
}

/** What the card says of the variables the example env file `file` lists that are not registered. */
export function cardEnvReminder(
  file: string,
  missing: readonly string[],
  env: readonly RepoEnvVar[],
): string {
  const button = envEditLabel(env);
  return t({
    zh: `项目的 ${file} 列了还没登记的变量：${join(missing)}。项目跑起来要用的话，点「${button}」补上。`,
    en: `The project's ${file} lists ${missing.length === 1 ? 'a variable' : 'variables'} not registered yet: ${join(missing)}. If the project needs ${missing.length === 1 ? 'it' : 'them'} to run, add ${missing.length === 1 ? 'it' : 'them'} with ${button}.`,
  });
}

/**
 * Where a variable the example env file lists stands in the variables' form: `set`, the repo has
 * it and its row is still there; `added`, a row added has its name, which saving sets; `missing`,
 * neither, so a click adds a row for it.
 */
export type EnvSuggestionState = 'set' | 'added' | 'missing';

/** The names the example env file lists (`names`), each with where it stands in the form. */
export function envSuggestions(
  form: EnvForm,
  names: readonly string[],
): { name: string; state: EnvSuggestionState }[] {
  const saved = new Set(form.rows.filter((row) => row.saved).map((row) => row.name));
  const added = new Set(form.rows.filter((row) => !row.saved).map(envRowName));
  return names.map((name) => ({
    name,
    state: saved.has(name) ? 'set' : added.has(name) ? 'added' : 'missing',
  }));
}

/** What a suggested name says it is in the form, after its name. */
export function envSuggestionLabel(state: EnvSuggestionState): string {
  switch (state) {
    case 'set':
      return envSetLabel();
    case 'added':
      return t({ zh: '已加到表单，保存后生效', en: 'In the form, set once saved' });
    case 'missing':
      return t({ zh: '还没登记', en: 'Not registered' });
  }
}

/**
 * The form with a row for the variable `name`, its value blank to fill in: the first row added
 * and left blank takes it, else a new row at the end. Nothing is saved.
 */
export function envAddNamedRow(form: EnvForm, name: string): EnvForm {
  const blank = form.rows.find(envRowBlank);
  if (blank) return envSetRow(form, blank.id, { name });
  const added = envAddRow(form);
  return envSetRow(added, form.nextId, { name });
}

/**
 * The names of the rows added with a name and no value yet: saved like this, the variable's value
 * is empty, which the form says so that a suggested variable is not saved unfilled by mistake.
 */
export function envEmptyValueNames(form: EnvForm): string[] {
  return form.rows
    .filter((row) => !row.saved && envRowName(row) !== '' && row.value === '')
    .map(envRowName);
}

/**
 * What the variables' form says over the names the example env file `file` lists; that they may
 * come from the secret file `.env` when the repo has it (`files`).
 */
export function envSuggestionsLead(file: string, files: readonly Pick<RepoFile, 'path'>[]): string {
  const lead = t({
    zh: `项目的 ${file} 列了下面这些变量。点还没登记的那个，表单里就加一行，名字填好，值等你填；保存后才生效。`,
    en: `The project's ${file} lists the variables below. Choose one not registered to add a row for it, its name filled in and its value for you to fill; nothing is set until you save.`,
  });
  if (!files.some((f) => f.path === DOT_ENV)) return lead;
  return `${lead}${t({
    zh: `仓库登记了私密文件 ${DOT_ENV}，项目从它读变量的话，这里不用重复登记。`,
    en: ` The repo has a secret file ${DOT_ENV}: if the project reads its variables from it, there is no need to register them here too.`,
  })}`;
}
