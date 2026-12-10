import { spawn } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { lstat, opendir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { agentEnv, groupAlive, prepareAgentEnv } from '../adapters/process.js';
import { hostTokenEnvNames, isEnvName, isReservedEnvName } from '../config/flow.js';
import type { HomePaths } from '../config/load.js';
import { type RepoFiles, readRepoSecrets } from '../config/repo-env.js';
import type { MasterConfig } from '../config/schema.js';
import { maskSecrets, secretStream } from '../github/redact.js';
import { t } from '../i18n.js';
import type { ContainerProblemKind, Repo, RepoContainer } from '../store/types.js';
import { newId, tail } from '../util.js';
import type { RunningService } from './serve.js';

export interface CommandResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** End of the combined output, used as rework feedback. */
  outputTail: string;
  /**
   * The image of the container the command ran in, or was to run in (`CommandOptions.container`);
   * undefined when it ran in this machine's /bin/sh.
   */
  image?: string;
  /**
   * Why the command failed for the environment rather than for the code, found only for a
   * command meant for a container (`image` set); this machine's shell goes by
   * `environmentProblem`.
   */
  environment?: ContainerProblem;
}

/**
 * Why a command meant for a container failed for the environment, so that no agent is asked to
 * fix the code for it:
 * - `docker`: this machine has no docker executable, the configured one (`missing`) not found
 *   (`missingProgram`), so nothing ran;
 * - `image`: docker could not run a container of the image (`missing`), as when the image cannot
 *   be pulled or docker itself fails: it exited 125, and so did a probe running `:` with the very
 *   same `docker run` options (or the probe could not tell: it failed to start, was killed or
 *   stopped). A probe that exits 0 shows the image runs: the 125 is the command's own exit code,
 *   a failure of the code. The probe joins the command's network, so a command that could not
 *   join a service's container gone meanwhile is still told as `image` (the engine looks for that
 *   service's exit). A service's start command is judged without the probe (`startService`);
 * - `program`: the program the command starts first (`firstProgram`; `missing`) is not in the
 *   image: the command exited 127 and a look in the image (`command -v`) did not find it. Or the
 *   image has no /bin/sh (`missing`: `/bin/sh`), which docker answers with 127 too.
 */
export interface ContainerProblem {
  kind: ContainerProblemKind;
  missing: string;
}

/** A container of a docker image a command runs in instead of this machine's /bin/sh. */
export interface CommandContainer {
  /** The image, as docker takes it (`RepoContainer.image`). */
  image: string;
  /** The docker executable: a name looked up in PATH of the command's `env`, or a path. */
  bin: string;
  /**
   * The variables the command gets in the container, and only these besides the color switches,
   * CI and a HOME it can write to: the repo's variables, and a service's when the command has
   * one. None of this machine's environment goes in, its PATH and HOME least of all: the image
   * has its own.
   */
  env: Record<string, string>;
  /**
   * The name of a running container whose network the command's container joins
   * (`--network container:<network>`): the service a stage started in a container of the repo's
   * image. Then 127.0.0.1:P in the command's container is the service, as it is on this machine
   * through the port docker publishes, so the same ARES1_SERVICE_URL reaches it from both.
   * Unset, the container gets docker's default network. The look for a missing program in the
   * image (`missingInImage`) never joins it; the probe after a 125 (`runInContainer`) does, as it
   * runs with the command's options.
   */
  network?: string;
  /**
   * The Run's temporary directory (`runTmpDir`), or a trial's, an absolute path: mounted at its
   * own path besides the worktree, and the container's TMPDIR (`containerCommandEnv`), so that
   * what the command leaves there goes with the Run or the trial, as on this machine. The looks
   * into the image after a failure mount it too. Unset (the checks of a merge from the remote),
   * the container keeps the image's own temporary directory and mounts the worktree alone.
   */
  tmpDir?: string;
}

export interface CommandOptions {
  timeoutMs: number;
  logPath: string;
  /**
   * Environment of the command. These commands run code the agents wrote, so the engine passes
   * `prepareAgentEnv` (see `src/adapters/process.ts`): no code host credentials. With
   * `container`, the environment of the docker CLI, which needs this machine's PATH, HOME and
   * DOCKER_* variables; the command itself gets `container.env`.
   */
  env: NodeJS.ProcessEnv;
  /**
   * Values masked (`maskSecrets`) in what is kept of the command, its log and `outputTail`: the
   * values of the repo's environment variables in `env`, which the command may print.
   */
  secrets?: readonly string[];
  signal?: AbortSignal;
  /** Run the command in a container of this image instead of this machine's /bin/sh. */
  container?: CommandContainer;
}

/** The docker executable config.yaml's `bins` sets (`bins.docker`), else `docker` in PATH. */
export function dockerBin(bins: Readonly<Record<string, string>>): string {
  return bins.docker ?? 'docker';
}

/**
 * The container a repo's commands run in: its registered image (`Repo.container`) with the
 * docker executable of `bins` (`dockerBin`) and the repo's variables `vars`, reserved names left
 * out as they are of the agents' environment (`isReservedEnvName`, with the token variables
 * config.yaml names, `tokenVars`: `hostTokenEnvNames`), and the Run's temporary directory
 * `tmpDir` when given (`CommandContainer.tmpDir`), made absolute. undefined for a repo without an
 * image, whose commands run in this machine's /bin/sh.
 */
export function commandContainer(
  container: RepoContainer | null | undefined,
  bins: Readonly<Record<string, string>>,
  vars: Readonly<Record<string, string>> = {},
  tmpDir?: string,
  tokenVars: readonly string[] = [],
): CommandContainer | undefined {
  if (!container) return undefined;
  // fromEntries defines each key, so a `__proto__` that got past validation stays a variable.
  const env = Object.fromEntries(
    Object.entries(vars).filter(([name]) => !isReservedEnvName(name, tokenVars)),
  );
  return {
    image: container.image,
    bin: dockerBin(bins),
    env,
    // docker takes a relative path for the name of a volume, not a directory.
    ...(tmpDir ? { tmpDir: resolvePath(tmpDir) } : {}),
  };
}

/**
 * How a repo's commands run, as `repoCommandEnv` reads it: the same for a Run's commands and
 * service, a baseline recheck's, a trial's and the checks of the Master's merge from the remote.
 */
export interface RepoCommandEnv {
  /**
   * The agents' environment (`prepareAgentEnv`: no code host credentials) with the repo's
   * variables, which cannot undo the isolation, and the temporary directory as TMPDIR when there
   * is one: the commands' own on this machine, and a Run's agents'.
   */
  env: NodeJS.ProcessEnv;
  /**
   * With an image (`Repo.container`), the container the commands run in (`commandContainer`):
   * the repo's variables go to it, and the temporary directory, mounted and its TMPDIR there
   * too; undefined for this machine's /bin/sh with `env`.
   */
  container?: CommandContainer;
  /**
   * The environment of the process a command or service starts: `env` on this machine; with an
   * image, the docker CLI's (`dockerCliEnv`), without the repo's variables.
   */
  processEnv: NodeJS.ProcessEnv;
  /**
   * What to mask in what is kept of the commands: the values of the repo's variables and what
   * its secret files hold (`readRepoSecrets`).
   */
  secrets: string[];
  /** The repo's secret files, written into the worktree before the commands run. */
  files: RepoFiles;
}

/**
 * How the commands of `repo` run (`RepoCommandEnv`), read anew: its variables and secret files
 * as it has them now (`readRepoSecrets`), the environment agents get (`prepareAgentEnv`, which
 * empties the agents' gh config directory first, without the token variables `master` names:
 * `hostTokenEnvNames`), and with an image, its container through the docker executable of
 * `master.bins`. `tmpDir`, when given, is the commands' TMPDIR, mounted in the container: the
 * Run's, a recheck's or a trial's temporary directory, which the caller makes before any command
 * or container may use it (docker would make a missing one itself).
 */
export function repoCommandEnv(
  paths: HomePaths,
  repo: Pick<Repo, 'id' | 'container'>,
  master: Pick<MasterConfig, 'bins' | 'gitea'>,
  tmpDir?: string,
): RepoCommandEnv {
  const { vars, files, secrets } = readRepoSecrets(paths, repo.id);
  const dropEnv = hostTokenEnvNames(master);
  const env = prepareAgentEnv(paths.agentGhConfigDir, vars, {
    dropEnv,
    ...(tmpDir === undefined ? {} : { tmpDir }),
  });
  const container = commandContainer(repo.container, master.bins, vars, tmpDir, dropEnv);
  const processEnv = container ? dockerCliEnv(paths.agentGhConfigDir, dropEnv) : env;
  return { env, processEnv, secrets, files, ...(container ? { container } : {}) };
}

/**
 * The environment of the docker CLI that runs a repo's commands or service in a container of its
 * image: the agents' (no code host credentials, `agentEnv` with the gh config directory
 * `ghConfigDir`, without the token variables config.yaml names, `dropEnv`: `hostTokenEnvNames`)
 * without the repo's variables, so that none of them (a DOCKER_HOST meant for the project's own
 * tests, say) changes where or how docker runs the container. The repo's variables go to the
 * container itself.
 */
export function dockerCliEnv(
  ghConfigDir: string,
  dropEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  return agentEnv(process.env, ghConfigDir, {}, { dropEnv });
}

/**
 * The environment, values to mask and container `runCommands` takes for commands that run as
 * `commandEnv` says (`repoCommandEnv`), with a stage's service's variables (`PORT`,
 * `ARES1_SERVICE_URL`: `service.env`) over the repo's when it has one. On this machine, both in
 * `env`. In a container, the docker CLI's environment (`processEnv`), and the container gets the
 * repo's variables and the service's; a service in a container of its own (`service.container`)
 * has each command's container join its network, where 127.0.0.1 is the service's as it is here
 * through the port docker publishes: the same address reaches it.
 */
export function commandOptions(
  commandEnv: Pick<RepoCommandEnv, 'env' | 'processEnv' | 'secrets' | 'container'>,
  service?: Pick<RunningService, 'env' | 'container'> | null,
): Pick<CommandOptions, 'env' | 'secrets' | 'container'> {
  const { env, processEnv, secrets, container } = commandEnv;
  if (!container) return { env: service ? { ...env, ...service.env } : env, secrets };
  return {
    env: processEnv,
    secrets,
    container: service
      ? {
          ...container,
          env: { ...container.env, ...service.env },
          ...(service.container ? { network: service.container } : {}),
        }
      : container,
  };
}

/**
 * The variables every command gets besides its environment. NO_COLOR as well: tools using
 * tinyrainbow (vitest) treat any FORCE_COLOR, even "0", as "on".
 */
export const COMMAND_ENV = { CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' } as const;

/**
 * HOME of a command in a container: one any user can write to, since the command runs as this
 * machine's user (`--user`), whom the image does not know.
 */
export const CONTAINER_HOME = '/tmp';

/**
 * The variables every command and service in a container gets besides its own, the Master's and
 * no secret: `COMMAND_ENV`, a HOME it can write to (`CONTAINER_HOME`) and, with the Run's
 * temporary directory `tmpDir` (`CommandContainer.tmpDir`), which is mounted at its own path,
 * TMPDIR. Without it, TMPDIR is left to the image.
 */
export function containerCommandEnv(tmpDir?: string): Record<string, string> {
  return { ...COMMAND_ENV, HOME: CONTAINER_HOME, ...(tmpDir ? { TMPDIR: tmpDir } : {}) };
}

/**
 * The longest line of an env-file written, in bytes: docker reads the file a line at a time and
 * fails on a line over 64 KiB. A longer variable is passed by name (`--env NAME`) instead.
 */
const ENV_FILE_LINE_MAX = 60_000;

/** The start of the name of an env-file's directory in the system's temporary directory. */
const ENV_FILE_DIR_PREFIX = 'ares1-env-';

/** How long `docker rm -f` has to remove the container of a command killed, in ms. */
const CONTAINER_REMOVE_TIMEOUT_MS = 30_000;

/**
 * How long a probe of an image may take, in ms: the look for a program in it (`missingInImage`),
 * or whether it runs at all after a 125 (`runInContainer`).
 */
const PROBE_TIMEOUT_MS = 60_000;

/** The exit code of a probe that did not find the program it looked for (`missingInImage`). */
const PROBE_NOT_FOUND = 3;

/** The exit code of `docker run` when docker itself failed: it ran no container. */
export const DOCKER_FAILED = 125;

/** How a process run in a group of its own (`runGroup`) ended. */
interface GroupEnd {
  exitCode: number | null;
  timedOut: boolean;
  /** Killed for the timeout or `signal`. */
  killed: boolean;
  /** Why it could not be started, e.g. ENOENT. */
  error?: NodeJS.ErrnoException;
}

/**
 * Run `bin args` in `cwd` with `env`, in a process group of its own, each piece of its combined
 * output given to `onOutput`. On the timeout or `signal`, the whole group is killed, then
 * `onKilled` is called, once.
 */
function runGroup(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    onOutput: (text: string) => void;
    onKilled?: () => void;
  },
): Promise<GroupEnd> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    const onData = (chunk: Buffer) => opts.onOutput(chunk.toString('utf8'));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    let killed = false;
    const kill = () => {
      if (child.pid === undefined) return;
      const first = !killed;
      killed = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already exited
      }
      if (first) opts.onKilled?.();
    };
    // A process the shell forks while its group is being signalled (the next command of
    // `a && b`) can miss the signal and live on in the group, holding the output open, so that
    // the command would not end until it does: signal the group again once the shell is gone,
    // when it was killed and the group still has a member. No id is reused while its group has
    // members, so the signal reaches that group only. Should the last member end between the
    // check and the signal, an unrelated group would get it only if the id were handed to a new
    // group leader in that instant, which takes the system going through every other id first.
    child.on('exit', () => {
      if (killed && child.pid !== undefined && groupAlive(child.pid)) kill();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });

    // A process that could not be started is told of with 'error', then 'close'.
    let ended = false;
    const finish = (exitCode: number | null, error?: NodeJS.ErrnoException) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      resolve({ exitCode, timedOut, killed, ...(error ? { error } : {}) });
    };
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

/** What is kept of a command's output as it runs: its log, `secrets` masked, and its end. */
function commandOutput(command: string, opts: CommandOptions) {
  const secrets = opts.secrets ?? [];
  mkdirSync(dirname(opts.logPath), { recursive: true });
  appendFileSync(opts.logPath, `\n$ ${maskSecrets(command, secrets)}\n`);
  const log = secretStream(secrets);
  const started = Date.now();
  let output = '';
  return {
    write(text: string) {
      output = (output + text).slice(-64_000);
      const masked = log.write(text);
      if (masked) appendFileSync(opts.logPath, masked);
    },
    /**
     * A line of the log alone, not of the output: something the Master did about the command,
     * before the exit line (`end`), which starts a line of its own.
     */
    note(text: string) {
      appendFileSync(opts.logPath, `${log.flush()}\n[${maskSecrets(text, secrets)}]`);
    },
    /** Ends the log with the exit line; the result, its output's end masked. */
    end(exitCode: number | null, timedOut: boolean): CommandResult {
      appendFileSync(
        opts.logPath,
        `${log.flush()}\n[exit ${exitCode}${timedOut ? ', timeout' : ''}]\n`,
      );
      return {
        command,
        passed: exitCode === 0 && !timedOut,
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        // Masked before it is cut: the cut never leaves part of a value.
        outputTail: tail(maskSecrets(output, secrets), 4000),
      };
    },
  };
}

/**
 * Run one shell command in `cwd`; output is appended to `logPath`. The log and `outputTail` have
 * `secrets` masked before they are written or returned, a value cut between two pieces of the
 * output too (`secretStream`). With `container`, the command runs in a container of its image
 * (`runInContainer`); else in this machine's /bin/sh, with `env`.
 */
export async function runCommand(
  command: string,
  cwd: string,
  opts: CommandOptions,
): Promise<CommandResult> {
  if (opts.container) return runInContainer(command, cwd, opts, opts.container);
  const output = commandOutput(command, opts);
  const ran = await runGroup(
    '/bin/sh',
    ['-c', command],
    cwd,
    { ...opts.env, ...COMMAND_ENV },
    {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onOutput: output.write,
    },
  );
  if (ran.error) output.write(`\n${ran.error.message}`);
  return output.end(ran.exitCode, ran.timedOut);
}

/**
 * Run `command` in a container of `container.image` instead of this machine's shell:
 * `docker run --rm --init --name ares1-<id> --user <uid>:<gid> -v <cwd>:<cwd>
 * [-v <tmpDir>:<tmpDir>] -w <cwd> [--network container:<network>] --env-file <file> <image>
 * /bin/sh -c <command>`, the network only with `container.network`. Only `cwd` is mounted, at its
 * own path, and the Run's temporary directory with `container.tmpDir`. The
 * docker CLI runs with `opts.env`, in a process group of its own; the command gets
 * `container.env` and the variables every command in a container gets (`containerCommandEnv`:
 * `COMMAND_ENV`, HOME, TMPDIR with `container.tmpDir`), through an
 * env-file of a directory of its own in the system's temporary directory, never the mounted one,
 * removed once the command is over: no value is on docker's command line, where any user of the
 * machine could read it. A value an env-file line cannot hold (a line break) is passed by name
 * (`--env NAME`), from the docker CLI's environment. On the timeout or `signal`, the docker CLI
 * is killed, which leaves its container running, so the container is removed (`docker rm -f`)
 * before the result is given: nothing writes in `cwd` once the caller has it back. A failure for
 * the environment is told in `environment` (`ContainerProblem`). A 125, docker's exit code when
 * it failed itself as well as any the command may exit with, is looked into with a probe: the
 * same `docker run`, image, mounts, working directory, network and env-file, running `:`, its
 * output kept out of the command's (a line of the log says how it ended), within the command's
 * timeout and `PROBE_TIMEOUT_MS` and ending with `signal`; the env-file goes once it is over.
 */
async function runInContainer(
  command: string,
  cwd: string,
  opts: CommandOptions,
  container: CommandContainer,
): Promise<CommandResult> {
  const output = commandOutput(command, opts);
  const result = (
    exitCode: number | null,
    timedOut: boolean,
    environment?: ContainerProblem,
  ): CommandResult => ({
    ...output.end(exitCode, timedOut),
    image: container.image,
    ...(environment ? { environment } : {}),
  });
  if (missingProgram(container.bin, opts.env) !== null) {
    output.write(dockerMissingText(container));
    return result(null, false, { kind: 'docker', missing: container.bin });
  }

  let envFile: EnvFile;
  try {
    envFile = writeEnvFile({ ...container.env, ...containerCommandEnv(container.tmpDir) });
  } catch (err) {
    output.write(`\n${(err as Error).message}`);
    return result(null, false);
  }
  const dockerEnv = { ...opts.env, ...envFile.byName };
  const run = (script: string, timeoutMs: number, onOutput: (text: string) => void) =>
    dockerRun(container, script, cwd, dockerEnv, {
      timeoutMs,
      signal: opts.signal,
      onOutput,
      envArgs: envFile.args,
    });
  let ran: GroupEnd;
  // After a 125, how `:` ended with the same options: whether docker can run them at all.
  let probe: GroupEnd | undefined;
  try {
    ran = await run(command, opts.timeoutMs, output.write);
    if (!ran.error && !ran.killed && ran.exitCode === DOCKER_FAILED && !opts.signal?.aborted) {
      probe = await run(':', Math.min(PROBE_TIMEOUT_MS, opts.timeoutMs), () => {});
    }
  } finally {
    // Only once the probe is over: it reads the same env-file.
    rmSync(envFile.dir, { recursive: true, force: true });
  }

  if (ran.error) {
    const code = ran.error.code;
    if ((code === 'ENOENT' || code === 'EACCES') && missingProgram(container.bin, opts.env)) {
      output.write(dockerMissingText(container));
      return result(null, false, { kind: 'docker', missing: container.bin });
    }
    output.write(`\n${ran.error.message}`);
    return result(null, false);
  }
  if (ran.killed) return result(ran.exitCode, ran.timedOut);
  if (ran.exitCode === DOCKER_FAILED) {
    if (probe) output.note(`probe: ':' with the same docker run options, ${groupEndText(probe)}`);
    const imageRuns = probe !== undefined && !probe.error && !probe.killed && probe.exitCode === 0;
    if (imageRuns) return result(ran.exitCode, false);
    return result(ran.exitCode, false, { kind: 'image', missing: container.image });
  }
  if (ran.exitCode === COMMAND_NOT_FOUND && !opts.signal?.aborted) {
    const missing = await missingInImage(container, command, cwd, {
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
    return result(ran.exitCode, false, missing ? { kind: 'program', missing } : undefined);
  }
  return result(ran.exitCode, false);
}

/** How a process run by `runGroup` ended, for a line of a log. */
function groupEndText(end: GroupEnd): string {
  if (end.error) return `error: ${end.error.message}`;
  if (end.timedOut) return 'timeout';
  if (end.killed) return 'stopped';
  return `exit ${end.exitCode}`;
}

/** Why there is no running a command in a container without docker, and what to do. */
export function dockerMissingText(container: Pick<CommandContainer, 'bin' | 'image'>): string {
  return t({
    zh: `找不到 docker（${container.bin}）：这个仓库登记了镜像 ${container.image}，命令要在它的容器里执行，本机需要装好 docker，或者在 config.yaml 的 bins.docker 写明 docker 的路径。\n`,
    en: `docker (${container.bin}) was not found: this repo registered the image ${container.image}, so its commands run in containers of it, which needs docker installed on this machine, or its path set as bins.docker in config.yaml.\n`,
  });
}

/** An env-file written for a container (`writeEnvFile`). */
export interface EnvFile {
  /** The directory holding it, removed with it. */
  dir: string;
  /** docker's arguments taking the variables: the file's, and those passed by name. */
  args: string[];
  /** The variables passed by name (`--env NAME`): the docker CLI's environment gives them. */
  byName: Record<string, string>;
}

/**
 * Writes `vars` into an env-file, mode 0600, in a directory of its own made for it (0700) in
 * the system's temporary directory, one `NAME=value` a line. docker reads each line as it is,
 * up to its line break, so a value with one (or a line longer than docker reads) goes by name
 * instead, its value in the docker CLI's environment. A name that is not a variable's (validated
 * long before) is left out, as it could not be one line of the file.
 */
export function writeEnvFile(vars: Readonly<Record<string, string>>): EnvFile {
  const lines: string[] = [];
  const byName: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) {
    if (!isEnvName(name)) continue;
    const line = `${name}=${value}`;
    if (/[\r\n]/.test(value) || Buffer.byteLength(line) > ENV_FILE_LINE_MAX) {
      Object.defineProperty(byName, name, { value, enumerable: true });
    } else {
      lines.push(line);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), ENV_FILE_DIR_PREFIX));
  const file = join(dir, 'env');
  try {
    writeFileSync(file, lines.length > 0 ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const args = ['--env-file', file, ...Object.keys(byName).flatMap((name) => ['--env', name])];
  return { dir, args, byName };
}

/** How old a directory of an env-file (`writeEnvFile`) is when `sweepEnvFileDirs` removes it. */
export const ENV_FILE_DIR_MAX_AGE_MS = 24 * 3_600_000;

/**
 * Removes the directories of env-files (`writeEnvFile`) left in `root`, the system's temporary
 * directory, and returns their paths: the entries named `ares1-env-*` that are directories
 * themselves (`lstat`: a symbolic link is left, and so is what it points to), that belong to this
 * machine's user (when the platform has user ids) and were last modified over `maxAgeMs` before
 * `now`. An entry that cannot be looked at or removed is skipped; only failing to list `root`
 * throws.
 *
 * docker reads an env-file only when it starts the container, and each command and service
 * removes its own once it is over (a command after the probe of a 125, which reads it again,
 * within the command's timeout, 20 minutes by default). So one still there a day later was left by
 * a Master that did not stop as it should (killed, or the machine lost power), or is another
 * Master's of the same user (a dev one beside the stable one, say) whose docker read it long ago:
 * neither is read again, and the variables' values it holds should not stay on the disk.
 */
export async function sweepEnvFileDirs(
  opts: { root?: string; now?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const root = opts.root ?? tmpdir();
  const before = (opts.now ?? Date.now()) - (opts.maxAgeMs ?? ENV_FILE_DIR_MAX_AGE_MS);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const removed: string[] = [];
  // Read a batch at a time rather than whole: a temporary directory can hold millions of entries.
  for await (const entry of await opendir(root, { bufferSize: 1024 })) {
    if (!entry.name.startsWith(ENV_FILE_DIR_PREFIX)) continue;
    const path = join(root, entry.name);
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory()) continue;
      if (uid !== null && stat.uid !== uid) continue;
      if (stat.mtimeMs >= before) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // Gone meanwhile, or not this user's to look into or remove: the next sweep sees it again.
    }
  }
  return removed;
}

/** docker's `--user` for this machine's user, so that files the container writes are theirs. */
export function userArgs(): string[] {
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return [];
  return ['--user', `${process.getuid()}:${process.getgid()}`];
}

/**
 * `docker run`'s arguments up to the image, which they end with; what the container runs goes
 * after. A container removed once it ends (`--rm`), with an init process that reaps its children
 * and passes signals on (`--init`), named `name`, with `labels` (`--label name=value`), run as
 * this machine's user (`userArgs`), `mount` mounted at its own path, and so is the Run's temporary
 * directory `tmpDir` when it is given (`CommandContainer.tmpDir`; `envArgs` then name it TMPDIR),
 * in `workdir`, on the network of the container `network` when it is given (`--network
 * container:<network>`), its port `port` published on the same port of 127.0.0.1 only when it is
 * given, its variables given by `envArgs`. The Master's commands (`runCommand`), its services
 * (`startService`) and the agents' `ares1-run` (`src/verify/run-script.ts`) run their containers
 * alike.
 */
export function dockerRunArgs(opts: {
  name: string;
  mount: string;
  workdir: string;
  envArgs: readonly string[];
  image: string;
  labels?: Readonly<Record<string, string>>;
  tmpDir?: string;
  network?: string;
  port?: number;
}): string[] {
  return [
    'run',
    '--rm',
    '--init',
    '--name',
    opts.name,
    ...Object.entries(opts.labels ?? {}).flatMap(([name, value]) => [
      '--label',
      `${name}=${value}`,
    ]),
    ...userArgs(),
    '-v',
    `${opts.mount}:${opts.mount}`,
    ...(opts.tmpDir ? ['-v', `${opts.tmpDir}:${opts.tmpDir}`] : []),
    '-w',
    opts.workdir,
    ...(opts.network ? ['--network', `container:${opts.network}`] : []),
    ...(opts.port !== undefined ? ['-p', `127.0.0.1:${opts.port}:${opts.port}`] : []),
    ...opts.envArgs,
    opts.image,
  ];
}

/**
 * `docker run` of `script` in a container of `container.image` named `ares1-<id>`, `cwd`
 * mounted at its own path and the working directory, `container.tmpDir` mounted at its own path
 * too when it is set, with `envArgs`, on the network of the container `container.network` when it
 * is set; the docker CLI with `env`, in a process group of its own. When it is killed (the
 * timeout, `signal`), the container is removed by name (`removeContainer`) before this returns.
 */
async function dockerRun(
  container: Pick<CommandContainer, 'image' | 'bin' | 'network' | 'tmpDir'>,
  script: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    onOutput: (text: string) => void;
    envArgs?: readonly string[];
  },
): Promise<GroupEnd> {
  const name = newId('ares1');
  const dir = resolvePath(cwd);
  const args = [
    ...dockerRunArgs({
      name,
      mount: dir,
      workdir: dir,
      envArgs: opts.envArgs ?? [],
      image: container.image,
      tmpDir: container.tmpDir,
      network: container.network,
    }),
    '/bin/sh',
    '-c',
    script,
  ];
  let removed: Promise<void> | undefined;
  const ran = await runGroup(container.bin, args, cwd, env, {
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    onOutput: opts.onOutput,
    onKilled: () => {
      removed = removeContainer(container.bin, name, cwd, env);
    },
  });
  await removed;
  return ran;
}

/**
 * `docker rm -f <name>`: removes the container a killed docker CLI left running, with a timeout
 * of its own. Whether it was there to remove is not told.
 */
export async function removeContainer(
  bin: string,
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await runGroup(bin, ['rm', '-f', name], cwd, env, {
    timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    onOutput: () => {},
  });
}

/**
 * Removes (`docker rm -f`) every container, running or not, whose name has `part` in it
 * (`docker ps -a --filter name=<part>`, which matches anywhere in the name), through the docker
 * executable `bin` with `env`; each docker call with a timeout of its own. Whether there were
 * any, or docker could be reached at all, is not told: there is nothing to do about either.
 */
export async function removeContainersNamed(
  bin: string,
  part: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Any directory that is there will do: nothing is run in it.
  const cwd = tmpdir();
  let listed = '';
  const ps = await runGroup(bin, ['ps', '-aq', '--filter', `name=${part}`], cwd, env, {
    timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    onOutput: (text) => {
      listed += text;
    },
  });
  if (ps.error || ps.exitCode !== 0) return;
  // Container ids only: a warning docker printed on stderr is no container.
  const ids = listed.split(/\s+/).filter((word) => /^[0-9a-f]{12,64}$/.test(word));
  if (ids.length === 0) return;
  await runGroup(bin, ['rm', '-f', ...ids], cwd, env, {
    timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    onOutput: () => {},
  });
}

/** `word` quoted for /bin/sh, whatever it holds. */
function shellWord(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * What a command that exited 127 in a container did not find there, looked for in a container
 * of the same image: the program it starts first (`firstProgram`), when `command -v` does not
 * find it, or /bin/sh, when the image has none (docker exits 127 for the probe too). null when
 * both are there (the 127 came from inside the program, which the code can fix), when the
 * program cannot be told or is a relative path (a file of the worktree: the code's), or when the
 * probe could not tell. The probe's container gets none of the command's variables and joins no
 * other container's network (`container.network`): it only looks at the image. It mounts what the
 * command's does, the Run's temporary directory (`container.tmpDir`) too. `opts.env` is the
 * docker CLI's environment; the probe takes `opts.timeoutMs` at most and ends with `opts.signal`.
 */
export async function missingInImage(
  container: Pick<CommandContainer, 'image' | 'bin' | 'tmpDir'>,
  command: string,
  cwd: string,
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<string | null> {
  const first = firstProgram(command);
  const program = first && !(first.includes('/') && !isAbsolute(first)) ? first : null;
  const script = program
    ? `command -v ${shellWord(program)} >/dev/null || exit ${PROBE_NOT_FOUND}`
    : ':';
  const image = { image: container.image, bin: container.bin, tmpDir: container.tmpDir };
  const probe = await dockerRun(image, script, cwd, opts.env, {
    timeoutMs: Math.min(PROBE_TIMEOUT_MS, opts.timeoutMs),
    signal: opts.signal,
    onOutput: () => {},
  });
  if (probe.error || probe.killed) return null;
  if (probe.exitCode === COMMAND_NOT_FOUND) return '/bin/sh';
  if (program && probe.exitCode === PROBE_NOT_FOUND) return program;
  return null;
}

/**
 * Run commands in order, stopping at the first failure. `onResult` is told of each result as soon
 * as its command ends, e.g. to show progress. With `opts.container`, each command runs in a
 * container of its own (`runCommand`).
 */
export async function runCommands(
  commands: readonly string[],
  cwd: string,
  opts: CommandOptions,
  onResult?: (result: CommandResult) => void,
): Promise<CommandResult[]> {
  const results: CommandResult[] = [];
  for (const command of commands) {
    if (opts.signal?.aborted) break;
    const result = await runCommand(command, cwd, opts);
    results.push(result);
    onResult?.(result);
    if (!result.passed) break;
  }
  return results;
}

/**
 * A failed command and the end of its output, as agents and the dashboard read it: the line
 * before the output fence always ends in 「输出末尾：」 / "output:".
 */
export function formatCommandFailure(
  result: CommandResult,
  kind: 'verify' | 'setup' = 'verify',
): string {
  const why = result.timedOut
    ? t({ zh: '超时', en: 'timed out' })
    : t({ zh: `退出码 ${result.exitCode}`, en: `exit code ${result.exitCode}` });
  const output = `\n\`\`\`\n${result.outputTail}\n\`\`\``;
  if (kind === 'setup') {
    return t({
      zh: `准备命令 \`${result.command}\` 失败（${why}）。输出末尾：${output}`,
      en: `Setup command \`${result.command}\` failed (${why}). End of the output:${output}`,
    });
  }
  return t({
    zh: `检查命令 \`${result.command}\` 未通过（${why}）。输出末尾：${output}`,
    en: `Verify command \`${result.command}\` failed (${why}). End of the output:${output}`,
  });
}

/** The exit code of a shell that could not find the command it was to run. */
export const COMMAND_NOT_FOUND = 127;

/**
 * Words the shell runs itself, without looking in PATH: a 127 after one of them came from a later
 * command, which cannot be told from here.
 */
const SHELL_WORDS = new Set([
  '.',
  ':',
  '[',
  '!',
  '{',
  'alias',
  'break',
  'case',
  'cd',
  'continue',
  'echo',
  'eval',
  'exit',
  'export',
  'false',
  'for',
  'if',
  'printf',
  'read',
  'readonly',
  'return',
  'set',
  'shift',
  'source',
  'test',
  'trap',
  'true',
  'type',
  'ulimit',
  'umask',
  'unset',
  'until',
  'wait',
  'while',
]);

/** Commands that run the command after them (and their options), e.g. `env FOO=1 npm test`. */
const WRAPPERS = new Set(['command', 'env', 'exec', 'nice', 'nohup', 'time']);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The program a shell command line starts first: its first word, past `VAR=value` assignments
 * and wrappers such as `env` or `exec`, in the first of the commands joined by `&&`, `||`, `;`,
 * `|` or a line break. Null when that cannot be told without running the shell: a word the shell
 * runs itself (`cd`, `if`, a subshell), or one built from expansions or quotes it would rewrite.
 */
export function firstProgram(command: string): string | null {
  const first = command.trim().split(/&&|\|\||[;|&\n()]/)[0] ?? '';
  const words = first.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length) {
    const word = words[i] as string;
    if (ASSIGNMENT.test(word)) {
      i++;
      continue;
    }
    if (WRAPPERS.has(word)) {
      i++;
      // The wrapper's own options, e.g. `nice -n 5`, `env -i`; a number after an option too.
      while (i < words.length && /^-|^\d+$/.test(words[i] as string)) i++;
      continue;
    }
    break;
  }
  let word = words[i];
  if (!word) return null;
  const quoted = /^(['"])(.*)\1$/.exec(word);
  if (quoted) word = quoted[2] as string;
  if (!word || /[$`'"\\*?[\]{}~<>]/.test(word) || SHELL_WORDS.has(word)) return null;
  return word;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where `name` is found in PATH as the shell looks it up; null when it is not. */
export function findInPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const path = join(dir, name);
    if (isExecutableFile(path)) return path;
  }
  return null;
}

/**
 * The interpreter a script's `#!` line names: the program `/usr/bin/env` is to find (`node` for
 * `#!/usr/bin/env node`), or the interpreter's path; null for a file without one.
 */
function interpreterOf(path: string): string | null {
  let head = '';
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(256);
      head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  if (!head.startsWith('#!')) return null;
  const [interpreter, ...args] = (head.slice(2).split('\n')[0] ?? '').trim().split(/\s+/);
  if (!interpreter) return null;
  if (interpreter.endsWith('/env')) {
    return args.find((arg) => !arg.startsWith('-') && !ASSIGNMENT.test(arg)) ?? null;
  }
  return interpreter;
}

/**
 * What of `program` cannot be found with `env`, or null when it can: the program itself (a name
 * not in PATH, or an absolute path that is not an executable file), or the interpreter its `#!`
 * line names (npm's `#!/usr/bin/env node` with no node in PATH).
 */
export function missingProgram(program: string, env: NodeJS.ProcessEnv): string | null {
  const path = isAbsolute(program) ? program : findInPath(program, env);
  if (!path || !isExecutableFile(path)) return program;
  const interpreter = interpreterOf(path);
  if (!interpreter) return null;
  if (isAbsolute(interpreter)) return isExecutableFile(interpreter) ? null : interpreter;
  return findInPath(interpreter, env) ? null : interpreter;
}

/**
 * Whether a failed command failed for the environment rather than for the code: the shell could
 * not find the program the command starts first (exit code 127), looked up in PATH of `env`, the
 * environment the command ran with. Returns the program not found, e.g. `npm`, or its missing
 * interpreter, e.g. `node`; null otherwise. A 127 while that program is there came from inside
 * it, e.g. an npm script calling a tool the repo does not install, which the code can fix. A
 * relative path (`./scripts/check.sh`, `node_modules/.bin/vitest`) names a file of the worktree,
 * which is the code's as well. The output's wording is not read: it differs between shells and
 * languages. A command meant for a container (`CommandResult.image`) is judged by what was found
 * as it ran (`CommandResult.environment`): this machine's PATH has nothing to do with the image's.
 * Its `missing` then names the docker executable, the image or the program not found in it.
 */
export function environmentProblem(result: CommandResult, env: NodeJS.ProcessEnv): string | null {
  if (result.image !== undefined) return result.environment?.missing ?? null;
  if (result.passed || result.timedOut || result.exitCode !== COMMAND_NOT_FOUND) return null;
  return commandMissing(result.command, env);
}

/**
 * What of the program a command line starts first (`firstProgram`) cannot be found with `env`
 * (`missingProgram`), without running the command; null when it is found, or when it cannot be
 * told without running the shell. A relative path names a file of the worktree, which is the
 * code's, so it is never the environment's fault.
 */
export function commandMissing(command: string, env: NodeJS.ProcessEnv): string | null {
  const program = firstProgram(command);
  if (!program || (program.includes('/') && !isAbsolute(program))) return null;
  return missingProgram(program, env);
}

/**
 * The first of `commands` that could not run with `env` for want of a program (`commandMissing`),
 * with that program; null when every one finds what it starts. With `container`, the commands
 * run in its image, which this machine's PATH says nothing about: only the docker executable is
 * looked for (`missingProgram` of `container.bin`), and when it is not found, the first command
 * is the one that cannot run, `missing` the executable, told as a command run would tell it
 * (`environment`, of kind `docker`).
 */
export function firstMissingCommand(
  commands: readonly string[],
  env: NodeJS.ProcessEnv,
  container?: Pick<CommandContainer, 'bin'>,
): { command: string; missing: string; environment?: ContainerProblem } | null {
  if (container) {
    const [first] = commands;
    if (first === undefined || missingProgram(container.bin, env) === null) return null;
    const missing = container.bin;
    return { command: first, missing, environment: { kind: 'docker', missing } };
  }
  for (const command of commands) {
    const missing = commandMissing(command, env);
    if (missing) return { command, missing };
  }
  return null;
}
