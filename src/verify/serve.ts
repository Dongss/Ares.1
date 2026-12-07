/**
 * A repo's service for a command stage with `serve: true`: the Master picks a free port on this
 * machine, starts the repo's start command in the Run's worktree in a process group of its own,
 * waits until the service answers over HTTP, and hands the stage's commands its address. Once
 * they are over the whole group is stopped, and the stop waits until none of it is left, so the
 * next round (or Run) never finds the old service on a port or in the worktree.
 *
 * A repo that registered a container image gets its service in a container of it instead: the
 * docker CLI runs in the foreground in that process group, docker publishing the container's port
 * on the same port of 127.0.0.1 here, and the container is removed (`docker rm -f`) once the
 * group is stopped. Those a Master left behind, having stopped first, are removed by the next one
 * (`removeLeftoverServiceContainers`).
 *
 * On this machine, a Run's service is recorded in the Run's directory under the data directory
 * while it runs (`ServiceGroupRecord`): its process group, start command, the machine's boot and
 * the processes seen in the group with when each started. The groups a Master left running,
 * having stopped first, the next one ends by them (`sweepLeftoverServiceGroups`), never a group
 * whose id went to other processes since.
 */
import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { dirname, join, resolve as resolvePath } from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { killProcessGroup, stopProcessGroup, waitGroupGone } from '../adapters/process.js';
import { leftoverServiceContainers } from '../config/flow.js';
import { maskSecrets, secretStream } from '../github/redact.js';
import { t } from '../i18n.js';
import { errorMessage, parseJson, tail } from '../util.js';
import {
  COMMAND_ENV,
  COMMAND_NOT_FOUND,
  type CommandContainer,
  type ContainerProblem,
  commandMissing,
  containerCommandEnv,
  DOCKER_FAILED,
  dockerMissingText,
  dockerRunArgs,
  type EnvFile,
  missingInImage,
  missingProgram,
  removeContainer,
  writeEnvFile,
} from './commands.js';

/**
 * A container of the repo's image the service runs in instead of this machine's /bin/sh: the
 * image, the docker executable, the repo's variables and the Run's or the trial's temporary
 * directory (mounted at its own path, the service's TMPDIR) of the commands' container
 * (`commandContainer`), with a
 * name and labels of its own.
 */
export interface ServiceContainer extends Omit<CommandContainer, 'network'> {
  /**
   * The container's name (`serviceContainerName`, `trialServiceContainerName`): it is removed by
   * it, a container of that name left behind before it starts too, and the stage's commands join
   * its network by it.
   */
  name: string;
  /**
   * docker labels it gets (`--label name=value`), such as the Master's own
   * (`serviceContainerLabels`), which tell a leftover container of this Master from another's.
   */
  labels: Readonly<Record<string, string>>;
}

export interface ServiceOptions {
  /** The repo's start command, run with `/bin/sh -c`. */
  command: string;
  /** The Run's worktree. */
  cwd: string;
  /**
   * The service's environment, before `PORT` and `ARES1_SERVICE_URL` are added. It runs code the
   * agents wrote, so the engine passes `prepareAgentEnv` (see `src/adapters/process.ts`): no
   * GitHub or GitLab credentials. With `container`, the environment of the docker CLI, which
   * needs this machine's PATH, HOME and DOCKER_* variables; the service itself gets
   * `container.env`.
   */
  env: NodeJS.ProcessEnv;
  /** Run the service in a container of this image instead of this machine's /bin/sh. */
  container?: ServiceContainer;
  /**
   * Values masked (`maskSecrets`) in its log and output tails: the values of the repo's
   * environment variables in `env`, which the service may print.
   */
  secrets?: readonly string[];
  /** The service's output is appended here, after a first line with the command. */
  logPath: string;
  /** Path polled until the service answers with a status below 500; starts with `/`. */
  readyPath: string;
  readyTimeoutMs: number;
  /**
   * Aborting while the service is not ready yet stops it and ends the wait; once it is ready,
   * stopping it is the caller's (`stop`).
   */
  signal?: AbortSignal;
  /** Time between two readiness requests. */
  pollIntervalMs?: number;
  /** Grace period between SIGTERM and SIGKILL when the service is stopped. */
  killGraceMs?: number;
  /**
   * The Run and stage round the service is started for, recorded with its process group in the
   * data directory while it runs on this machine (`serviceGroupRecordPath` under `logsDir`), so
   * that should this Master stop without stopping it, the next one ends it
   * (`sweepLeftoverServiceGroups`). Not recorded in a container, whose label tells a leftover
   * (`removeLeftoverServiceContainers`), nor without it (a trial's service, of no Run).
   */
  groupRecord?: { logsDir: string; runId: string; stageRunId: string };
}

/** The variables the service and the stage's commands get to reach it. */
export interface ServiceEnv {
  PORT: string;
  ARES1_SERVICE_URL: string;
}

/** A service that answered: its commands may use it until `stop`. */
export interface RunningService {
  ok: true;
  port: number;
  /** `http://127.0.0.1:<port>`, without the ready path. */
  url: string;
  env: ServiceEnv;
  /** The group leader's pid, which is also the process group's id. */
  pid: number;
  /** The name of the container it runs in (`ServiceOptions.container`); null on this machine. */
  container: string | null;
  /**
   * Stops the whole process group, SIGTERM and then SIGKILL after the grace period, and resolves
   * once no process of it is left, and its container (`container`) is removed. Calling it again
   * waits for the same stop.
   */
  stop(): Promise<void>;
  /**
   * How the service ended by itself, before `stop` was called: a crash, or a start command that
   * ran to its end. For a caller that must tell a failure its work met from the service having
   * gone meanwhile: in a container, `--rm` removes it as it ends, and a command joining its
   * network (`CommandContainer.network`) then exits 125 as if the image could not run. Resolves
   * at once with how it ended when it already has; while it runs, waits up to `waitMs` (default
   * 0) for it to end, and resolves with how it did, or null when it is still running. It has
   * ended once its output is closed (the docker CLI's, in a container), which may come a while
   * after its container is gone. An end `stop` brings is not the service's own: once `stop` was
   * called, null.
   */
  exited(waitMs?: number): Promise<ServiceExit | null>;
  /**
   * End of the service's output so far, as long as a failure's `outputTail`; after `stop`
   * resolved, up to its last line.
   */
  outputTail(): string;
}

/**
 * How a running service ended by itself (`RunningService.exited`): its exit code, or the signal
 * that ended it, `exitCode` then null.
 */
export interface ServiceExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** A service that did not become ready; its process group, and its container, are already gone. */
export interface ServiceFailure {
  ok: false;
  /**
   * `exited`: the start command ended (or could not be started) before the service answered, in
   * a container: the docker CLI ended, or was not found;
   * `timeout`: it did not answer within `readyTimeoutMs`; `aborted`: the signal aborted the wait;
   * `error`: the Master could not start it or watch it start, as it got no free port or could
   * not write its log (`error` says why).
   */
  reason: 'exited' | 'timeout' | 'aborted' | 'error';
  /** The start command's exit code when it exited; null otherwise or when a signal ended it. */
  exitCode: number | null;
  /** The port it was given; 0 when it got none (`error`). */
  port: number;
  /** End of the service's output. */
  outputTail: string;
  /** How long the service had to become ready. */
  readyTimeoutMs: number;
  /** Why the Master could not start it or watch it start (`error`); null otherwise. */
  error: string | null;
  /**
   * The image of the container it ran in, or was to run in (`ServiceOptions.container`);
   * undefined when it ran in this machine's /bin/sh.
   */
  image?: string;
  /**
   * Why it did not start for the environment rather than for the code, found only for a service
   * meant for a container (`image` set), as for a command (`CommandResult.environment`): no
   * docker executable, so nothing started (`docker`); `docker run` exited 125 before the service
   * answered (`image`; a taken port too, which no probe can tell apart, unlike a command's 125);
   * or it exited 127 and the program the start command runs first, or
   * /bin/sh, is not in the image (`program`).
   */
  environment?: ContainerProblem;
}

export type ServiceResult = RunningService | ServiceFailure;

const DEFAULT_POLL_MS = 300;
/** How long one readiness request may take before it counts as no answer. */
const PROBE_TIMEOUT_MS = 1000;
/** Output kept in memory; only its end is ever shown. */
const OUTPUT_KEEP = 64_000;
/** Characters of the output's end that a result reports. */
const OUTPUT_TAIL = 4000;
/**
 * How long a stop waits for the service's output pipes to close once its group is gone, so the
 * last lines reach the log; a process that left the group may hold them open for good.
 */
const DRAIN_MS = 1000;
/** Tries at a port that no service of this Master holds, before giving up. */
const PORT_TRIES = 20;

/** Ports of the services started here and not stopped yet. */
const held = new Set<number>();

/** The label naming the data directory of the Master a service's container belongs to. */
export const SERVICE_HOME_LABEL = 'ares1.home';

/**
 * The labels of the containers this Master's services run in (`ServiceContainer.labels`): its
 * data directory `home`, as the first 16 hex digits of its absolute path's SHA-256, so that a
 * look for leftover containers can leave those of another Master on the machine alone (`npm run
 * dev` next to the stable copy), without the path, which names the system user, on docker's side.
 */
export function serviceContainerLabels(home: string): Record<string, string> {
  const hash = createHash('sha256').update(resolvePath(home)).digest('hex').slice(0, 16);
  return { [SERVICE_HOME_LABEL]: hash };
}

/** How long one docker call of the sweep (`removeLeftoverServiceContainers`) may take, in ms. */
const SWEEP_DOCKER_TIMEOUT_MS = 30_000;

export interface LeftoverServiceContainersOptions {
  /** The docker executable config.yaml names (`dockerBin`). */
  bin: string;
  /**
   * The docker CLI's environment: the agents' without the repos' variables, as for a Run's
   * service (no GitHub or GitLab credentials, no DOCKER_HOST of a project's own).
   */
  env: NodeJS.ProcessEnv;
  /** The Master's data directory, whose label (`serviceContainerLabels`) its containers have. */
  home: string;
  /** Ids of the Runs executing now; read once the containers are listed. */
  activeRunIds: () => Iterable<string>;
  /** Ids of the repos trying now (`RepoTrials.trying`); read once the containers are listed. */
  trying: () => ReadonlySet<string>;
  /** Aborted when the Master stops: the docker call under way is killed, and no other starts. */
  signal?: AbortSignal;
}

/** What a sweep of leftover service containers did (`removeLeftoverServiceContainers`). */
export interface LeftoverServiceContainers {
  /** The names removed. */
  removed: string[];
  /**
   * Whether any of this home's service containers may still be there: one docker listed was left
   * to a Run executing or a repo trying, or not reached before `signal` aborted, or docker was
   * not looked at (no executable, `signal` aborted already). False once each one listed is gone.
   */
  remaining: boolean;
}

/**
 * Removes the containers of services this Master left behind, having stopped before it removed
 * them (`leftoverServiceContainers`). docker lists the containers of every state labelled as this
 * Master's (`serviceContainerLabels`) and named like a service's: `docker ps -a --filter
 * label=ares1.home=<hash> --filter name=ares1- --format {{.Names}}`, so that another Master's on
 * the machine are never looked at. The Runs executing and the repos trying are read after the
 * list, so that a container started meanwhile, not listed, is never taken for a leftover, and a
 * listed one of a Run that has started executing since stays; they are read again before each
 * removal, so that a Run's stage round starting its service anew under the same name meanwhile
 * keeps it. Each leftover is removed with `docker rm -f <name>`: one that cannot be does not stop
 * the others, and once each has been tried the call rejects naming those left, which the next
 * sweep tries again.
 *
 * Resolves with the names removed, and whether any of this home's service containers may be left
 * (`LeftoverServiceContainers.remaining`). Without the docker executable (`missingProgram`),
 * nothing is looked at and none is removed: no container can have been started. A docker that
 * does not answer (no daemon) rejects. Once `signal` aborts, the docker call under way is killed
 * and the call resolves with what it removed so far, the rest left to the next Master's sweep.
 */
export async function removeLeftoverServiceContainers(
  opts: LeftoverServiceContainersOptions,
): Promise<LeftoverServiceContainers> {
  // Not looked at: whatever is left stays so.
  const unseen: LeftoverServiceContainers = { removed: [], remaining: true };
  if (opts.signal?.aborted || missingProgram(opts.bin, opts.env) !== null) return unseen;
  const docker = (args: readonly string[]) => dockerOutput(opts, args);
  let listed: string;
  try {
    listed = await docker([
      'ps',
      '-a',
      '--filter',
      `label=${SERVICE_HOME_LABEL}=${serviceContainerLabels(opts.home)[SERVICE_HOME_LABEL]}`,
      '--filter',
      'name=ares1-',
      '--format',
      '{{.Names}}',
    ]);
  } catch (err) {
    // Killed as the Master stops: the next Master's sweep looks again.
    if (opts.signal?.aborted) return unseen;
    throw err;
  }
  const names = listed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  // Every service's container listed, whoever's: with no Run executing and no repo trying, each
  // one would be a leftover.
  const services = leftoverServiceContainers(names, [], new Set()).length;
  const leftovers = leftoverServiceContainers(names, opts.activeRunIds(), opts.trying());
  const removed: string[] = [];
  const failed: string[] = [];
  // Those gone by themselves before their `docker rm -f`.
  let vanished = 0;
  for (const name of leftovers) {
    if (opts.signal?.aborted) break;
    // Read again before each: a Run's stage round names its container the same each time it
    // starts the service, so a Run that went on executing meanwhile may have started it anew.
    if (leftoverServiceContainers([name], opts.activeRunIds(), opts.trying()).length === 0) {
      continue;
    }
    try {
      await docker(['rm', '-f', name]);
      removed.push(name);
    } catch (err) {
      if (opts.signal?.aborted) break;
      // Gone meanwhile, its service having ended (`--rm`): what the sweep was after.
      if (/no such container/i.test(errorMessage(err))) {
        vanished++;
        continue;
      }
      failed.push(`${name}: ${errorMessage(err).trim()}`);
    }
  }
  if (failed.length > 0) {
    throw new Error(
      t({
        zh: `${failed.length} 个容器没删掉，下次再试：\n${failed.join('\n')}`,
        en: `${failed.length === 1 ? '1 container was' : `${failed.length} containers were`} not removed and will be tried again next time:\n${failed.join('\n')}`,
      }),
    );
  }
  // Left: those of a Run executing or a repo trying, and those the abort kept it from.
  return { removed, remaining: removed.length + vanished < services };
}

/**
 * The standard output of `docker <args>`, in the Master's data directory, with the sweep's
 * timeout and signal; rejects when docker fails, with what it wrote to standard error.
 */
function dockerOutput(
  opts: Pick<LeftoverServiceContainersOptions, 'bin' | 'env' | 'home' | 'signal'>,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      opts.bin,
      args,
      {
        cwd: opts.home,
        env: opts.env,
        timeout: SWEEP_DOCKER_TIMEOUT_MS,
        signal: opts.signal,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        const said = stderr.trim();
        reject(new Error(said ? `${said} (docker ${args[0]})` : errorMessage(err)));
      },
    );
  });
}

/**
 * The process group of a service a Run's stage round started on this machine, recorded in the
 * Run's directory while it runs (`ServiceOptions.groupRecord`) and removed once it is stopped: a
 * record still there with no Run executing it is a service a Master left running, having stopped
 * without stopping it (`sweepLeftoverServiceGroups`).
 */
export interface ServiceGroupRecord {
  runId: string;
  stageRunId: string;
  /** The process group's id: the pid of its leader, the /bin/sh running the start command. */
  pgid: number;
  /** The start command, masked (`maskSecrets`) as in the service's log. */
  command: string;
  /**
   * The boot of the machine the service started in (`bootId`); absent when it could not be read.
   * Once the machine started again, nothing of the service is left, and its pids may be anyone's.
   */
  boot?: string;
  /**
   * Processes of the group the Master saw while it watched the service (`listProcesses`), each
   * with when it started: the leader as the service started, and those in the group once it
   * answered and once the leader exited (a start command that put the server in the background).
   * The same pid started at the same time is the same process: the group is still the service's
   * while one of them runs in it (`leftoverGroupAction`). Empty when ps could not list them.
   */
  processes: RecordedProcess[];
}

/** A process by its pid and when it started, as `listProcesses` lists it. */
export interface RecordedProcess {
  pid: number;
  start: string;
}

const serviceGroupRecordSchema = z.object({
  runId: z.string().min(1),
  stageRunId: z.string().min(1),
  // Never 0 or 1: a signal to group 0 goes to the Master's own group, to -1 to every process.
  pgid: z.number().int().min(2),
  command: z.string(),
  boot: z.string().min(1).optional(),
  processes: z.array(z.object({ pid: z.number().int().min(1), start: z.string().min(1) })),
});

/**
 * How many processes a record keeps (`ServiceGroupRecord.processes`): one still running in the
 * group is enough to tell it, the first seen the likeliest to.
 */
const MAX_RECORDED_PROCESSES = 32;

const GROUP_RECORD_PREFIX = 'service-';
const GROUP_RECORD_SUFFIX = '.json';

/**
 * Where the service the stage round `stageRunId` of the Run `runId` starts on this machine is
 * recorded: `<logsDir>/<runId>/service-<stageRunId>.json`, next to its log.
 */
export function serviceGroupRecordPath(logsDir: string, runId: string, stageRunId: string): string {
  return join(logsDir, runId, `${GROUP_RECORD_PREFIX}${stageRunId}${GROUP_RECORD_SUFFIX}`);
}

/** `before`, then the processes of `seen` not in it yet, as many as a record keeps. */
function mergeProcesses(
  before: readonly RecordedProcess[],
  seen: readonly RecordedProcess[],
): RecordedProcess[] {
  const merged = [...before];
  for (const { pid, start } of seen) {
    if (merged.length >= MAX_RECORDED_PROCESSES) break;
    if (!merged.some((p) => p.pid === pid && p.start === start)) merged.push({ pid, start });
  }
  return merged;
}

/** Removes a service's record once its group is gone; never throws. */
function removeGroupRecord(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // A file that cannot go: the next sweep finds its group gone and tries again.
  }
}

/** How long one `ps` or `sysctl` call may take, in ms. */
const PS_TIMEOUT_MS = 10_000;

/** The most output `ps -A` may print, in bytes: far more than the processes of any machine. */
const PS_MAX_BUFFER = 64 * 1024 * 1024;

/** A process on this machine as `listProcesses` lists it: its pid, group and start time. */
export interface ListedProcess extends RecordedProcess {
  pgid: number;
}

/**
 * Every process on this machine, with its process group and when it started, as `ps -A -o
 * pid=,pgid=,lstart=` prints them in the C locale (`Fri Dec 4 10:00:00 2026`, runs of whitespace
 * made one space). Rejects when ps cannot list them. A start time goes down to the second: a
 * process given the pid of one that started within the same second is not told from it.
 */
export function listProcesses(): Promise<ListedProcess[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,pgid=,lstart='],
      {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
        encoding: 'utf8',
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const listed: ListedProcess[] = [];
        for (const line of stdout.split('\n')) {
          const [, pid, pgid, start] = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line) ?? [];
          if (pid === undefined || pgid === undefined || start === undefined) continue;
          listed.push({
            pid: Number(pid),
            pgid: Number(pgid),
            start: start.replace(/\s+/g, ' ').trim(),
          });
        }
        resolve(listed);
      },
    );
  });
}

/** The read of this machine's boot (`bootId`), kept once it could be read. */
let bootRead: Promise<string | null> | undefined;

/**
 * Which boot of this machine this is: Linux's boot_id, macOS's kern.bootsessionuuid, both made
 * anew each time the machine starts; null where it cannot be read. Read again until it could be,
 * then kept: it does not change while the Master runs.
 */
export function bootId(): Promise<string | null> {
  bootRead ??= readBootId().then((boot) => {
    if (boot === null) bootRead = undefined;
    return boot;
  });
  return bootRead;
}

function readBootId(): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      return Promise.resolve(
        readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null,
      );
    } catch {
      return Promise.resolve(null);
    }
  }
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      '/usr/sbin/sysctl',
      ['-n', 'kern.bootsessionuuid'],
      { timeout: PS_TIMEOUT_MS, encoding: 'utf8' },
      (err, stdout) => resolve((err ? '' : stdout.trim()) || null),
    );
  });
}

/**
 * What a sweep does with a leftover record (`ServiceGroupRecord`), by the boot of the machine
 * now (`bootId`, null when it cannot be read) and the processes on it (`listProcesses`): `kill`
 * its process group, or only `drop` the record.
 *
 * The group is the service's only while a process recorded in it still runs in it, the same pid
 * started at the same time: its leader, or one of the group the Master saw once the leader
 * exited. Otherwise the service ended, and its pids may have gone to other processes since. One
 * of them may have made a group of its own and exited, leaving its children, as a daemon that
 * detaches or a shell's pipeline does: its group has the service's id, its leader gone as when a
 * start command put the server in the background, and only the processes in it tell it apart.
 * A record of another boot is dropped whatever runs: nothing of the service can be left, and the
 * machine gave out its pids anew. When either boot cannot be read, the processes alone tell.
 */
export function leftoverGroupAction(
  record: Pick<ServiceGroupRecord, 'pgid' | 'boot' | 'processes'>,
  now: { boot: string | null; processes: readonly ListedProcess[] },
): 'kill' | 'drop' {
  if (record.boot !== undefined && now.boot !== null && record.boot !== now.boot) return 'drop';
  const running = new Map(now.processes.map((p) => [p.pid, p]));
  const stillThere = record.processes.some(({ pid, start }) => {
    const found = running.get(pid);
    return found !== undefined && found.pgid === record.pgid && found.start === start;
  });
  return stillThere ? 'kill' : 'drop';
}

/**
 * How long a sweep waits for a leftover group it signalled to be gone, after the SIGKILL; one
 * still there then is tried again by the next sweep.
 */
const LEFTOVER_GONE_WAIT_MS = 10_000;

export interface LeftoverServiceGroupsOptions {
  /** The directory of the Runs' logs (`HomePaths.logsDir`), where services are recorded. */
  logsDir: string;
  /**
   * Whether the Run `runId` executes now: its records are left alone. Asked of each record as it
   * is read, and again before its group is signalled.
   */
  executing: (runId: string) => boolean;
  /** Called for each group ended, once it is gone and before its record is removed. */
  killed?: (record: ServiceGroupRecord) => void;
  /** Whether to stop: read before each record, the group being ended being ended first. */
  stopped?: () => boolean;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

/**
 * Ends the process groups of the services on this machine a Master left running, having stopped
 * without stopping them (crashed, killed, the machine losing power): those recorded in the Runs'
 * directories under `logsDir` (`serviceGroupRecordPath`) for Runs not executing now
 * (`executing`). By the machine's boot and what runs on it (`leftoverGroupAction`), each group
 * that is still the service's gets SIGTERM, and SIGKILL after `killGraceMs` when any of it is
 * left, and is reported (`killed`) once gone; its record is removed then, or at once when there
 * is nothing to kill: a group whose id went to processes of no service is never signalled. A
 * record that cannot be read (not a record) is removed too. A record is removed only when it is
 * still what was read, so that one a Run's stage round wrote anew meanwhile under the same name
 * stays.
 *
 * Resolves with the records of the groups ended. A group still there after the SIGKILL keeps its
 * record, and once each has been tried the call rejects naming those left, which the next sweep
 * tries again. It rejects at once when ps cannot list the processes, every record left as it is.
 */
export async function sweepLeftoverServiceGroups(
  opts: LeftoverServiceGroupsOptions,
): Promise<ServiceGroupRecord[]> {
  const ended: ServiceGroupRecord[] = [];
  const failed: string[] = [];
  for (const { runId, path } of serviceGroupRecords(opts.logsDir)) {
    if (opts.stopped?.()) break;
    if (opts.executing(runId)) continue;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      // Removed meanwhile, its service stopped.
      continue;
    }
    const parsed = serviceGroupRecordSchema.safeParse(parseJson<unknown>(text, null));
    if (!parsed.success) {
      removeRecordIfUnchanged(path, text);
      continue;
    }
    const record: ServiceGroupRecord = parsed.data;
    // Listed anew for each record: the groups ended before it took time.
    const [boot, processes] = await Promise.all([bootId(), listProcesses()]);
    // The engine may have begun stopping meanwhile, or the Run executing again.
    if (opts.stopped?.()) break;
    if (opts.executing(runId)) continue;
    if (leftoverGroupAction(record, { boot, processes }) === 'kill') {
      await killProcessGroup(record.pgid, opts.killGraceMs);
      if (!(await waitGroupGone(record.pgid, LEFTOVER_GONE_WAIT_MS, 20))) {
        failed.push(`${record.pgid} (${record.command})`);
        continue;
      }
      ended.push(record);
      opts.killed?.(record);
    }
    removeRecordIfUnchanged(path, text);
  }
  if (failed.length > 0) {
    throw new Error(
      t({
        zh: `${failed.length} 个服务进程组没结束，下次再试：\n${failed.join('\n')}`,
        en: `${failed.length === 1 ? '1 process group of a service was' : `${failed.length} process groups of services were`} not ended and will be tried again next time:\n${failed.join('\n')}`,
      }),
    );
  }
  return ended;
}

/** The Master's warning for a sweep of leftover service groups that failed (`err`). */
export function leftoverServiceGroupsWarning(err: unknown): string {
  return t({
    zh: `[服务] 结束上一个 Master 留下的服务进程组失败：${errorMessage(err)}`,
    en: `[services] Could not end the process groups of services a previous Master left running: ${errorMessage(err)}`,
  });
}

/** The records of services in the Runs' directories under `logsDir`, with their Run's id. */
function serviceGroupRecords(logsDir: string): { runId: string; path: string }[] {
  const records: { runId: string; path: string }[] = [];
  let runs: string[];
  try {
    runs = readdirSync(logsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (err) {
    // No Run has written anything yet.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return records;
    throw err;
  }
  for (const runId of runs) {
    let files: string[];
    try {
      files = readdirSync(join(logsDir, runId));
    } catch {
      // Gone meanwhile.
      continue;
    }
    for (const file of files) {
      if (!file.startsWith(GROUP_RECORD_PREFIX) || !file.endsWith(GROUP_RECORD_SUFFIX)) continue;
      records.push({ runId, path: join(logsDir, runId, file) });
    }
  }
  return records;
}

/** Removes the record at `path` when it still reads `text`; never throws. */
function removeRecordIfUnchanged(path: string, text: string): void {
  try {
    if (readFileSync(path, 'utf8') === text) rmSync(path, { force: true });
  } catch {
    // Gone already, or a file the next sweep tries again.
  }
}

/**
 * `docker run`'s arguments for a service in `container`, as the commands' containers are started
 * (`dockerRunArgs`), in the foreground: its name and labels, `cwd` mounted at its own path and the
 * working directory, the Run's temporary directory (`container.tmpDir`) mounted at its own path
 * when it is set, its port `port` published on the same port of 127.0.0.1 only, the variables of
 * `envArgs`, and the start command with /bin/sh.
 */
function serviceRunArgs(
  container: ServiceContainer,
  command: string,
  cwd: string,
  port: number,
  envArgs: readonly string[],
): string[] {
  const dir = resolvePath(cwd);
  return [
    ...dockerRunArgs({
      name: container.name,
      labels: container.labels,
      mount: dir,
      workdir: dir,
      tmpDir: container.tmpDir,
      port,
      envArgs,
      image: container.image,
    }),
    '/bin/sh',
    '-c',
    command,
  ];
}

/**
 * Removes a service's container by name (`removeContainer`), whether or not it is there, never
 * rejecting: `startService` never rejects, and its `stop` neither.
 */
async function removeServiceContainer(
  container: ServiceContainer,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    await removeContainer(container.bin, container.name, cwd, env);
  } catch {
    // spawn refused its arguments, which the `docker run` of the same name would have too.
  }
}

/** A port on 127.0.0.1 that nothing listens on: the one the system gives for port 0. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error(`no port from ${String(address)}`));
      });
    });
  });
}

/**
 * A free port no other service of this Master holds: between picking a port and the service
 * listening on it there is a moment when another Run could be given the same one.
 */
async function servicePort(): Promise<number> {
  let port = await freePort();
  for (let i = 1; i < PORT_TRIES && held.has(port); i++) port = await freePort();
  held.add(port);
  return port;
}

/**
 * Whether the service answers at `url`: any HTTP response with a status below 500. A refused
 * connection, a request that takes too long or a server error is no answer yet.
 */
function probe(url: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let req: ReturnType<typeof request>;
    try {
      req = request(url, {
        method: 'GET',
        // A socket of its own, closed after the answer: nothing keeps a connection to the
        // service open while it is being stopped.
        agent: false,
        headers: { connection: 'close' },
        timeout: PROBE_TIMEOUT_MS,
        signal,
      });
    } catch {
      resolve(false);
      return;
    }
    req.on('response', (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 500);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** Resolves after `ms`, or earlier once `early` settles or `signal` aborts. */
function pause(ms: number, early: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    void early.then(done, done);
  });
}

/**
 * Starts the repo's service for a command stage: picks a free port, runs `command` in `cwd`
 * with `/bin/sh -c` in a process group of its own, with `PORT` and `ARES1_SERVICE_URL` added to
 * `env` (and CI=1, no colors, as for the stage's commands), and polls
 * `ARES1_SERVICE_URL + readyPath` every `pollIntervalMs` until it answers with a status below
 * 500. The command's output is appended to `logPath`.
 *
 * Resolves with the running service once it answered, or with why it did not: the command
 * exited first, it took longer than `readyTimeoutMs`, `signal` aborted the wait, or the Master
 * could not start it or watch it start (`error`: no free port, or its log could not be written
 * while it started). It never rejects. A service that did not become ready is stopped, its whole
 * group, before the promise resolves. Once it answered, a write to its log that fails is left
 * out of the log: the service goes on, and its output is still kept for `outputTail`.
 *
 * `secrets` are masked in the log before it is written, a value cut between two pieces of the
 * output too (`secretStream`), and in every output tail before it is cut.
 *
 * With `groupRecord`, a service on this machine is recorded (`ServiceGroupRecord`, its command
 * masked) as soon as it started, written again with the processes in its group as its leader
 * exits and as it answers, and the record removed once its whole group is gone, however it stops:
 * should the Master stop first, the next one ends the group (`sweepLeftoverServiceGroups`). A
 * record that cannot be written is told in the log, and the service goes on.
 *
 * With `container`, the command runs in a container of its image instead: `docker run --rm
 * --init --name <name> --label <name=value>… --user <uid>:<gid> -v <cwd>:<cwd>
 * [-v <tmpDir>:<tmpDir>] -w <cwd> -p 127.0.0.1:<port>:<port> --env-file <file> <image> /bin/sh -c
 * <command>`, the Run's temporary directory mounted only with `container.tmpDir`, the docker CLI
 * with `env` in that process group, in the foreground. The container listens on the same port as
 * the one published here, so `PORT` and `ARES1_SERVICE_URL` are the same inside and out, and
 * the readiness requests go to this machine's port. The service gets `container.env`, `PORT`,
 * `ARES1_SERVICE_URL` and the variables every command in a container gets
 * (`containerCommandEnv`: `COMMAND_ENV`, a HOME it can write to, TMPDIR with `container.tmpDir`),
 * through an env-file (`writeEnvFile`) removed when it stops: no value is on docker's
 * command line. A container of the same name, left behind by a Master that did not get to remove
 * it, is removed first: `docker run` would exit 125 for the name, as if the image could not run.
 * However the service ends, its container is removed (`docker rm -f`) once its group is gone, and
 * before `stop` (or the failure) resolves: a killed docker CLI leaves it running. A failure for
 * the environment is told in `environment` (`ContainerProblem`); without a docker executable
 * nothing starts.
 */
export async function startService(opts: ServiceOptions): Promise<ServiceResult> {
  const secrets = opts.secrets ?? [];
  const { container } = opts;
  const outputTail = (output: string) => tail(maskSecrets(output, secrets), OUTPUT_TAIL);
  const given = (
    port: number,
    reason: ServiceFailure['reason'],
    exitCode: number | null,
    output: string,
    error: string | null = null,
    environment?: ContainerProblem,
  ): ServiceFailure => ({
    ok: false,
    reason,
    exitCode,
    port,
    outputTail: outputTail(output),
    readyTimeoutMs: opts.readyTimeoutMs,
    error,
    ...(container ? { image: container.image } : {}),
    ...(environment ? { environment } : {}),
  });
  // Without its log's first line or a port of its own, nothing is started.
  let port: number;
  try {
    mkdirSync(dirname(opts.logPath), { recursive: true });
    appendFileSync(opts.logPath, `$ ${maskSecrets(opts.command, secrets)}\n`);
    port = await servicePort();
  } catch (err) {
    return given(0, 'error', null, '', errorMessage(err));
  }
  const url = `http://127.0.0.1:${port}`;
  const env: ServiceEnv = { PORT: String(port), ARES1_SERVICE_URL: url };
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;

  // The first write to the log that failed. A write may come from the service's output, where
  // throwing would take the Master down: the wait below gives the service up instead.
  let logError: string | null = null;
  const append = (text: string) => {
    if (!text) return;
    try {
      appendFileSync(opts.logPath, text);
    } catch (err) {
      logError ??= errorMessage(err);
    }
  };
  // The service's output goes to the log masked; the end of it is held back until more arrives
  // (`secretStream`), and goes out before each line of the Master's own (`log`).
  const masked = secretStream(secrets);
  const log = (line: string) => append(masked.flush() + line);
  // Read through a function, as `endedNow` below: `log` sets it, which narrowing cannot see.
  const logErrorNow = () => logError;
  const fail = (
    reason: ServiceFailure['reason'],
    exitCode: number | null,
    output: string,
    error: string | null = null,
    environment?: ContainerProblem,
  ): ServiceFailure => {
    held.delete(port);
    return given(port, reason, exitCode, output, error, environment);
  };
  if (opts.signal?.aborted) {
    log('[aborted, not started]\n');
    return fail('aborted', null, '');
  }

  // The service's variables in a container: written to a file docker reads, never its arguments.
  let envFile: EnvFile | null = null;
  const removeEnvFile = () => {
    if (!envFile) return;
    try {
      rmSync(envFile.dir, { recursive: true, force: true });
    } catch {
      // A directory of the system's temporary directory that cannot go: nothing reads it again.
    }
  };
  if (container) {
    if (missingProgram(container.bin, opts.env) !== null) {
      const text = dockerMissingText(container);
      log(`${text}[not started]\n`);
      return fail('exited', null, text, null, { kind: 'docker', missing: container.bin });
    }
    await removeServiceContainer(container, opts.cwd, opts.env);
    if (opts.signal?.aborted) {
      log('[aborted, not started]\n');
      return fail('aborted', null, '');
    }
    try {
      envFile = writeEnvFile({
        ...container.env,
        ...env,
        ...containerCommandEnv(container.tmpDir),
      });
    } catch (err) {
      const message = errorMessage(err);
      log(`${maskSecrets(message, secrets)}\n[not started]\n`);
      return fail('error', null, '', message);
    }
  }

  const started = Date.now();
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    const [bin, args, childEnv] =
      container && envFile
        ? [
            container.bin,
            serviceRunArgs(container, opts.command, opts.cwd, port, envFile.args),
            { ...opts.env, ...envFile.byName },
          ]
        : ['/bin/sh', ['-c', opts.command], { ...opts.env, ...env, ...COMMAND_ENV }];
    child = spawn(bin, args, {
      cwd: opts.cwd,
      env: childEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // An argument spawn refuses before starting anything, e.g. a NUL byte in the command, which
    // it quotes.
    removeEnvFile();
    const message = errorMessage(err);
    log(`${maskSecrets(message, secrets)}\n[not started]\n`);
    return fail('exited', null, message);
  }
  let output = '';
  const onData = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    output = (output + text).slice(-OUTPUT_KEEP);
    append(masked.write(text));
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  // How the leader ended, for the log's last line.
  let leaderExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.on('exit', (code, signal) => {
    leaderExit = { code, signal };
  });
  // Why the command (the docker CLI in a container's case) could not be started, e.g. ENOENT.
  let spawnError: NodeJS.ErrnoException | null = null;
  // 'close', not 'exit': a shell that starts the server in the background and exits is still
  // the service while the server holds its output open.
  let ended: { exitCode: number | null } | null = null;
  // Read through a function: the handlers below set it, which the loop's narrowing cannot see.
  const endedNow = () => ended;
  const endedPromise = new Promise<void>((resolve) => {
    child.on('close', (code) => {
      ended ??= { exitCode: code };
      resolve();
    });
    child.on('error', (err) => {
      spawnError ??= err;
      onData(Buffer.from(`${err.message}\n`));
      ended ??= { exitCode: null };
      resolve();
    });
  });

  /**
   * Why a service meant for a container that exited with `exitCode` before it was ready did not
   * start for the environment, as `runInContainer` tells it for a command: the docker executable
   * could not be started and is not found, docker exited 125, or a 127 for a program (or /bin/sh)
   * the image lacks (`missingInImage`, a look in a container of the image).
   */
  const containerProblem = async (
    exitCode: number | null,
  ): Promise<ContainerProblem | undefined> => {
    if (!container) return undefined;
    const code = spawnError?.code;
    if ((code === 'ENOENT' || code === 'EACCES') && missingProgram(container.bin, opts.env)) {
      return { kind: 'docker', missing: container.bin };
    }
    // No probe running `:` as a command's 125 gets (`runInContainer`): the service's container
    // publishes its port (`-p`), and docker exits 125 also when that port is taken. A probe with
    // the same options fails for the port as well, and one without `-p` runs whether the port is
    // free or not, so `:` cannot tell a taken port from an image docker cannot run.
    if (exitCode === DOCKER_FAILED) return { kind: 'image', missing: container.image };
    if (exitCode !== COMMAND_NOT_FOUND || opts.signal?.aborted) return undefined;
    try {
      const missing = await missingInImage(container, opts.command, opts.cwd, {
        env: opts.env,
        timeoutMs: opts.readyTimeoutMs,
        signal: opts.signal,
      });
      return missing ? { kind: 'program', missing } : undefined;
    } catch {
      // spawn refused the look's arguments: it cannot tell.
      return undefined;
    }
  };

  // Where the group is recorded while it runs on this machine (`groupRecord`), and what was
  // written there last.
  const recordAt =
    !container && opts.groupRecord && child.pid !== undefined
      ? {
          ...opts.groupRecord,
          pgid: child.pid,
          path: serviceGroupRecordPath(
            opts.groupRecord.logsDir,
            opts.groupRecord.runId,
            opts.groupRecord.stageRunId,
          ),
        }
      : null;
  let recorded: ServiceGroupRecord | null = null;
  let stopping: Promise<void> | null = null;
  const stop = (why: string): Promise<void> => {
    stopping ??= (async () => {
      if (child.pid !== undefined) await stopProcessGroup(child.pid, opts.killGraceMs);
      // Only once nothing of the group is left: until then a sweep may still have to end it.
      if (recordAt && recorded) removeGroupRecord(recordAt.path);
      await pause(DRAIN_MS, endedPromise);
      // Killed, the docker CLI leaves its container running; ended, `--rm` may not be done yet.
      if (container) await removeServiceContainer(container, opts.cwd, opts.env);
      removeEnvFile();
      held.delete(port);
      const how = !leaderExit
        ? 'not started'
        : leaderExit.signal
          ? `signal ${leaderExit.signal}`
          : `exit ${leaderExit.code}`;
      log(`\n[${why}, ${how}]\n`);
    })();
    return stopping;
  };

  // Writes of the record, one after the other; the first that failed.
  let recording = Promise.resolve();
  let recordError: string | null = null;
  /**
   * Writes the record anew, with the processes ps lists in the group now added to those seen
   * before, once the writes before it are done. Never once the service is stopping: its record is
   * then the stop's to remove. A write that fails is told in the log, the first only, and the
   * service goes on.
   */
  const recordGroup = (): Promise<void> => {
    if (!recordAt) return recording;
    const { runId, stageRunId, pgid, path } = recordAt;
    recording = recording
      .then(async () => {
        if (stopping) return;
        const [boot, listed] = await Promise.all([bootId(), listProcesses().catch(() => null)]);
        if (stopping) return;
        // A leader reaped before ps listed its pid may have left it to another process: the
        // process ps saw under it is the leader only while the leader has not exited.
        const leaderRuns = child.exitCode === null && child.signalCode === null;
        const seen = (listed ?? []).filter(
          (p) => p.pgid === pgid && (leaderRuns || p.pid !== pgid),
        );
        const record: ServiceGroupRecord = {
          runId,
          stageRunId,
          pgid,
          command: maskSecrets(opts.command, secrets),
          ...(boot ? { boot } : {}),
          processes: mergeProcesses(recorded?.processes ?? [], seen),
        };
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${JSON.stringify(record)}\n`);
        recorded = record;
      })
      .catch((err: unknown) => {
        if (recordError !== null) return;
        recordError = errorMessage(err);
        log(`[process group not recorded: ${maskSecrets(recordError, secrets)}]\n`);
      });
    return recording;
  };
  // Before the wait for it to answer: should this Master stop from now on without stopping it,
  // the next one ends it by the record. A leader that exits leaves what it started in the group
  // (a server put in the background), seen then while the Master still watches it.
  if (recordAt) {
    child.once('exit', () => void recordGroup());
    await recordGroup();
  }

  const deadline = started + opts.readyTimeoutMs;
  const readyUrl = `${url}${opts.readyPath}`;
  for (;;) {
    if (opts.signal?.aborted) {
      await stop('aborted');
      return fail('aborted', null, output);
    }
    const unlogged = logErrorNow();
    if (unlogged) {
      await stop('log not writable');
      return fail('error', null, output, unlogged);
    }
    const settled = endedNow();
    if (settled) {
      await stop('exited before ready');
      const environment = await containerProblem(settled.exitCode);
      return fail('exited', settled.exitCode, output, null, environment);
    }
    const answered = await probe(readyUrl, opts.signal);
    // The command may have ended or the wait been aborted meanwhile, an answer coming from the
    // last moment of a service that is ending: the top of the loop says which.
    if (endedNow() || opts.signal?.aborted) continue;
    if (answered && child.pid !== undefined) {
      log(`\n[ready after ${Date.now() - started}ms at ${url}]\n`);
      // The processes serving it now, such as those its leader started.
      await recordGroup();
      // Read through a function: `stop` sets it while this waits.
      const stopped = () => stopping !== null;
      const exited = async (waitMs = 0): Promise<ServiceExit | null> => {
        if (!stopped() && !endedNow() && waitMs > 0) await pause(waitMs, endedPromise);
        const settled = endedNow();
        // Once `stop` was called, also while this waited, its end is the stop's.
        if (stopped() || !settled) return null;
        return { exitCode: settled.exitCode, signal: leaderExit?.signal ?? null };
      };
      return {
        ok: true,
        port,
        url,
        env,
        pid: child.pid,
        container: container?.name ?? null,
        stop: () => stop('stopped'),
        exited,
        outputTail: () => outputTail(output),
      };
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      await stop(`not ready within ${opts.readyTimeoutMs}ms`);
      return fail('timeout', null, output);
    }
    await pause(Math.min(pollMs, left), endedPromise, opts.signal);
  }
}

/**
 * The program the start command of a service that did not become ready could not find
 * (`commandMissing`), when it exited as a shell that could not find it does: a problem of the
 * Master's environment, not of the repo. null otherwise. A service meant for a container
 * (`ServiceFailure.image`) is judged by what was found as it started (`environment`): this
 * machine's PATH has nothing to do with the image's. Its `missing` then names the docker
 * executable, the image or the program not found in it.
 */
export function serviceEnvironmentProblem(
  result: ServiceFailure,
  command: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (result.image !== undefined) return result.environment?.missing ?? null;
  if (result.reason !== 'exited' || result.exitCode !== COMMAND_NOT_FOUND) return null;
  return commandMissing(command, env);
}

/**
 * A service that did not become ready, as agents and the dashboard read it: why, the start
 * command, and the end of its output after a line ending in 「输出末尾：」 / "output:", as
 * `formatCommandFailure` writes it.
 */
export function formatServiceFailure(result: ServiceFailure, command: string): string {
  const seconds = Math.round(result.readyTimeoutMs / 1000);
  const why =
    result.reason === 'exited'
      ? result.exitCode === null
        ? t({ zh: '进程提前退出', en: 'it exited early' })
        : t({
            zh: `进程提前退出，退出码 ${result.exitCode}`,
            en: `it exited early with exit code ${result.exitCode}`,
          })
      : result.reason === 'timeout'
        ? t({
            zh: `${seconds} 秒内没有就绪`,
            en: `it was not ready within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
          })
        : result.reason === 'error'
          ? t({
              zh: `Master 没能启动它：${result.error ?? ''}`,
              en: `the Master could not start it: ${result.error ?? ''}`,
            })
          : t({ zh: '等待被中止', en: 'the wait for it was cut short' });
  const output = `\n\`\`\`\n${result.outputTail}\n\`\`\``;
  return t({
    zh: `服务没有就绪：启动命令 \`${command}\`（${why}）。输出末尾：${output}`,
    en: `The service did not become ready: start command \`${command}\` (${why}). End of the output:${output}`,
  });
}

/**
 * A stage's service in a container that ended by itself while the stage's commands ran
 * (`RunningService.exited`), as agents and the dashboard read it: the service the start command
 * `command` started exited (`exit`), so the verify command `failed`, whose container was to join
 * the service's container's network, could not (docker's 125: `--rm` had removed it). Then the
 * end of the service's output (`outputTail`) after a line ending in 「输出末尾：」 / "output:", as
 * `formatCommandFailure` writes it.
 */
export function formatServiceExited(
  exit: ServiceExit,
  command: string,
  failed: string,
  outputTail: string,
): string {
  const how = exit.signal
    ? t({ zh: `信号 ${exit.signal}`, en: `signal ${exit.signal}` })
    : exit.exitCode !== null
      ? t({ zh: `退出码 ${exit.exitCode}`, en: `exit code ${exit.exitCode}` })
      : null;
  const output = `\n\`\`\`\n${outputTail}\n\`\`\``;
  return t({
    zh: `服务在阶段中途退出了：启动命令 \`${command}\` 起的服务${how ? `（${how}）` : ''}在这一阶段的命令跑完之前就结束了，容器随之删掉。之后的检查命令 \`${failed}\` 要加入服务容器的网络，因为容器已经不在而没能运行（docker 退出码 ${DOCKER_FAILED}）。这不是镜像的问题，要查的是服务为什么退出。服务输出末尾：${output}`,
    en: `The service exited during the stage: the service its start command \`${command}\` started ended${how ? ` (${how})` : ''} before the stage's commands were done, and its container went with it. The verify command \`${failed}\` after that was to join the service container's network, and could not run without the container (docker exit code ${DOCKER_FAILED}). That is no problem of the image: what to look into is why the service exited. End of the service's output:${output}`,
  });
}
