/**
 * `ares1-run`: how the agents of a Run whose repo registered an image (`Repo.container`) run the
 * project's commands in a container of it, as the Master runs the Run's setup and verify commands
 * there (`runCommand` with a container). Only the agents that work on the code or check it get it,
 * first in their PATH (`prepareAgentEnv`'s `binDir`): coding, review and acceptance; not the
 * assessment, the plan or the scout, nor any agent of a repo without an image.
 *
 * Each Run gets a directory of its own under the data directory, apart from its worktree, so that
 * neither file can go into a commit: `bin/ares1-run`, alone in the directory put in PATH, and the
 * env-file `env`. They are written anew before each such agent starts, and removed once it ends
 * together with every container the script started (`removeContainersNamed`), so that none is left
 * writing in the worktree. Neither file holds a value of the repo's variables, nor any credential:
 * the env-file only names the variables, and docker takes their values from the environment the
 * script runs in, the agent's, which has them (`prepareAgentEnv`). The values it holds are the
 * Master's: the switches every command in a container gets, its HOME, and its TMPDIR, the Run's
 * temporary directory, which the containers mount at its own path as the Master's commands do.
 *
 * The script leaves a mark beside them (`RunScript.marker`) before it starts any container, so that
 * docker is asked for the Run's containers only after the agents that ran it, not after every one:
 * a docker that hangs then holds up none of the others.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isEnvName, isReservedEnvName } from '../config/flow.js';
import { containerCommandEnv, dockerRunArgs, findInPath } from './commands.js';

/** The command an agent runs the project's commands with. */
export const RUN_SCRIPT_NAME = 'ares1-run';

/** The mark `ares1-run` leaves in the Run's directory before it starts a container. */
const MARKER_NAME = 'used';

/** The variables a service gives the stage it runs for (`ServiceEnv`), passed on by name. */
const SERVICE_NAMES = ['PORT', 'ARES1_SERVICE_URL'] as const;

export interface RunScriptOptions {
  /** The Run's directory for the script and its env-file (`runScriptDir`), made anew. */
  dir: string;
  runId: string;
  /** The Run's worktree: mounted in the container at its own path. */
  workdir: string;
  /** The repo's image (`RepoContainer.image`). */
  image: string;
  /** The docker executable (`dockerBin`): a name, looked up in PATH of `env`, or a path. */
  bin: string;
  /** The names of the repo's variables, which the agent's environment has. Never their values. */
  names: readonly string[];
  /**
   * The token variables config.yaml names (`hostTokenEnvNames`): left out of the env-file like
   * reserved names, as the agent's environment leaves them out.
   */
  tokenVars?: readonly string[];
  /** Whether the agent has a service's `PORT` and `ARES1_SERVICE_URL`, which go in as well. */
  service: boolean;
  /**
   * The name of the container the stage's service runs in, when it does: the script's containers
   * join its network (`--network container:<name>`), as a command stage's commands do, so that
   * `ARES1_SERVICE_URL` (`http://127.0.0.1:<port>`) reaches the service from them as from this
   * machine. Should the service end meanwhile, its container goes with it (`--rm`), and the
   * script's `docker run` then exits 125, there being no network left to join.
   */
  network?: string;
  /**
   * The Run's temporary directory (`runTmpDir`): the script's containers mount it at its own path
   * and get it as TMPDIR, as the Master's commands of the Run do (`CommandContainer.tmpDir`).
   * Unset, they mount the worktree alone and keep the image's temporary directory.
   */
  tmpDir?: string;
  /** Where a docker executable given by name is looked up: the Master's environment. */
  env: NodeJS.ProcessEnv;
}

/** `ares1-run` as written for an agent of a Run (`writeRunScript`). */
export interface RunScript {
  /** The Run's directory holding all of it, removed with it (`removeRunScript`). */
  dir: string;
  /** The directory holding the script alone, to put first in the agent's PATH. */
  binDir: string;
  /** The script. */
  path: string;
  /** The env-file it hands docker. */
  envFile: string;
  /** The docker executable it runs: an absolute path when the name was found in PATH. */
  bin: string;
  /** What the names of its containers start with (`runContainerPrefix`). */
  prefix: string;
  /**
   * The file the script makes in `dir` before it starts a container, and fails without: whether
   * it is there tells whether the agent may have left a container of the Run (`runScriptUsed`).
   * Written anew with the script, so it says so of the agent the script was written for alone.
   */
  marker: string;
}

/** The Run's directory for `ares1-run` under `root` (`HomePaths.agentRunDir`). */
export function runScriptDir(root: string, runId: string): string {
  return join(root, runId);
}

/** Whether `ares1-run` written in `dir` (`RunScript.dir`) started a container, or was about to. */
export function runScriptUsed(dir: string): boolean {
  return existsSync(join(dir, MARKER_NAME));
}

/**
 * The ids of the Runs whose `ares1-run` under `root` (`HomePaths.agentRunDir`) started a container,
 * or was about to (`runScriptUsed`): what a Master that stopped without removing them left, whose
 * containers may be left too. None when `root` is not there.
 */
export function usedRunScripts(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries.filter((runId) => runScriptUsed(runScriptDir(root, runId))).sort();
}

/**
 * What the names of the containers `ares1-run` starts for the Run's agents begin with: `ares1-`,
 * as those of the Master's own commands, and the Run's id, by which they are removed once its
 * agent ends. Only what docker takes in a name is kept of the id.
 */
export function runContainerPrefix(runId: string): string {
  return `ares1-${runId.replace(/[^A-Za-z0-9_.-]/g, '-')}-`;
}

/**
 * Whether the docker CLI reads the variable `name` to know where or how to run containers
 * (DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, ...). A repo's variable of that kind is meant for
 * the project's own use of docker: `ares1-run` keeps it from the docker CLI, as the Master keeps
 * the repo's variables from the docker CLI of its own commands.
 */
export function isDockerCliVar(name: string): boolean {
  return name.startsWith('DOCKER_');
}

/**
 * The env-file of `ares1-run`: the repo's variables by name alone, which docker takes from the
 * environment it runs in (a variable not there is left out), reserved names (with the token
 * variables config.yaml names, `tokenVars`) and docker's own (`isDockerCliVar`) left out; a
 * service's `PORT` and `ARES1_SERVICE_URL` by name as well when there is one; and with their
 * values, the variables every command gets in a container, which are the Master's and no secret
 * (`containerCommandEnv`): `CI`, the color switches, `HOME`, and `TMPDIR` with the Run's
 * temporary directory `tmpDir`, a path without line breaks (`writeRunScript` leaves out one that
 * has any).
 */
export function runEnvFileText(
  names: readonly string[],
  service: boolean,
  tmpDir?: string,
  tokenVars: readonly string[] = [],
): string {
  const repo = [...new Set(names)]
    .filter(
      (name) => isEnvName(name) && !isReservedEnvName(name, tokenVars) && !isDockerCliVar(name),
    )
    .sort();
  const lines = [
    ...repo,
    ...(service ? SERVICE_NAMES : []),
    ...Object.entries(containerCommandEnv(tmpDir)).map(([k, v]) => `${k}=${v}`),
  ];
  return `${lines.join('\n')}\n`;
}

/** `word` as one word of /bin/sh: as it is when nothing in it is special, else quoted. */
function shellWord(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Stand-ins in `dockerRunArgs` for what the script works out as it runs. */
const NAME_ARG = '\0name';
const WORKDIR_ARG = '\0workdir';

/**
 * The text of `ares1-run`. Given one argument it runs it as a command line, with `/bin/sh -c` in
 * the container as the Master's commands run; given more, it runs them as a program and its
 * arguments. The container is started as the Master's are (`dockerRunArgs`), the worktree
 * (`workdir`) mounted at its own path, the Run's temporary directory `tmpDir` too when it is given
 * (the env-file names it TMPDIR), in the directory the script is called from when that is in
 * the worktree (`realWorkdir` is its path with links resolved, which the shell's `pwd -P` gives),
 * else in the worktree's root, and named `prefix`, the script's pid and the time, on the network
 * of the service's container `network` when it is given (`RunScriptOptions.network`). docker runs
 * as `bin`, without the repo's variables `unset` (`isDockerCliVar`), and in its place (`exec`), so
 * that a signal to the script reaches docker, which passes it on to the container. Before that it
 * makes the file `marker` (`RunScript.marker`), and when it cannot, says so and exits 1 without
 * starting docker: there is never a container of the script's without the mark.
 */
export function runScriptText(opts: {
  runId: string;
  workdir: string;
  realWorkdir: string;
  bin: string;
  image: string;
  envFile: string;
  prefix: string;
  marker: string;
  unset: readonly string[];
  network?: string;
  tmpDir?: string;
}): string {
  const docker = dockerRunArgs({
    name: NAME_ARG,
    mount: opts.workdir,
    workdir: WORKDIR_ARG,
    envArgs: ['--env-file', opts.envFile],
    image: opts.image,
    tmpDir: opts.tmpDir,
    network: opts.network,
  }).map((arg) =>
    arg === NAME_ARG ? '"$name"' : arg === WORKDIR_ARG ? '"$workdir"' : shellWord(arg),
  );
  const unset = opts.unset.filter(isEnvName);
  return [
    '#!/bin/sh',
    `# ${RUN_SCRIPT_NAME}: written by Ares.1 for the agents of Run ${opts.runId.replace(/\s/g, ' ')}, removed once each ends.`,
    "# Runs a command of the project in a container of the repo's image, as the Master runs its",
    "# checks: the worktree (and the Run's temporary directory, its TMPDIR) mounted at its own path,",
    "# as this machine's user, with the variables the env-file names, whose values docker takes from",
    '# this environment: none is written here.',
    `#   ${RUN_SCRIPT_NAME} '<command line>'            runs it with /bin/sh -c`,
    `#   ${RUN_SCRIPT_NAME} <program> [<argument>...]   runs the program with the arguments`,
    'if [ "$#" -eq 0 ]; then',
    `  echo "usage: ${RUN_SCRIPT_NAME} '<command line>' | ${RUN_SCRIPT_NAME} <program> [<argument>...]" >&2`,
    '  exit 2',
    'fi',
    `root=${shellWord(opts.workdir)}`,
    `real=${shellWord(opts.realWorkdir)}`,
    '# Where it is called from when that is in the worktree, else the worktree itself.',
    'here=$(pwd -P 2>/dev/null) || here=',
    'case "$here/" in',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's expansion, not JavaScript's.
    '  "$real"/*) workdir=$root${here#"$real"} ;;',
    '  *) workdir=$root ;;',
    'esac',
    'if [ "$#" -eq 1 ]; then',
    '  set -- /bin/sh -c "$1"',
    'else',
    `  set -- /bin/sh -c 'exec "$@"' ${RUN_SCRIPT_NAME} "$@"`,
    'fi',
    ...(unset.length > 0
      ? [
          "# The repo's variables for docker itself: they would change where or how it runs the",
          '# container, so they stay out of docker, and of the container.',
          `unset ${unset.join(' ')}`,
        ]
      : []),
    `name=${shellWord(opts.prefix)}$$-$(date +%s)`,
    '# The mark that a container of the Run may be left once the agent ends, by which Ares.1 knows',
    '# to look for it then: no container without it. `true`, not `:`, whose failed redirection',
    '# would end the shell before it could say why.',
    `marker=${shellWord(opts.marker)}`,
    'if ! true > "$marker"; then',
    `  echo "${RUN_SCRIPT_NAME}: could not write $marker, which Ares.1 looks for to remove this Run's containers once the agent ends; no container was started" >&2`,
    '  exit 1',
    'fi',
    `exec ${shellWord(opts.bin)} ${docker.join(' ')} "$@"`,
    '',
  ].join('\n');
}

/**
 * Writes `ares1-run` for an agent of the Run into its directory (`opts.dir`), made anew and
 * readable by this machine's user alone: the script in `bin/` (0700), its env-file beside it
 * (0600; `runEnvFileText`). A docker executable given by name is written as the path PATH of
 * `opts.env` finds, or as the name when it finds none, for the agent's PATH to find. The Run's
 * temporary directory (`opts.tmpDir`) is made absolute; one with a line break, which no line of
 * the env-file could hold, is left out: the containers then keep the image's.
 */
export function writeRunScript(opts: RunScriptOptions): RunScript {
  const { dir } = opts;
  rmSync(dir, { recursive: true, force: true });
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const workdir = resolve(opts.workdir);
  let realWorkdir = workdir;
  try {
    realWorkdir = realpathSync(workdir);
  } catch {
    // Not there (any more): the script then runs everything in the worktree's root.
  }
  const bin = opts.bin.includes('/') ? opts.bin : (findInPath(opts.bin, opts.env) ?? opts.bin);
  const prefix = runContainerPrefix(opts.runId);
  const tmpDir = opts.tmpDir && !/[\r\n]/.test(opts.tmpDir) ? resolve(opts.tmpDir) : undefined;
  const envFile = join(dir, 'env');
  writeFileSync(envFile, runEnvFileText(opts.names, opts.service, tmpDir, opts.tokenVars), {
    mode: 0o600,
  });
  const path = join(binDir, RUN_SCRIPT_NAME);
  const marker = join(dir, MARKER_NAME);
  const text = runScriptText({
    runId: opts.runId,
    workdir,
    realWorkdir,
    bin,
    image: opts.image,
    envFile,
    prefix,
    marker,
    unset: [...new Set(opts.names)].filter(isDockerCliVar).sort(),
    network: opts.network,
    tmpDir,
  });
  writeFileSync(path, text, { mode: 0o700 });
  return { dir, binDir, path, envFile, bin, prefix, marker };
}

/** Removes the Run's directory of `ares1-run` (`RunScript.dir`), or all of them (the root). */
export function removeRunScript(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
