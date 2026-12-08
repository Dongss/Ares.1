// Baseline rechecks: a Run's setup command, or a task's verify command, that failed is run again
// on the Run's base commit, in a clean worktree of it, to tell whether the target branch is broken
// by itself rather than by the Run's changes. Run as a Run's commands run and as a trial's do
// (src/verify/trial.ts): with the repo's environment variables and its secret files in the
// worktree, whose values are masked in the log and the result, in containers of the repo's image
// when it registered one, and with a temporary directory of its own under the home's tmp/, named
// as the worktree is. The worktree is named like a trial's (`baselineRecheckWorktreeName`), so
// that the trials' sweep removes those a Master stopped in; a repo rechecking now counts as busy
// for that sweep (`rechecking`). Each repo, commit, phase and command is rechecked once: its
// result is kept in memory, and the Runs failing alike meanwhile share the recheck under way.

import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentEnv, prepareAgentEnv } from '../adapters/process.js';
import {
  baselineRecheckKey,
  baselineRecheckWorktreeName,
  type TargetBrokenPhase,
  targetBrokenTail,
} from '../config/flow.js';
import type { HomePaths, LoadedConfig } from '../config/load.js';
import { readRepoSecrets } from '../config/repo-env.js';
import { maskSecrets } from '../github/redact.js';
import { t } from '../i18n.js';
import type { Store } from '../store/store.js';
import type { Repo } from '../store/types.js';
import { errorMessage } from '../util.js';
import { addDetachedWorktree, dropWorktree, writeRepoFiles } from '../workspace/git.js';
import {
  type CommandResult,
  commandContainer,
  environmentProblem,
  firstMissingCommand,
  runCommands,
} from './commands.js';

export interface BaselineRechecksDeps {
  store: Store;
  paths: HomePaths;
  config: () => LoadedConfig;
}

/** The command a Run saw fail, to run again on its base commit. */
export interface BaselineRecheckInput {
  /** The Run's base commit: the target branch's commit its worktree was made from. */
  commit: string;
  phase: TargetBrokenPhase;
  command: string;
}

/** How the command a Run saw fail did on its base commit (`BaselineRechecks.recheck`). */
export interface BaselineRecheckResult {
  /** Whether every command run on the base commit passed. */
  passed: boolean;
  /**
   * The first command that failed on the base commit and its phase: a setup command when one of
   * them failed before the verify command ran. When all passed, the input's.
   */
  phase: TargetBrokenPhase;
  command: string;
  /**
   * The end of that command's output, masked (`maskSecrets`) and then cut (`targetBrokenTail`):
   * what `repo.target_broken` keeps. Empty when it did not run.
   */
  outputTail: string;
}

/** Why a recheck could not tell whether the command fails on the base commit. */
export type BaselineRecheckUndecidedReason =
  /** The Master stopped: the recheck was cut short, or asked for once it was stopping. */
  | 'stopped'
  /** A command could not run for the environment: a missing program, docker or image. */
  | 'environment'
  /** Anything else: the repo was removed, the worktree could not be made, ... */
  | 'error';

/**
 * A recheck that could not tell whether the command fails on the base commit: it says neither
 * that the target branch is broken nor that it is not, and is not kept, so that the next Run
 * failing alike rechecks again.
 */
export class BaselineRecheckUndecided extends Error {
  constructor(
    readonly reason: BaselineRecheckUndecidedReason,
    message: string,
  ) {
    super(message);
    this.name = 'BaselineRecheckUndecided';
  }
}

/**
 * How many rechecks' results are kept at most: the oldest ones over it are forgotten (and would
 * be rechecked again), so that a Master running for months does not keep them all.
 */
export const MAX_KEPT_RECHECKS = 500;

/** A recheck asked for, by `baselineRecheckKey`: under way, queued or over. */
interface Entry {
  promise: Promise<BaselineRecheckResult>;
  settled: boolean;
}

/** The rechecks of a repo queued or under way: they run one after the other. */
interface RepoQueue {
  /** Settles once the last of them has settled and been accounted for; never rejects. */
  tail: Promise<void>;
  count: number;
}

/**
 * The baseline rechecks of the registered repos. One repo rechecks one command at a time (they
 * share its log); different repos recheck at once.
 */
export class BaselineRechecks {
  /** Each recheck asked for, by `baselineRecheckKey`; the oldest first. */
  private readonly entries = new Map<string, Entry>();
  /** The repos with rechecks queued or under way, by repo id. */
  private readonly queues = new Map<string, RepoQueue>();
  /** Aborted when the Master stops: the commands running are killed. */
  private readonly stopped = new AbortController();

  constructor(private readonly deps: BaselineRechecksDeps) {}

  /**
   * How `input.command`, which a Run of `repo` saw fail, does on `input.commit`, the Run's base
   * commit. Rejects with BaselineRecheckUndecided when that cannot be told.
   *
   * Once per repo, commit, phase and command (`baselineRecheckKey`): a second call while the
   * first is queued or under way gets its promise, and one after it the same result; a recheck
   * that could not tell is forgotten. Each repo's rechecks run one after the other, each with the
   * repo as registered when it starts (a repo removed meanwhile is not rechecked).
   *
   * In order: a worktree of the commit with a detached HEAD is made under worktrees/
   * (`baselineRecheckWorktreeName`), and a temporary directory of the same name under tmp/
   * (`HomePaths.tmpDir`), the TMPDIR of the commands; the repo's secret files are written into the
   * worktree (`writeRepoFiles`: a file not written is said in the log and the Master's, by its
   * path); then all the repo's setup commands run, and for a verify command, when they all
   * passed, that command. They run as a Run's do: with the environment agents get
   * (`prepareAgentEnv`: no GitHub or GitLab credentials) and the repo's variables
   * (`readRepoSecrets`); when the repo registered an image, in containers of it through the
   * docker executable config.yaml names (`commandContainer`), the variables in the container and
   * not the docker CLI's, the temporary directory mounted; each stopping at the first failure
   * within `defaults.command_timeout_minutes`, all output in `recheck-<repo>.log` under the logs
   * directory (overwritten by each recheck of the repo), killed when the Master stops. The values
   * of the variables and what the secret files hold are masked in the log as it is written and in
   * the result. A command whose program is not found, or one that failed for the environment
   * (`environmentProblem`), decides nothing. The worktree and the temporary directory are deleted
   * whatever comes of it, before the promise settles.
   */
  recheck(repo: Repo, input: BaselineRecheckInput): Promise<BaselineRecheckResult> {
    const key = baselineRecheckKey(repo.id, input.commit, input.phase, input.command);
    const known = this.entries.get(key);
    if (known) return known.promise;
    if (this.stopped.signal.aborted) return Promise.reject(stoppedError());
    const queue = this.queues.get(repo.id) ?? { tail: Promise.resolve(), count: 0 };
    // After the repo's rechecks before it, which never reject. Accounted for before it settles,
    // so that whoever gets its result finds it kept, or forgotten, and the repo no longer
    // rechecking when it was the last.
    const promise = queue.tail
      .then(() => this.execute(repo.id, input))
      .then(
        (result) => {
          entry.settled = true;
          this.trim();
          return result;
        },
        (err: unknown) => {
          // Not kept: the next Run failing alike rechecks again.
          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw err;
        },
      )
      .finally(() => {
        queue.count--;
        if (queue.count === 0 && this.queues.get(repo.id) === queue) this.queues.delete(repo.id);
      });
    const entry: Entry = { promise, settled: false };
    this.entries.set(key, entry);
    queue.count++;
    queue.tail = promise.then(
      () => {},
      () => {},
    );
    this.queues.set(repo.id, queue);
    return promise;
  }

  /**
   * Ids of the repos rechecking now, or with a recheck queued: their worktrees and temporary
   * directories named like a trial's are in use (`RepoTrialsDeps.busy`).
   */
  rechecking(): Set<string> {
    return new Set(this.queues.keys());
  }

  /** Resolves once no recheck is queued or under way. */
  async idle(): Promise<void> {
    while (this.queues.size > 0) {
      await Promise.all([...this.queues.values()].map((q) => q.tail));
    }
  }

  /**
   * Kills the commands running and waits until every recheck is over, its worktree and
   * temporary directory deleted; those queued do not start. No recheck starts after it. Never
   * rejects, so that the Master goes on stopping.
   */
  async stop(): Promise<void> {
    this.stopped.abort();
    await this.idle();
  }

  /** Forgets the oldest results over MAX_KEPT_RECHECKS; those not over yet stay. */
  private trim(): void {
    let over = this.entries.size - MAX_KEPT_RECHECKS;
    for (const [key, entry] of this.entries) {
      if (over <= 0) return;
      if (!entry.settled) continue;
      this.entries.delete(key);
      over--;
    }
  }

  private async execute(
    repoId: string,
    input: BaselineRecheckInput,
  ): Promise<BaselineRecheckResult> {
    const { paths, store } = this.deps;
    const signal = this.stopped.signal;
    if (signal.aborted) throw stoppedError();
    // As registered now: it may have changed, or been removed, while the recheck was queued.
    const repo = store.findRepo(repoId);
    if (!repo) {
      throw new BaselineRecheckUndecided(
        'error',
        t({
          zh: `仓库 ${repoId} 已经移除，不再复核`,
          en: `Repo ${repoId} has been removed; nothing is rechecked`,
        }),
      );
    }
    const setupCommands = [...repo.setupCommands];
    const commands = input.phase === 'verify' ? [...setupCommands, input.command] : setupCommands;
    // The worktree and the temporary directory are named with the same word, so that the sweep
    // tells a leftover one by the same rule.
    const name = baselineRecheckWorktreeName(repo.id, randomBytes(4).toString('hex'));
    const tmp = join(paths.tmpDir, name);
    const dir = join(paths.worktreesDir, name);
    // As a Run's commands get them: the repo's variables, which cannot undo the isolation, the
    // recheck's temporary directory as TMPDIR, and what to mask of them and of its secret files.
    const repoSecrets = readRepoSecrets(paths, repo.id);
    const { secrets } = repoSecrets;
    const env = prepareAgentEnv(paths.agentGhConfigDir, repoSecrets.vars, { tmpDir: tmp });
    // With an image, the commands run in containers of it with the repo's variables, and the
    // docker CLI without them, so that none of the variables changes where or how docker runs.
    const container = commandContainer(
      repo.container,
      this.deps.config().master.bins,
      repoSecrets.vars,
      tmp,
    );
    const commandEnv = container ? agentEnv(process.env, paths.agentGhConfigDir) : env;
    const missing = firstMissingCommand(commands, commandEnv, container);
    if (missing) {
      throw new BaselineRecheckUndecided(
        'environment',
        t({
          zh: `复核没法跑命令 \`${missing.command}\`：找不到 ${missing.missing}`,
          en: `The recheck cannot run \`${missing.command}\`: ${missing.missing} was not found`,
        }),
      );
    }
    if (commands.length === 0) {
      return { passed: true, phase: input.phase, command: input.command, outputTail: '' };
    }
    try {
      // Before any command or container may use it: docker would make a missing one itself.
      mkdirSync(tmp, { recursive: true });
      try {
        await addDetachedWorktree(repo.path, dir, input.commit);
      } catch (err) {
        throw new BaselineRecheckUndecided(
          'error',
          t({
            zh: `建不了提交 ${input.commit} 的复核工作目录 ${dir}：${errorMessage(err)}`,
            en: `Could not make the recheck's working directory ${dir} of commit ${input.commit}: ${errorMessage(err)}`,
          }),
        );
      }
      if (signal.aborted) throw stoppedError();
      const log = join(paths.logsDir, `recheck-${repo.name}.log`);
      mkdirSync(paths.logsDir, { recursive: true });
      writeFileSync(
        log,
        `# ${input.commit} ${input.phase}: ${maskSecrets(input.command, secrets)}\n`,
      );
      // Before the setup commands, which may read them as a Run's do.
      if (Object.keys(repoSecrets.files).length > 0) {
        await writeRepoFiles(dir, repoSecrets.files, (message) => {
          console.warn(message);
          appendFileSync(log, `# ${message}\n`);
        });
      }
      const opts = {
        timeoutMs: this.deps.config().master.defaults.command_timeout_minutes * 60_000,
        logPath: log,
        env: commandEnv,
        secrets,
        signal,
        ...(container ? { container } : {}),
      };
      const results = await runCommands(setupCommands, dir, opts);
      const setupFailed = results.some((r) => !r.passed);
      if (input.phase === 'verify' && !setupFailed && !signal.aborted) {
        results.push(...(await runCommands([input.command], dir, opts)));
      }
      if (signal.aborted) throw stoppedError();
      return recheckOutcome(input, results, setupCommands.length, env, secrets);
    } finally {
      // Never rejects; were it to, the sweep would delete the worktree later.
      await dropWorktree(repo.path, dir).catch(() => {});
      // Whatever the commands left there goes with it; one not removed now is the sweep's.
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch (err) {
        console.warn(
          t({
            zh: `[复核] 没能删除仓库 ${repo.name} 复核的临时目录 ${tmp}，之后的清理会再试：${errorMessage(err)}`,
            en: `[recheck] Could not remove the temporary directory ${tmp} of the recheck of repo ${repo.name}; the next sweep will try again: ${errorMessage(err)}`,
          }),
        );
      }
    }
  }
}

/**
 * A recheck's result from the commands' `results`, in the order they ran: the first `setupCount`
 * the setup commands, then the verify command when it ran. A failure for the environment
 * (`environmentProblem`, by `env`) decides nothing: it throws BaselineRecheckUndecided.
 */
function recheckOutcome(
  input: BaselineRecheckInput,
  results: readonly CommandResult[],
  setupCount: number,
  env: NodeJS.ProcessEnv,
  secrets: readonly string[],
): BaselineRecheckResult {
  const index = results.findIndex((r) => !r.passed);
  const failed = results[index];
  if (failed) {
    const missing = environmentProblem(failed, env);
    if (missing) {
      throw new BaselineRecheckUndecided(
        'environment',
        t({
          zh: `复核时命令 \`${failed.command}\` 因为环境失败：缺少 ${missing}`,
          en: `The command \`${failed.command}\` failed for the environment in the recheck: ${missing} is missing`,
        }),
      );
    }
  }
  const shown = failed ?? results.findLast((r) => r.command === input.command);
  return {
    passed: !failed,
    phase: failed ? (index < setupCount ? 'setup' : 'verify') : input.phase,
    command: failed ? failed.command : input.command,
    // Masked before it is cut, or part of a value would be left.
    outputTail: targetBrokenTail(maskSecrets(shown?.outputTail ?? '', secrets)),
  };
}

function stoppedError(): BaselineRecheckUndecided {
  return new BaselineRecheckUndecided(
    'stopped',
    t({
      zh: 'Master 停止了，复核没有跑完',
      en: 'The Master stopped before the recheck was over',
    }),
  );
}
