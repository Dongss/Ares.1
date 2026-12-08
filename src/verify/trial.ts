// Trial runs of a repo's setup and verify commands and of its service from the dashboard (POST
// /api/repos/:id/trial): run the way a Run's checks run them, and the service started the way a
// command stage with `serve: true` starts it, on the commit the target branch is at, so that a
// human registering a repo finds out whether its checks work and its service comes up before any
// Run spends money on them. Like a Run's, they get the repo's environment variables and its secret
// files in their worktree, whose values are masked in the trial's log and results, and for a repo
// that registered an image, the commands and the service run in containers of it, as a Run's do.
// Like a Run, each trial has a temporary directory of its own under the home's tmp/, named as its
// worktree is, which is the TMPDIR of its commands and service (mounted into their containers) and
// is removed with the worktree, so that what they leave there does not pile up in the system's.
// No Run is created and nothing is saved; only the latest trial of each repo is kept, in memory.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentEnv, prepareAgentEnv } from '../adapters/process.js';
import type {
  LiveNotice,
  RepoServeInput,
  RepoTrial,
  RepoTrialContainerProblem,
  RepoTrialInput,
  RepoTrialResult,
  RepoTrialStatus,
} from '../api/types.js';
import {
  leftoverTrialWorktrees,
  REPO_SERVE_DEFAULTS,
  trialServiceContainerName,
  trialWorktreeName,
  trialWorktreeRepo,
} from '../config/flow.js';
import type { HomePaths, LoadedConfig } from '../config/load.js';
import { type RepoFiles, readRepoSecrets, repoSecretValues } from '../config/repo-env.js';
import { maskSecrets } from '../github/redact.js';
import { t } from '../i18n.js';
import { ConflictError, type Store } from '../store/store.js';
import type { Repo, RepoServe } from '../store/types.js';
import { errorMessage, nowIso } from '../util.js';
import {
  addDetachedWorktree,
  dropWorktree,
  pruneWorktrees,
  revParse,
  writeRepoFiles,
} from '../workspace/git.js';
import {
  type CommandContainer,
  type CommandResult,
  commandContainer,
  environmentProblem,
  firstMissingCommand,
  runCommands,
} from './commands.js';
import {
  type RunningService,
  serviceContainerLabels,
  serviceEnvironmentProblem,
  startService,
} from './serve.js';

export interface RepoTrialsDeps {
  store: Store;
  paths: HomePaths;
  config: () => LoadedConfig;
  /**
   * Ids of the repos whose worktrees and temporary directories named like a trial's are in use by
   * other work than the trials: the baseline rechecks of the Runs' failed commands
   * (`BaselineRechecks.rechecking`). The sweep leaves theirs alone, as it does a trying repo's.
   */
  busy?: () => ReadonlySet<string>;
}

type Kind = RepoTrialResult['kind'];

/**
 * The trials of the registered repos' commands and services. One repo tries one set of commands
 * and one service at a time; different repos try at once.
 */
export class RepoTrials {
  /**
   * A trial started, ran a command, had its service answer or not, or ended: for the dashboard,
   * over GET /api/stream.
   */
  readonly live = new EventEmitter<{ notice: [LiveNotice] }>();
  /** The latest trial of each repo, by repo id; changed in place while it runs. */
  private readonly latest = new Map<string, RepoTrial>();
  /**
   * The trials under way, by repo id; each is over once its worktree and its temporary directory
   * are deleted.
   */
  private readonly running = new Map<string, Promise<void>>();
  /**
   * Aborted when the Master stops: the commands running are killed, and a service still starting
   * is stopped.
   */
  private readonly stopped = new AbortController();
  /** The `sweepLeftovers` in progress; a second call joins it, `stop` waits for it. */
  private sweeping: Promise<void> | undefined;

  constructor(private readonly deps: RepoTrialsDeps) {}

  /**
   * Starts trying `repo`'s commands and service in the background: `input`'s instead of the
   * registered ones, each group it leaves out the registered one, its `serve: null` no service;
   * nothing is saved. Returns the trial as it starts. Throws ConflictError while the repo is
   * trying already, or the Master is stopping.
   *
   * In order: the commit the target branch is at is read; when the program some command or the
   * service's start command starts first is not found in the commands' environment
   * (`firstMissingCommand`), nothing runs and that command's result, or the service's, names it;
   * for a repo that registered an image (`Repo.container`, which the trial names as `image`),
   * whose setup and verify commands and service run in containers of it, only the docker
   * executable is looked for
   * (`RepoTrialResult.container`, or `RepoTrialService.container`, then says so).
   * Otherwise, with commands to run or a service to try, a
   * worktree of that commit with a detached HEAD is made under worktrees/ (`trialWorktreeName`),
   * and a temporary directory of the same name under tmp/ (`HomePaths.tmpDir`), the TMPDIR of the
   * commands and the service as a Run's own is theirs (`runTmpDir`); the secret files the repo has
   * as the trial starts are written into the worktree as a Run's worktree gets them
   * (`writeRepoFiles`: a file not written is said in the log and the Master's, by its path), and
   * the setup commands run in it. When they all passed, the service is started there as a
   * command stage starts it (`startService`) and, once it answered, stopped at once, its whole
   * process group gone, before the verify commands run: they run whether it answered or not, but
   * a service that did not makes the trial fail (when it failed for the environment, as a Run's
   * would block on it, its result names the program its start command could not find, or in a
   * container the docker executable, the image or the program the image lacks), and the Master
   * not able to start it at all ends the trial with that error. Commands and service run as a
   * Run's do: with the environment agents get (`prepareAgentEnv`: no GitHub or GitLab
   * credentials) and the variables the repo has as the trial starts (`readRepoSecrets`); when the
   * repo registered an image, in containers of it through the docker executable config.yaml
   * names (`commandContainer`), the variables in the container and not the docker CLI's, the
   * trial's temporary directory mounted at its own path and their TMPDIR there too, the
   * service's container named after the trial's worktree (`trialServiceContainerName`), labelled
   * as this Master's (`serviceContainerLabels`) and removed as the service stops; the commands
   * `defaults.command_timeout_minutes` each and each stopping at the first failure, all output in
   * `trial-<repo>.log` under the logs directory (overwritten each time), killed when the Master
   * stops. The values of those variables and what the repo's secret files hold are masked
   * (`maskSecrets`) in the log as it is written, and in the output tails and the error of the
   * trial before they are kept; `get` masks those the repo has by then as well. The worktree and
   * the temporary directory are deleted whatever comes of it, after the service is gone and before
   * the trial counts as over; a trial with nothing to run makes neither.
   */
  start(repo: Repo, input: RepoTrialInput = {}): RepoTrial {
    if (this.stopped.signal.aborted) {
      throw new ConflictError(
        t({
          zh: 'Master 正在停止，不能试运行',
          en: 'The Master is stopping; nothing can be tried',
        }),
      );
    }
    if (this.running.has(repo.id)) {
      throw new ConflictError(
        t({
          zh: `仓库 ${repo.name} 正在试运行，等这次跑完再试`,
          en: `Repo ${repo.name} is being tried now; try again once this trial is over`,
        }),
      );
    }
    const trial: RepoTrial = {
      repoId: repo.id,
      status: 'running',
      branch: repo.targetBranch,
      sha: null,
      // The same `repo.container` `execute` runs them in.
      image: repo.container?.image ?? null,
      startedAt: nowIso(),
      endedAt: null,
      setupCommands: [...(input.setupCommands ?? repo.setupCommands)],
      verifyCommands: [...(input.verifyCommands ?? repo.verifyCommands)],
      serve: trialServe(input.serve === undefined ? repo.serve : input.serve),
      results: [],
      serviceResult: null,
      error: null,
      log: null,
    };
    this.latest.set(repo.id, trial);
    // Started after it is on record as running, so that its end always finds it there.
    this.running.set(
      repo.id,
      Promise.resolve().then(() => this.execute(repo, trial)),
    );
    this.notify(trial);
    return structuredClone(trial);
  }

  /**
   * The latest trial of the repo with id `repoId`; undefined when it has not been tried. The
   * values of the variables and secret files the repo has now are masked in its output tails and
   * error (masked as the trial ran with those it had then): a value set since does not show
   * either.
   */
  get(repoId: string): RepoTrial | undefined {
    const trial = this.latest.get(repoId);
    if (!trial) return undefined;
    const copy = structuredClone(trial);
    maskTrial(copy, repoSecretValues(this.deps.paths, repoId));
    return copy;
  }

  /** Ids of the repos trying their commands now. */
  trying(): Set<string> {
    return new Set(this.running.keys());
  }

  /**
   * Ids of the repos whose worktrees and temporary directories named like a trial's may be in
   * use: those trying now, and those busy otherwise (`RepoTrialsDeps.busy`, rechecking).
   */
  private inUse(): Set<string> {
    const ids = this.trying();
    for (const id of this.deps.busy?.() ?? []) ids.add(id);
    return ids;
  }

  /**
   * Forgets the latest trial of the repo with id `repoId`, when the repo is removed. A trial
   * under way runs to its end and deletes its worktree and temporary directory, but is not kept.
   */
  forget(repoId: string): void {
    this.latest.delete(repoId);
  }

  /**
   * Deletes the trial worktrees a previous Master left under worktrees/, having stopped before it
   * got to (`leftoverTrialWorktrees`), and has git forget them, and the trials' temporary
   * directories it left under tmp/, which go by the same names and the same rule. Called with the
   * other leftover worktrees: at start and then daily. The worktrees and temporary directories of
   * trials under way stay, and so do all those of a repo busy otherwise (`RepoTrialsDeps.busy`:
   * the baseline rechecks, named like a trial's). A call while one is in progress joins it. A directory that cannot be
   * removed does not stop the others: once each has been tried, the call rejects naming those
   * left, which the next sweep tries again.
   */
  sweepLeftovers(): Promise<void> {
    this.sweeping ??= this.sweepNow().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  /**
   * Kills the commands running and stops the services, and waits until every trial and sweep is
   * over. Never rejects, so
   * that the Master goes on stopping: a sweep leaving directories behind is reported to whoever
   * started it, and the next Master's sweep tries them again.
   */
  async stop(): Promise<void> {
    this.stopped.abort();
    await Promise.allSettled([...this.running.values(), this.sweeping]);
  }

  private async execute(repo: Repo, trial: RepoTrial): Promise<void> {
    const { paths } = this.deps;
    const signal = this.stopped.signal;
    let dir: string | undefined;
    // The trial's temporary directory, once made.
    let tmp: string | undefined;
    let service: RunningService | undefined;
    // The values of the variables the commands and the service get, and what the repo's secret
    // files hold, which they may print.
    let secrets: string[] = [];
    try {
      try {
        trial.sha = await revParse(repo.path, repo.targetBranch);
      } catch (err) {
        trial.error = t({
          zh: `读不到目标分支 ${repo.targetBranch} 所在的提交：${errorMessage(err)}`,
          en: `Could not read the commit the target branch ${repo.targetBranch} is at: ${errorMessage(err)}`,
        });
        return;
      }
      // The worktree, the temporary directory and the service's container, when it gets one, are
      // all named with the same word.
      const suffix = randomBytes(4).toString('hex');
      // Named as the worktree is, so that the sweep tells a leftover one by the same rule; made
      // only once there is something to run, before anything may use it.
      const tmpDir = join(paths.tmpDir, trialWorktreeName(repo.id, suffix));
      // As a Run's commands get them: the repo's variables, which cannot undo the isolation, the
      // trial's temporary directory as TMPDIR, and what to mask of them and of its secret files.
      const repoSecrets = readRepoSecrets(paths, repo.id);
      secrets = repoSecrets.secrets;
      const env = prepareAgentEnv(paths.agentGhConfigDir, repoSecrets.vars, { tmpDir });
      // As a Run's: with an image, the setup and verify commands and the service run in
      // containers of it with the repo's variables and the temporary directory mounted, their
      // TMPDIR there too, and the docker CLI without them, so that none of the variables (a
      // DOCKER_HOST meant for the project's own tests, say) changes where or how docker runs
      // them. Without one, they all run on this machine with `env`.
      const container = commandContainer(
        repo.container,
        this.deps.config().master.bins,
        repoSecrets.vars,
        tmpDir,
      );
      const commandEnv = container ? agentEnv(process.env, paths.agentGhConfigDir) : env;
      const missing = firstMissing(trial, commandEnv, container);
      if (missing) {
        const problem = trialContainerProblem(missing.environment?.kind, container?.image);
        if (missing.kind === 'serve') {
          trial.serviceResult = {
            ok: false,
            reason: 'exited',
            exitCode: null,
            url: null,
            port: null,
            durationMs: 0,
            outputTail: '',
            missingProgram: missing.missing,
            ...(problem ? { container: problem } : {}),
          };
          return;
        }
        trial.results.push({
          kind: missing.kind,
          command: missing.command,
          ok: false,
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          outputTail: '',
          missingProgram: missing.missing,
          ...(problem ? { container: problem } : {}),
        });
        return;
      }
      const { serve } = trial;
      if (trial.setupCommands.length === 0 && trial.verifyCommands.length === 0 && !serve) return;
      // Before any command or container may use it: docker would make a missing one itself, as
      // root on Linux. Set before it is made, so that the end removes whatever was made of it.
      tmp = tmpDir;
      mkdirSync(tmp, { recursive: true });
      dir = join(paths.worktreesDir, trialWorktreeName(repo.id, suffix));
      try {
        await addDetachedWorktree(repo.path, dir, trial.sha);
      } catch (err) {
        trial.error = t({
          zh: `建不了试运行的工作目录 ${dir}：${errorMessage(err)}`,
          en: `Could not make the trial's working directory ${dir}: ${errorMessage(err)}`,
        });
        return;
      }
      const log = join(paths.logsDir, `trial-${repo.name}.log`);
      mkdirSync(paths.logsDir, { recursive: true });
      writeFileSync(log, `# ${repo.targetBranch} ${trial.sha}\n`);
      trial.log = log;
      // Before the setup commands, which may read them as a Run's do.
      await writeTrialFiles(dir, repoSecrets.files, log);
      const opts = {
        timeoutMs: this.deps.config().master.defaults.command_timeout_minutes * 60_000,
        logPath: log,
        env: commandEnv,
        secrets,
        signal,
        ...(container ? { container } : {}),
      };
      const record = (kind: Kind) => (result: CommandResult) => {
        trial.results.push(trialResult(kind, result, commandEnv));
        this.notify(trial);
      };
      const setup = await runCommands(trial.setupCommands, dir, opts, record('setup'));
      if (setup.every((r) => r.passed) && !signal.aborted) {
        if (serve) {
          const begun = Date.now();
          // Before the container may exist: should this Master stop before removing it, the sweep
          // looks for it even once the repo no longer registers an image.
          if (container) this.deps.store.setServiceContainersUsed(true);
          // Aborted while it starts, it stops itself and says so (`aborted`). In a container, the
          // docker CLI gets the commands' environment, and the container the repo's variables.
          const started = await startService({
            command: serve.command,
            cwd: dir,
            env: commandEnv,
            ...(container
              ? {
                  container: {
                    image: container.image,
                    bin: container.bin,
                    env: container.env,
                    tmpDir: container.tmpDir,
                    name: trialServiceContainerName(repo.id, suffix),
                    labels: serviceContainerLabels(paths.home),
                  },
                }
              : {}),
            secrets,
            logPath: log,
            readyPath: serve.readyPath,
            readyTimeoutMs: serve.readyTimeoutSeconds * 1000,
            signal,
          });
          const durationMs = Date.now() - begun;
          if (started.ok) {
            service = started;
            // Its whole group gone before the verify commands, so its last lines are in the tail.
            await started.stop();
            trial.serviceResult = {
              ok: true,
              reason: null,
              exitCode: null,
              url: started.url,
              port: started.port,
              durationMs,
              outputTail: started.outputTail(),
              missingProgram: null,
            };
          } else if (started.reason === 'error') {
            // Not the repo's doing: the trial cannot go on.
            trial.error = t({
              zh: `Master 没能启动服务：${started.error ?? ''}`,
              en: `The Master could not start the service: ${started.error ?? ''}`,
            });
          } else {
            const missingProgram = serviceEnvironmentProblem(started, serve.command, commandEnv);
            const problem = missingProgram
              ? trialContainerProblem(started.environment?.kind, started.image)
              : undefined;
            trial.serviceResult = {
              ok: false,
              reason: started.reason,
              exitCode: started.exitCode,
              url: null,
              port: started.port,
              durationMs,
              outputTail: started.outputTail,
              missingProgram,
              ...(problem ? { container: problem } : {}),
            };
          }
          this.notify(trial);
        }
        // A service that did not answer fails the trial, but the verify commands are worth
        // knowing about all the same.
        if (!signal.aborted && trial.error === null) {
          await runCommands(trial.verifyCommands, dir, opts, record('verify'));
        }
      }
      if (signal.aborted) {
        trial.error = t({
          zh: 'Master 停止了，试运行没有跑完',
          en: 'The Master stopped before the trial was over',
        });
      }
    } catch (err) {
      trial.error = errorMessage(err);
    } finally {
      // Nothing of the service outlives the trial or writes to its worktree as it is deleted: a
      // no-op when it was stopped already. Never rejects.
      await service?.stop().catch(() => {});
      // Never rejects; were it to, the sweep would delete the worktree later.
      if (dir) await dropWorktree(repo.path, dir).catch(() => {});
      // Whatever the commands and the service left there goes with it; one not removed now is
      // the sweep's.
      if (tmp) {
        try {
          rmSync(tmp, { recursive: true, force: true });
        } catch (err) {
          console.warn(
            t({
              zh: `[试运行] 没能删除仓库 ${repo.name} 试运行的临时目录 ${tmp}，之后的清理会再试：${errorMessage(err)}`,
              en: `[trial] Could not remove the temporary directory ${tmp} of the trial of repo ${repo.name}; the next sweep will try again: ${errorMessage(err)}`,
            }),
          );
        }
      }
      // The outputs are masked already (`runCommand`, `startService`); an error may quote one.
      maskTrial(trial, secrets);
      trial.status = outcome(trial);
      trial.endedAt = nowIso();
      this.running.delete(repo.id);
      this.notify(trial);
    }
  }

  private async sweepNow(): Promise<void> {
    // Each directory on its own: one that fails is tried again next time, and the others go now.
    const failed: string[] = [];
    this.sweepTmpDirs(failed);
    await this.sweepWorktrees(failed);
    if (failed.length > 0) {
      throw new Error(
        t({
          zh: `${failed.length} 个目录没删掉，下次再试：\n${failed.join('\n')}`,
          en: `${failed.length === 1 ? '1 directory was' : `${failed.length} directories were`} not removed and will be tried again next time:\n${failed.join('\n')}`,
        }),
      );
    }
  }

  /**
   * Removes the trials' temporary directories left under tmp/, by the rule of their worktrees
   * (`leftoverTrialWorktrees`): those of the repos neither trying nor busy now (`inUse`). Pushes
   * onto `failed` each it
   * could not remove. Synchronous from reading the directory to the last removal, so that no trial
   * starts meanwhile and makes one this would take for a leftover.
   */
  private sweepTmpDirs(failed: string[]): void {
    const root = this.deps.paths.tmpDir;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return; // no temporary directory made yet
    }
    for (const name of leftoverTrialWorktrees(names, this.inUse())) {
      const dir = join(root, name);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        failed.push(`${dir}: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * Deletes the trial worktrees left under worktrees/ (`leftoverTrialWorktrees`: of the repos
   * neither trying nor busy now, `inUse`) and has git forget them. Pushes onto `failed` each it
   * could not remove; ends early when the Master stops.
   */
  private async sweepWorktrees(failed: string[]): Promise<void> {
    const { worktreesDir } = this.deps.paths;
    let names: string[];
    try {
      names = readdirSync(worktreesDir);
    } catch {
      return; // no worktree made yet
    }
    let unknown = false;
    for (const name of leftoverTrialWorktrees(names, this.inUse())) {
      if (this.stopped.signal.aborted) return;
      const dir = join(worktreesDir, name);
      try {
        const repoId = trialWorktreeRepo(name);
        const repo = repoId === null ? undefined : this.deps.store.findRepo(repoId);
        if (repo) {
          await dropWorktree(repo.path, dir);
          continue;
        }
        rmSync(dir, { recursive: true, force: true });
        unknown = true;
      } catch (err) {
        failed.push(`${dir}: ${errorMessage(err)}`);
      }
    }
    // Of a repo removed since, or not told by the name: any registered repo may still list it.
    if (unknown) {
      for (const repo of this.deps.store.listRepos()) await pruneWorktrees(repo.path);
    }
  }

  private notify(trial: RepoTrial): void {
    this.live.emit('notice', { type: 'repo.trial', repoId: trial.repoId, status: trial.status });
  }
}

/**
 * Writes the repo's secret `files` into the trial's worktree `dir` (`writeRepoFiles`). What is
 * not written is warned about in the trial's log, which the human trying reads, and in the
 * Master's: by its path, never its content.
 */
async function writeTrialFiles(dir: string, files: RepoFiles, log: string): Promise<void> {
  if (Object.keys(files).length === 0) return;
  await writeRepoFiles(dir, files, (message) => {
    console.warn(message);
    appendFileSync(log, `# ${message}\n`);
  });
}

/**
 * The first command of the trial that could not find its program, in the order the trial runs
 * them: setup commands, the service's start command (`serve`), verify commands. Each is looked
 * for in `commandEnv`, the one the commands and the service run with; with `container`, only the
 * docker executable they all run through (`firstMissingCommand`): this machine's PATH says
 * nothing of the image's.
 */
function firstMissing(
  trial: RepoTrial,
  commandEnv: NodeJS.ProcessEnv,
  container: CommandContainer | undefined,
): (NonNullable<ReturnType<typeof firstMissingCommand>> & { kind: Kind | 'serve' }) | null {
  const setup = firstMissingCommand(trial.setupCommands, commandEnv, container);
  if (setup) return { kind: 'setup', ...setup };
  const serve = firstMissingCommand(
    trial.serve ? [trial.serve.command] : [],
    commandEnv,
    container,
  );
  if (serve) return { kind: 'serve', ...serve };
  const verify = firstMissingCommand(trial.verifyCommands, commandEnv, container);
  return verify ? { kind: 'verify', ...verify } : null;
}

/**
 * A trial command's result. `missingProgram` from what was found as it ran for a command meant
 * for a container (`environmentProblem`), with what kept it from running there (`container`).
 */
function trialResult(kind: Kind, result: CommandResult, env: NodeJS.ProcessEnv): RepoTrialResult {
  const missingProgram = environmentProblem(result, env);
  const problem = missingProgram
    ? trialContainerProblem(result.environment?.kind, result.image)
    : undefined;
  return {
    kind,
    command: result.command,
    ok: result.passed,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    outputTail: result.outputTail,
    missingProgram,
    ...(problem ? { container: problem } : {}),
  };
}

/**
 * What kept a command, or the service, from running in a container of `image`
 * (`RepoTrialResult.container`, `RepoTrialService.container`); undefined for one of this
 * machine's shell, or one that met no such problem.
 */
function trialContainerProblem(
  kind: RepoTrialContainerProblem['kind'] | undefined,
  image: string | undefined,
): RepoTrialContainerProblem | undefined {
  return kind && image !== undefined ? { kind, image } : undefined;
}

/**
 * Masks `secrets` (`maskSecrets`) in what `trial` keeps of the commands' and the service's output
 * and in its error, in place.
 */
function maskTrial(trial: RepoTrial, secrets: readonly string[]): void {
  if (secrets.length === 0) return;
  for (const result of trial.results) result.outputTail = maskSecrets(result.outputTail, secrets);
  if (trial.serviceResult) {
    trial.serviceResult.outputTail = maskSecrets(trial.serviceResult.outputTail, secrets);
  }
  if (trial.error !== null) trial.error = maskSecrets(trial.error, secrets);
}

/**
 * The service a trial tries, with the defaults POST and PATCH /api/repos fill in where `serve`
 * leaves them out; null for none.
 */
function trialServe(serve: RepoServeInput | null): RepoServe | null {
  if (!serve) return null;
  return {
    command: serve.command,
    readyPath: serve.readyPath ?? REPO_SERVE_DEFAULTS.readyPath,
    readyTimeoutSeconds: serve.readyTimeoutSeconds ?? REPO_SERVE_DEFAULTS.readyTimeoutSeconds,
  };
}

/**
 * Passed when nothing went wrong, every command run passed and the service, when started,
 * answered: nothing to run passes too.
 */
function outcome(trial: RepoTrial): RepoTrialStatus {
  return trial.error === null &&
    trial.results.every((r) => r.ok) &&
    trial.serviceResult?.ok !== false
    ? 'passed'
    : 'failed';
}
