import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FakeAdapter, type FakeContext, type FakeOutcome } from '../src/adapters/fake.js';
import { socketAddress } from '../src/api/server.js';
import {
  type GiteaCommitStatus,
  giteaAuthor,
  giteaChecks,
  giteaReviewVerdict,
} from '../src/gitea/client.js';
import { githubAuthor } from '../src/github/client.js';
import { LABELS } from '../src/github/issues.js';
import { gitlabAuthor } from '../src/gitlab/client.js';
import {
  type ChangeRequest,
  type ChangeRequestStatus,
  type CodeHost,
  forcePushable,
  type HostAuthored,
  type HostCheck,
  type HostComment,
  type HostIssue,
  type LabelDef,
  logTail,
  type ReviewState,
  type ReviewVerdict,
} from '../src/host/code-host.js';
import type { DiskProbe } from '../src/host/disk-watch.js';
import type { KeepAwakeSystem } from '../src/host/keep-awake.js';
import type { SleepWatchTimer } from '../src/host/sleep-watch.js';
import { Master, type MasterOptions } from '../src/master.js';
import type { Repo, Run, RunStatus } from '../src/store/types.js';

export function tmpDir(prefix = 'ares1-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A process that never was, standing in for caffeinate or systemd-inhibit: `kill` ends it as a
 * signal would, `exit` as if it ended by itself.
 */
export class FakeKeepAwakeChild extends EventEmitter {
  /** The signal it was killed with; null when it was not. */
  killedWith: NodeJS.Signals | null = null;
  running = true;
  constructor(
    readonly command: string,
    readonly args: string[],
  ) {
    super();
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (!this.running) return false;
    this.running = false;
    this.killedWith = signal;
    queueMicrotask(() => this.emit('exit', null, signal));
    return true;
  }
  /** Ends by itself, with `code`. */
  exit(code = 1): void {
    if (!this.running) return;
    this.running = false;
    this.emit('exit', code, null);
  }
}

/**
 * Stand-ins for what the lock against sleep uses of the system (MasterOptions.keepAwake): a macOS
 * with caffeinate whose processes are FakeKeepAwakeChild, never started for real, and timers the
 * test fires itself (`fire`).
 */
export function fakeKeepAwake(over: Partial<KeepAwakeSystem> = {}) {
  const children: FakeKeepAwakeChild[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const system: Partial<KeepAwakeSystem> = {
    platform: 'darwin',
    pid: 4242,
    env: { PATH: '/fake/bin' },
    findProgram: (name) => `/fake/bin/${name}`,
    spawn: (command, args) => {
      const child = new FakeKeepAwakeChild(command, args);
      children.push(child);
      return child;
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { cleared: boolean }).cleared = true;
    },
    warn: () => {},
    ...over,
  };
  return {
    system,
    children,
    timers,
    /** The children not ended yet. */
    running: () => children.filter((c) => c.running),
    /** The waits to start the program again not cleared nor fired yet. */
    pending: () => timers.filter((t) => !t.cleared),
    /** Fires the pending waits. */
    fire: () => {
      for (const timer of timers.filter((t) => !t.cleared)) {
        timer.cleared = true;
        timer.fn();
      }
    },
  };
}

/**
 * A stand-in for the timer that looks at the clock to tell that the machine slept
 * (MasterOptions.sleepTimer, SleepWatch's `timer`): it never fires by itself; `tick` fires it.
 */
export function fakeSleepTimer() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const timer: SleepWatchTimer = {
    set: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clear: (entry) => {
      if (entry) (entry as { cleared: boolean }).cleared = true;
    },
  };
  return {
    timer,
    timers,
    /** Whether a timer is set and not cleared. */
    active: () => timers.some((t) => !t.cleared),
    /** Fires the timers not cleared, as their interval would. */
    tick: () => {
      for (const entry of timers.filter((t) => !t.cleared)) entry.fn();
    },
  };
}

export const GiB = 1024 ** 3;

/**
 * A stand-in for how the Master looks at a path's disk (MasterOptions.diskProbe, DiskWatch's
 * `probe`): every path is on disk 1, with 100 GiB left of 500 GiB, unless `mount` put it on
 * another; `room` changes what a disk has left, `remove` makes a path missing.
 */
export function fakeDiskProbe() {
  const disks = new Map<number, { freeBytes: number; totalBytes: number }>([
    [1, { freeBytes: 100 * GiB, totalBytes: 500 * GiB }],
  ]);
  const mounts: { path: string; dev: number }[] = [];
  const missing = new Set<string>();
  /** Every path looked at, in order. */
  const calls: string[] = [];
  const probe: DiskProbe = async (path) => {
    calls.push(path);
    if (missing.has(path)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), {
        code: 'ENOENT',
      });
    }
    const mount = mounts.find((m) => path === m.path || path.startsWith(`${m.path}/`));
    const dev = mount?.dev ?? 1;
    return { dev, ...(disks.get(dev) ?? { freeBytes: 100 * GiB, totalBytes: 500 * GiB }) };
  };
  return {
    probe,
    calls,
    /** Disk `dev` has `freeBytes` left (of `totalBytes`, else what it had). */
    room: (freeBytes: number, dev = 1, totalBytes?: number) => {
      disks.set(dev, {
        freeBytes,
        totalBytes: totalBytes ?? disks.get(dev)?.totalBytes ?? 500 * GiB,
      });
    },
    /** `path` and what is under it are on disk `dev`. */
    mount: (path: string, dev: number) => {
      mounts.unshift({ path, dev });
    },
    /** `path` cannot be looked at: it does not exist. */
    remove: (path: string) => {
      missing.add(path);
    },
    /** `path` can be looked at again. */
    restore: (path: string) => {
      missing.delete(path);
    },
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The variables `env` printed into `file`, one `NAME=value` per line. */
export function readEnvFile(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return env;
}

/** A git repo on branch main with one commit. */
export function initRepo(): string {
  const dir = tmpDir('ares1-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFile(join(dir, 'README.md'), '# test\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

export async function waitFor(
  check: () => boolean,
  what = 'condition',
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** An image the fake docker cannot pull: `docker run` of it fails as docker does, with 125. */
export const FAKE_DOCKER_MISSING_IMAGE = 'ares1-test/missing-image:1';

/**
 * An image without /bin/sh: `docker run` of it fails as docker does when the container's
 * program cannot be found, with 127.
 */
export const FAKE_DOCKER_NO_SHELL_IMAGE = 'ares1-test/no-shell:1';

/** One call of the fake docker (`fakeDocker`). */
export interface FakeDockerCall {
  /** Its arguments, `run`, `rm` or `ps` first. */
  args: string[];
  /** For `run` with `--env-file`: the file's path, content and mode (`0o600`), read as it ran. */
  envFile: { path: string; content: string; mode: number; dirMode: number } | null;
  /**
   * For `run`: the variables `--env NAME`, or a line of the env-file with a name alone, took from
   * the docker CLI's environment.
   */
  byName: Record<string, string>;
  /** The docker CLI's own PATH and HOME. */
  cli: { PATH?: string; HOME?: string };
  /** The docker CLI's own variables whose names start with DOCKER_. */
  cliDocker: Record<string, string>;
  /** The directory it was started in. */
  cwd: string;
}

export interface FakeDocker {
  /** The executable's path, for `CommandContainer.bin` or config.yaml's `bins.docker`. */
  bin: string;
  /** The directory holding it as `docker`, to put first in PATH. */
  dir: string;
  /**
   * A file, not there at first: while it is, every `run` fails as docker's does when its daemon
   * is not running, with 125, once the call is recorded. A command run through it may create it,
   * to have docker fail from then on.
   */
  daemonDown: string;
  /** Its calls so far, oldest first. */
  calls(): FakeDockerCall[];
  /** The `docker run` calls so far, with what they ran. */
  runs(): (FakeDockerCall & FakeDockerRun)[];
  /**
   * Puts a container named `name` with `labels` on its list, as one left behind would be: `ps`
   * lists it until `rm -f` removes it. With `rmFails`, `rm` of it fails as docker's does when it
   * cannot remove a container, and it stays.
   */
  addContainer(
    name: string,
    labels?: Readonly<Record<string, string>>,
    opts?: { rmFails?: boolean },
  ): void;
  /** The names of the containers on its list now, sorted. */
  containers(): string[];
}

/** What a `docker run` call ran (`FakeDocker.runs`). */
export interface FakeDockerRun {
  /** `--name`. */
  name: string;
  image: string;
  /** The script after `/bin/sh -c`. */
  script: string;
  /** `-p` / `--publish`, e.g. `127.0.0.1:4000:4000`; null without one. */
  publish: string | null;
  /** Each `--label` / `-l`, as given (`name=value`). */
  labels: string[];
  /** `--network`, e.g. `container:<name>`; null without one. */
  network: string | null;
}

/**
 * A fake docker CLI, no daemon behind it, written as `docker` in a directory of its own and run
 * by this node (its `#!` line names it, so it does not depend on PATH). Each call is recorded
 * (`calls`) before it does anything. `run` runs its command on this machine, in the directory of
 * `-w`, with only the variables of `--env-file` and `--env` (a bare NAME, on either, from its own
 * environment) and PATH `path` (the image's; default `/usr/bin:/bin`), and exits with its exit
 * code; the image `FAKE_DOCKER_MISSING_IMAGE` fails with 125 and `FAKE_DOCKER_NO_SHELL_IMAGE`
 * with 127, as docker does, and any image with 125 while the file `daemonDown` is there. A
 * service's container (`-p 127.0.0.1:P:P`) listens on this machine: the `PORT` of its env-file
 * is P, so it is at 127.0.0.1:P as the published port would be. It runs in the docker CLI's
 * process group, so stopping that stops it too. A `run` with `--network
 * container:<name>` whose container is not on its list (below) fails as docker's does, with 125
 * and `No such container: <name>.`, once the call is recorded: a service's container is on it
 * while the service runs, and goes with `--rm` when it ends by itself.
 *
 * It keeps a list of containers, one file each: a named container (`--name`) is on it while its
 * `run` runs, with its `--label`s, and stays when the docker CLI is killed, as docker's would;
 * `--rm` takes it off once its command exits by itself. `rm` (`-f`) takes each container named
 * off, passing over those not on it, as docker's `-f` does; a container added with `rmFails`
 * (`addContainer`) stays, and `rm` fails with 1 once the others are off. `ps` lists the names
 * on it, one a line, of those that pass every `--filter`: each `label=<key>` or
 * `label=<key>=<value>` (all of them), and `name=<part>`, a part of the name (any of them).
 * Anything else exits 0.
 */
export function fakeDocker(opts: { path?: string } = {}): FakeDocker {
  const dir = tmpDir('ares1-docker-');
  const bin = join(dir, 'docker');
  const log = join(dir, 'calls.jsonl');
  const listDir = join(dir, 'containers');
  const daemonDown = join(dir, 'daemon-down');
  mkdirSync(listDir);
  const script = `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const { spawnSync } = process.getBuiltinModule('node:child_process');
const LOG = ${JSON.stringify(log)};
const LIST = ${JSON.stringify(listDir)};
const DOWN = ${JSON.stringify(daemonDown)};
const IMAGE_PATH = ${JSON.stringify(opts.path ?? '/usr/bin:/bin')};
const MISSING = ${JSON.stringify(FAKE_DOCKER_MISSING_IMAGE)};
const NO_SHELL = ${JSON.stringify(FAKE_DOCKER_NO_SHELL_IMAGE)};
const args = process.argv.slice(2);
const call = {
  args,
  envFile: null,
  byName: {},
  cli: { PATH: process.env.PATH, HOME: process.env.HOME },
  cliDocker: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('DOCKER_'))),
  cwd: process.cwd(),
};
const listed = () =>
  fs.readdirSync(LIST).sort().map((name) => ({
    name,
    ...JSON.parse(fs.readFileSync(path.join(LIST, name), 'utf8')),
  }));
if (args[0] === 'rm') {
  fs.appendFileSync(LOG, JSON.stringify(call) + '\\n');
  let failed = false;
  for (const name of args.slice(1).filter((arg) => !arg.startsWith('-'))) {
    const file = path.join(LIST, name);
    if (!fs.existsSync(file)) continue;
    if (JSON.parse(fs.readFileSync(file, 'utf8')).rmFails) {
      process.stderr.write('Error response from daemon: cannot remove container "/' + name + '": could not kill: permission denied\\n');
      failed = true;
      continue;
    }
    fs.rmSync(file, { force: true });
  }
  process.exit(failed ? 1 : 0);
}
if (args[0] === 'ps') {
  fs.appendFileSync(LOG, JSON.stringify(call) + '\\n');
  const labels = [];
  const names = [];
  for (let j = 1; j < args.length; j++) {
    if (args[j] !== '--filter' && args[j] !== '-f') continue;
    const filter = args[++j];
    if (filter.startsWith('label=')) labels.push(filter.slice('label='.length));
    else if (filter.startsWith('name=')) names.push(filter.slice('name='.length));
  }
  const labelled = (c, filter) => {
    const at = filter.indexOf('=');
    if (at < 0) return Object.hasOwn(c.labels, filter);
    return c.labels[filter.slice(0, at)] === filter.slice(at + 1);
  };
  for (const c of listed()) {
    if (!labels.every((filter) => labelled(c, filter))) continue;
    if (names.length > 0 && !names.some((part) => c.name.includes(part))) continue;
    process.stdout.write(c.name + '\\n');
  }
  process.exit(0);
}
if (args[0] !== 'run') {
  fs.appendFileSync(LOG, JSON.stringify(call) + '\\n');
  process.exit(0);
}
const takesValue = new Set(${JSON.stringify([...FAKE_DOCKER_VALUE_FLAGS])});
const flags = {};
const named = [];
const labels = {};
let removed = false;
let i = 1;
while (i < args.length && args[i].startsWith('-')) {
  const flag = args[i];
  if (flag === '--rm') removed = true;
  if (!takesValue.has(flag)) { i += 1; continue; }
  if (flag === '--env' || flag === '-e') named.push(args[i + 1]);
  else if (flag === '--label' || flag === '-l') {
    const at = args[i + 1].indexOf('=');
    if (at < 0) labels[args[i + 1]] = '';
    else labels[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
  } else flags[flag] = args[i + 1];
  i += 2;
}
const image = args[i];
const command = args.slice(i + 1);
const env = { PATH: IMAGE_PATH };
const file = flags['--env-file'];
if (file) {
  const content = fs.readFileSync(file, 'utf8');
  const mode = fs.statSync(file).mode & 0o777;
  const dirMode = fs.statSync(path.dirname(file)).mode & 0o777;
  call.envFile = { path: file, content, mode, dirMode };
  for (const line of content.split('\\n')) {
    if (!line) continue;
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
    else if (process.env[line] !== undefined) {
      env[line] = process.env[line];
      call.byName[line] = process.env[line];
    }
  }
}
for (const entry of named) {
  const at = entry.indexOf('=');
  if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  else if (process.env[entry] !== undefined) {
    env[entry] = process.env[entry];
    call.byName[entry] = process.env[entry];
  }
}
fs.appendFileSync(LOG, JSON.stringify(call) + '\\n');
if (fs.existsSync(DOWN)) {
  process.stderr.write('docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n');
  process.exit(125);
}
if (image === MISSING) {
  process.stderr.write("Unable to find image '" + image + "' locally\\ndocker: Error response from daemon: pull access denied for " + image + '\\n');
  process.exit(125);
}
const network = flags['--network'];
if (network && network.startsWith('container:')) {
  const joined = network.slice('container:'.length);
  if (!fs.existsSync(path.join(LIST, joined))) {
    process.stderr.write('docker: Error response from daemon: No such container: ' + joined + '.\\n');
    process.exit(125);
  }
}
if (image === NO_SHELL) {
  process.stderr.write('docker: Error response from daemon: failed to create task: exec: "/bin/sh": stat /bin/sh: no such file or directory\\n');
  process.exit(127);
}
const listFile = flags['--name'] ? path.join(LIST, flags['--name']) : null;
if (listFile) fs.writeFileSync(listFile, JSON.stringify({ labels }));
const ran = spawnSync(command[0], command.slice(1), {
  cwd: flags['-w'] ?? flags['--workdir'],
  env,
  stdio: 'inherit',
});
if (listFile && removed) fs.rmSync(listFile, { force: true });
if (ran.error) {
  process.stderr.write(String(ran.error.message) + '\\n');
  process.exit(127);
}
process.exit(ran.status ?? 1);
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  const calls = (): FakeDockerCall[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeDockerCall)
      : [];
  /** `docker run`'s arguments read as the fake reads them: options, the image, its command. */
  const parseRun = (args: string[]): FakeDockerRun => {
    let name = '';
    let publish: string | null = null;
    let network: string | null = null;
    const labels: string[] = [];
    let i = 1;
    while (i < args.length && (args[i] as string).startsWith('-')) {
      const flag = args[i] as string;
      if (!FAKE_DOCKER_VALUE_FLAGS.has(flag)) {
        i += 1;
        continue;
      }
      const value = args[i + 1] ?? '';
      if (flag === '--name') name = value;
      else if (flag === '-p' || flag === '--publish') publish = value;
      else if (flag === '--label' || flag === '-l') labels.push(value);
      else if (flag === '--network') network = value;
      i += 2;
    }
    // The command after the image: /bin/sh -c <script>.
    return { name, image: args[i] ?? '', script: args[i + 3] ?? '', publish, labels, network };
  };
  return {
    bin,
    dir,
    daemonDown,
    calls,
    runs: () =>
      calls()
        .filter((call) => call.args[0] === 'run')
        .map((call) => ({ ...call, ...parseRun(call.args) })),
    addContainer: (name, labels = {}, add = {}) => {
      writeFileSync(
        join(listDir, name),
        JSON.stringify({ labels, ...(add.rmFails ? { rmFails: true } : {}) }),
      );
    },
    containers: () => readdirSync(listDir).sort(),
  };
}

/** The options of `docker run` the fake docker knows to take a value. */
const FAKE_DOCKER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--name',
  '--user',
  '-u',
  '-v',
  '--volume',
  '-w',
  '--workdir',
  '--env-file',
  '--env',
  '-e',
  '-p',
  '--publish',
  '--label',
  '-l',
  '--network',
]);

/** A fake ssh for git that never answers; see `hangingSsh`. */
export interface HangingSsh {
  /** Resolves once git has started it and its writer. */
  started(): Promise<void>;
  /** Resolves once it and its writer are gone and nothing is written any more; else throws. */
  expectGone(): Promise<void>;
  /** Kills what is left and gives git its own ssh back. */
  cleanup(): void;
}

/**
 * Makes git's ssh (GIT_SSH_COMMAND, in this process's environment until `cleanup`) one that
 * never answers and leaves behind a writer, as a transport helper that keeps writing could: for
 * clones that have to be stopped with everything git started. The writer ignores SIGTERM unless
 * `ignoreTerm` is false, so that only SIGKILL, after the grace, ends it.
 */
export function hangingSsh(opts: { ignoreTerm?: boolean } = {}): HangingSsh {
  const dir = tmpDir('ares1-ssh-');
  const ssh = join(dir, 'ssh');
  const trap = opts.ignoreTerm === false ? '' : "trap '' TERM; ";
  writeFile(
    ssh,
    [
      '#!/bin/sh',
      `echo $$ > "${dir}/ssh.tmp" && mv "${dir}/ssh.tmp" "${dir}/ssh.pid"`,
      `(${trap}while :; do echo x >> "${dir}/written"; sleep 0.02; done) &`,
      `echo $! > "${dir}/writer.tmp" && mv "${dir}/writer.tmp" "${dir}/writer.pid"`,
      'sleep 30',
      '',
    ].join('\n'),
  );
  chmodSync(ssh, 0o755);
  const saved = { cmd: process.env.GIT_SSH_COMMAND, variant: process.env.GIT_SSH_VARIANT };
  process.env.GIT_SSH_COMMAND = ssh;
  process.env.GIT_SSH_VARIANT = 'simple';
  const names = ['ssh.pid', 'writer.pid'];
  const pid = (name: string) => Number(readFileSync(join(dir, name), 'utf8'));
  const alive = (p: number) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  const written = () => readFileSync(join(dir, 'written'), 'utf8');
  return {
    started: () => waitFor(() => existsSync(join(dir, 'writer.pid')), 'the fake ssh to start'),
    async expectGone() {
      for (const name of names)
        await waitFor(() => !alive(pid(name)), `${name} to be reaped`, 2000);
      const before = written();
      await new Promise((r) => setTimeout(r, 200));
      if (written() !== before) throw new Error('the fake ssh’s writer still writes');
    },
    cleanup() {
      for (const [key, value] of [
        ['GIT_SSH_COMMAND', saved.cmd],
        ['GIT_SSH_VARIANT', saved.variant],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const name of names) {
        try {
          process.kill(pid(name), 'SIGKILL');
        } catch {
          // gone already, or never started
        }
      }
    },
  };
}

export const TEST_AGENTS_YAML = `
agents:
  coder:
    cli: fake
    model: coder
  coder2:
    cli: fake
    model: coder2
  reviewer:
    cli: fake
    model: reviewer
`;

export const TEST_WORKFLOW_YAML = `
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
    gate: true
    on_reject: implement
`;

/** TEST_AGENTS_YAML plus `assessor`, the agent of assess stages. */
export const ASSESS_AGENTS_YAML = `${TEST_AGENTS_YAML}
  assessor:
    cli: fake
    model: assessor
`;

/**
 * Requirement assessment → coding → review → merge (no approval, so a Run that goes ahead
 * completes on its own). Same id as TEST_WORKFLOW_YAML.
 */
export const ASSESS_WORKFLOW_YAML = `
id: dev
name: 测试流程
defaults:
  escalate:
    max_retries: 2
    on_agent_error: switch_agent
  max_loops: 3
stages:
  - id: assess
    name: 需求评估
    kind: assess
    agent: assessor
  - id: implement
    name: 编码
    kind: agent
    agent: coder
    inputs: [assessment]
  - id: review
    name: 评审
    kind: review
    agent: reviewer
    inputs: [diff, assessment]
    on_fail: implement
  - id: merge
    name: 合并
    kind: merge
    on_reject: implement
`;

/**
 * Run overrides that make an agent error of a stage wait for a human at once (no automatic
 * retries, no other agent), for tests about what a human does with a blocked Run.
 */
export const blockOnAgentError = (stage = 'implement') => ({
  stages: { [stage]: { escalate: { max_retries: 0, on_agent_error: 'human' } } },
});

/**
 * Run overrides that give the Run a budget of `budgetUsd` and make it wait for a human once the
 * budget is spent (instead of ending, the default) in the agent stages of TEST_WORKFLOW_YAML.
 */
export const blockOverBudget = (budgetUsd: number) => ({
  budget_usd: budgetUsd,
  stages: Object.fromEntries(
    ['implement', 'review'].map((id) => [id, { escalate: { on_budget_exceeded: 'pause' } }]),
  ),
});

export type Script = (ctx: FakeContext) => FakeOutcome | Promise<FakeOutcome>;

export const done = (summary = 'ok'): FakeOutcome => ({
  finalMessage: `完成。\n\`\`\`json\n${JSON.stringify({ status: 'done', summary })}\n\`\`\``,
});

export const review = (issues: { severity: 'must' | 'suggestion'; description: string }[] = []) =>
  ({
    finalMessage: `\`\`\`json\n${JSON.stringify({ summary: issues.length ? '有问题' : '没问题', issues })}\n\`\`\``,
  }) satisfies FakeOutcome;

/** One criterion an acceptance stage's agent checked. */
export interface AcceptanceCheckOutcome {
  criterion: string;
  result: 'pass' | 'fail' | 'skipped';
  evidence: string;
}

/**
 * What an acceptance stage's agent reports. The verdict follows the checks unless given, as the
 * contract requires; give one that disagrees to test an output that is reworked.
 */
export const acceptance = (
  checks: AcceptanceCheckOutcome[] = [
    {
      criterion: 'feature.txt 的内容是 ok',
      result: 'pass',
      evidence: '运行 cat feature.txt，输出 ok',
    },
  ],
  extra: { verdict?: 'pass' | 'fail'; summary?: string } = {},
): FakeOutcome => {
  const verdict = extra.verdict ?? (checks.some((c) => c.result === 'fail') ? 'fail' : 'pass');
  return {
    finalMessage: `\`\`\`json\n${JSON.stringify({
      verdict,
      checks,
      summary: extra.summary ?? (verdict === 'pass' ? '验收通过' : '验收没有通过'),
    })}\n\`\`\``,
  };
};

/** What an assess stage's agent reports. */
export const assessment = (
  verdict: 'go' | 'ask' | 'drop',
  extra: {
    summary?: string;
    questions?: string[];
    suggestions?: string[];
    revisedGoal?: string;
    size?: 'S' | 'M' | 'L';
    difficulty?: 'low' | 'mid' | 'high';
    /** As the agent writes them: the Master cleans them up. */
    touches?: string[];
  } = {},
): FakeOutcome => ({
  finalMessage: `\`\`\`json\n${JSON.stringify({
    verdict,
    summary: extra.summary ?? `评估结论：${verdict}`,
    questions: extra.questions ?? [],
    suggestions: extra.suggestions ?? [],
    ...(extra.revisedGoal ? { revisedGoal: extra.revisedGoal } : {}),
    ...(extra.size ? { size: extra.size } : {}),
    ...(extra.difficulty ? { difficulty: extra.difficulty } : {}),
    ...(extra.touches ? { touches: extra.touches } : {}),
  })}\n\`\`\``,
});

export interface Harness {
  master: Master;
  repoDir: string;
  repo: Repo;
  home: string;
  /** Scripts per fake model; tests replace them freely. */
  scripts: Record<string, Script>;
  fake: FakeAdapter;
  run(goal?: string, overrides?: unknown): Run;
  waitStatus(runId: string, status: RunStatus, timeoutMs?: number): Promise<Run>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** agents.yaml content; defaults to TEST_AGENTS_YAML. */
  agents?: string;
  workflow?: string;
  verifyCommands?: string[];
  setupCommands?: string[];
  home?: string;
  repoDir?: string;
  scripts?: Record<string, Script>;
  /** Dashboard directory; defaults to an empty temp dir so tests never depend on a build. */
  webDir?: string;
  /** config.yaml content; omitted = the default written on first start. */
  config?: string;
  /** In-memory GitHub; the harness never polls it on a timer. */
  github?: CodeHost;
  /** In-memory GitLab (FakeGitLab); the harness never polls it on a timer. */
  gitlab?: CodeHost;
  /** In-memory Gitea (FakeGitea); the harness never polls it on a timer. */
  gitea?: CodeHost;
  /** More Master options (the harness never runs the upgrade timer). */
  master?: Partial<MasterOptions>;
}

/** A Master on a temp home with fake agents (coder, coder2, reviewer) and one registered repo. */
export async function harness(opts: HarnessOptions = {}): Promise<Harness> {
  const home = opts.home ?? tmpDir('ares1-home-');
  writeFile(join(home, 'agents.yaml'), opts.agents ?? TEST_AGENTS_YAML);
  writeFile(join(home, 'workflows', 'dev.yaml'), opts.workflow ?? TEST_WORKFLOW_YAML);
  if (opts.config !== undefined) writeFile(join(home, 'config.yaml'), opts.config);
  const scripts: Record<string, Script> = opts.scripts ?? {
    coder: (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done('写了 feature.txt');
    },
    coder2: (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done('coder2 写了 feature.txt');
    },
    reviewer: () => review(),
  };
  const fake = new FakeAdapter((ctx) => {
    const script = scripts[ctx.input.model];
    if (!script) throw new Error(`no fake script for ${ctx.input.model}`);
    return script(ctx);
  });
  const master = await Master.open({
    home,
    adapters: [fake],
    webDir: opts.webDir ?? join(home, 'no-web'),
    github: opts.github,
    gitlab: opts.gitlab,
    gitea: opts.gitea,
    pollIssues: false,
    upgradeTimer: false,
    notice: () => {},
    // The test notification never runs osascript or notify-send: it "succeeds".
    execFile: (_file, _args, _options, callback) => callback(null),
    // Retry an agent that errored right away.
    agentRetryBackoff: { firstMs: 0, maxMs: 0 },
    // Not the system's temporary directory: going through all of it at each Master the tests
    // open slows them down, and its leftovers are not theirs to remove.
    envFileRoot: home,
    // Never caffeinate or systemd-inhibit for real.
    keepAwake: fakeKeepAwake().system,
    // Never looks at the clock by itself: tests move theirs on by hours, which is no sleep.
    sleepTimer: fakeSleepTimer().timer,
    // Plenty of room on every disk, whatever the test machine has left, and never a look by
    // itself after the one at start: tests of the disks give their own probe and fire the timer.
    diskProbe: fakeDiskProbe().probe,
    diskTimer: fakeSleepTimer().timer,
    // `app.request` makes requests with no connection: from this machine unless a test gives
    // the address, as `app.request(path, init, { incoming: { socket: { remoteAddress } } })`.
    remoteAddress: (c) => socketAddress(c) ?? '127.0.0.1',
    // The default verify command checks for the work a Run adds, which main never has: a recheck
    // on the base commit would find main broken by itself after any rework, and every Run queued
    // after it would wait for a fix. The tests of a target branch broken by itself turn it on.
    recheckBaseline: false,
    ...opts.master,
  });
  const repoDir = opts.repoDir ?? initRepo();
  const repo =
    master.store.findRepo('demo') ??
    master.store.createRepo({
      name: 'demo',
      path: repoDir,
      targetBranch: 'main',
      verifyCommands: opts.verifyCommands ?? ['grep -q ok feature.txt'],
      setupCommands: opts.setupCommands ?? [],
      mergeMode: 'direct',
    });
  return {
    master,
    repoDir,
    repo,
    home,
    scripts,
    fake,
    run: (goal = '添加 feature.txt', overrides?: unknown) =>
      master.engine.createRun({ repo: 'demo', template: 'dev', goal, overrides }),
    waitStatus: async (runId, status, timeoutMs) => {
      await waitFor(
        () => master.store.getRun(runId).status === status,
        `run ${runId} to become ${status} (now ${master.store.getRun(runId).status})`,
        timeoutMs,
      );
      return master.store.getRun(runId);
    },
    close: () => master.close(),
  };
}

/**
 * Who wrote an issue or a comment on FakeGitHub, FakeGitLab or FakeGitea. Each works out
 * `trusted` and `role` from it as its platform's client does: FakeGitHub from `association`
 * (`githubAuthor`), FakeGitLab from `accessLevel` (`gitlabAuthor`), FakeGitea from `permission`
 * (`giteaAuthor`).
 */
export interface FakeAuthor {
  login: string | null;
  /** GitHub's authorAssociation, e.g. OWNER or NONE. */
  association: string;
  /**
   * The author's access level to the project on GitLab, e.g. 30 for Developer; null or omitted
   * for somebody who is no member of it.
   */
  accessLevel?: number | null;
  /**
   * The author's permission on the repo on Gitea, as Gitea names it (read, write, admin, owner);
   * null or omitted for somebody Gitea knows nothing of.
   */
  permission?: string | null;
}

/** The owner of "me/demo"; the Master acts as this account unless a test says otherwise. */
export const OWNER: FakeAuthor = { login: 'me', association: 'OWNER' };

/** Somebody with no relation to the repo, as anybody on a public repo. */
export const STRANGER: FakeAuthor = { login: 'stranger', association: 'NONE' };

/** The owner of FakeGitLab's project; the Master acts as this account there unless told. */
export const GITLAB_OWNER: FakeAuthor = { login: 'me', association: 'OWNER', accessLevel: 50 };

/** A Developer of FakeGitLab's project: the lowest level GitLab lets push, trusted. */
export const GITLAB_DEVELOPER: FakeAuthor = {
  login: 'dev',
  association: 'DEVELOPER',
  accessLevel: 30,
};

/** A Guest of FakeGitLab's project: a member, but one who cannot push, so not trusted. */
export const GITLAB_GUEST: FakeAuthor = { login: 'guest', association: 'GUEST', accessLevel: 10 };

/** A Reporter of FakeGitLab's project: may review merge requests, cannot push, not trusted. */
export const GITLAB_REPORTER: FakeAuthor = {
  login: 'reporter',
  association: 'REPORTER',
  accessLevel: 20,
};

/** Somebody who is no member of FakeGitLab's project. */
export const GITLAB_STRANGER: FakeAuthor = {
  login: 'stranger',
  association: 'NONE',
  accessLevel: null,
};

/**
 * An owner of FakeGitea's repo (of the organization it belongs to); the Master acts as this
 * account there unless told.
 */
export const GITEA_OWNER: FakeAuthor = { login: 'me', association: 'OWNER', permission: 'owner' };

/** A collaborator with write on FakeGitea's repo: may push, trusted. */
export const GITEA_WRITER: FakeAuthor = {
  login: 'writer',
  association: 'WRITE',
  permission: 'write',
};

/** A collaborator with read on FakeGitea's repo: cannot push, not trusted. */
export const GITEA_READER: FakeAuthor = {
  login: 'reader',
  association: 'READ',
  permission: 'read',
};

/** Somebody with no permission on FakeGitea's repo, as anybody on a public one. */
export const GITEA_STRANGER: FakeAuthor = {
  login: 'stranger',
  association: 'NONE',
  permission: null,
};

/**
 * What tells the code hosts FakeGitHub keeps in memory apart: the project its issues are in, the
 * links to them, how an author is judged, and who writes what a test adds without an author.
 */
interface FakePlatform {
  /**
   * The project, as the platform names it: "me/demo", a GitLab path like "grp/sub/demo", or a
   * Gitea repo like "org/demo".
   */
  project: string;
  /** Link to issue #`number`. */
  issueUrl(number: number): string;
  /** Link to pull request #`number`. */
  pullUrl(number: number): string;
  /** Who wrote something, as the platform's client works it out. */
  authored(author: FakeAuthor): HostAuthored;
  /** The project's owner. */
  owner: FakeAuthor;
}

const GITHUB_PLATFORM: FakePlatform = {
  project: 'me/demo',
  issueUrl: (n) => `https://github.com/me/demo/issues/${n}`,
  pullUrl: (n) => `https://github.com/me/demo/pull/${n}`,
  authored: (a) => githubAuthor(a.login, a.association),
  owner: OWNER,
};

/**
 * An issue as FakeGitHub keeps it: the comment bodies as strings, so tests read and add them
 * directly, and who wrote each beside them.
 */
export interface FakeIssue extends Omit<HostIssue, 'comments'> {
  comments: string[];
  /** Authors of `comments` by index; a comment without one was written by the project's owner. */
  commentAuthors: (FakeAuthor | undefined)[];
}

/**
 * A pull request as FakeGitHub keeps it: what the client returns, with what it was opened with
 * and the comments posted on it.
 */
export interface FakePull extends ChangeRequestStatus {
  title: string;
  body: string;
  /** Comment bodies, oldest first: those `closeChangeRequest` posted. */
  comments: string[];
}

/**
 * A review a human submits on FakeGitHub's or FakeGitea's pull request or FakeGitLab's merge
 * request (`reviewPull`); its author is judged as for any FakeAuthor, by `association` on GitHub,
 * by `accessLevel` on GitLab and by `permission` on Gitea.
 */
export interface FakeReview {
  /** Login; null for a deleted account. */
  author: string | null;
  /** GitHub's authorAssociation, e.g. OWNER or NONE. */
  association: string;
  /** The reviewer's access level to GitLab's project, e.g. 30 for Developer; null: no member. */
  accessLevel?: number | null;
  /** The reviewer's permission on Gitea's repo, e.g. write; null: none. */
  permission?: string | null;
  state: ReviewState;
  body: string;
  /** The commit reviewed; defaults to the pull request's head. */
  commit?: string | null;
  /**
   * The pull request's review verdict afterwards; when omitted, left as it is, but on FakeGitea
   * worked out from all its reviews as the Gitea client does.
   */
  reviewVerdict?: ReviewVerdict | null;
}

/**
 * A review comment a human writes on a line of FakeGitHub's or FakeGitea's pull request or
 * FakeGitLab's merge request (`commentPull`), its author judged as in FakeReview.
 */
export interface FakeReviewComment {
  author: string | null;
  association: string;
  /** The author's access level to GitLab's project; null: no member. */
  accessLevel?: number | null;
  /** The author's permission on Gitea's repo; null: none. */
  permission?: string | null;
  path: string;
  line: number | null;
  body: string;
  /** The commit it applies to; defaults to the pull request's head. */
  commit?: string | null;
}

/** Issues a merged pull request's body closes on GitHub: "Closes #3", "fixes #4", ... */
const CLOSING_REFS = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;

/**
 * GitHub in memory: issues of one repo, "me/demo". FakeGitLab and FakeGitea are the same with
 * their platform's project path, links and trust.
 */
export class FakeGitHub implements CodeHost {
  readonly issues = new Map<number, FakeIssue>();
  readonly labelDefs = new Map<string, LabelDef>();
  /** Every call, e.g. "comment #3". */
  readonly calls: string[] = [];
  /** The projects the calls named, e.g. "me/demo": only this platform's should be. */
  readonly projects = new Set<string>();
  /** When set, every call throws this message. */
  failWith: string | null = null;
  /** Calls named as in `calls` (e.g. "list not_planned") that throw the message given. */
  readonly failing = new Map<string, string>();
  /** The account the Master acts as: it writes the Master's comments and issues. */
  master: FakeAuthor;
  private next = 1;

  constructor(private readonly platform: FakePlatform = GITHUB_PLATFORM) {
    this.master = platform.owner;
  }

  /** The project the issues are in, as the platform names it. */
  get project(): string {
    return this.platform.project;
  }

  /** Record a call, and the project it named; throws when the test makes it fail. */
  private call(what: string, project?: string): void {
    this.calls.push(what);
    if (project !== undefined) this.projects.add(project);
    const message = this.failWith ?? this.failing.get(what);
    if (message) throw new Error(message);
  }

  /** An issue written by a human, the repo's owner unless `author` says otherwise. */
  add(issue: { title: string; body?: string; labels?: string[]; author?: FakeAuthor }): FakeIssue {
    const number = this.next++;
    const author = issue.author ?? this.platform.owner;
    const created: FakeIssue = {
      number,
      title: issue.title,
      body: issue.body ?? '',
      state: 'open',
      stateReason: null,
      labels: issue.labels ?? [],
      url: this.platform.issueUrl(number),
      ...this.platform.authored(author),
      comments: [],
      commentAuthors: [],
    };
    this.issues.set(number, created);
    return created;
  }

  /** A comment on issue #number written by `author`, as a human writes it on GitHub. */
  commentAs(number: number, author: FakeAuthor, body: string): void {
    const issue = this.get(number);
    issue.commentAuthors[issue.comments.length] = author;
    issue.comments.push(body);
  }

  get(number: number): FakeIssue {
    const issue = this.issues.get(number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  /** The issue as the GitHub client returns it, with or without its comments. */
  private view(issue: FakeIssue, withComments: boolean): HostIssue {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      stateReason: issue.stateReason,
      labels: [...issue.labels],
      url: issue.url,
      author: issue.author,
      trusted: issue.trusted,
      role: issue.role,
      comments: withComments ? this.commentsOf(issue) : [],
    };
  }

  private commentsOf(issue: FakeIssue): HostComment[] {
    return issue.comments.map((body, i) => {
      const author = issue.commentAuthors[i] ?? this.platform.owner;
      return { body, ...this.platform.authored(author) };
    });
  }

  async resolveRepo(): Promise<string> {
    this.call('resolveRepo');
    return this.platform.project;
  }

  async viewer(): Promise<string> {
    this.call('viewer');
    if (!this.master.login) throw new Error('the Master has no login');
    return this.master.login;
  }

  async ensureLabels(repo: string, labels: readonly LabelDef[]): Promise<void> {
    this.call('ensureLabels', repo);
    for (const l of labels) this.labelDefs.set(l.name, l);
  }

  async listIssues(
    repo: string,
    q: { state: 'open' | 'closed'; label?: string; limit: number; comments?: boolean },
  ): Promise<HostIssue[]> {
    this.call(`list ${q.state}${q.label ? ` ${q.label}` : ''}`, repo);
    return [...this.issues.values()]
      .filter((i) => i.state === q.state && (!q.label || i.labels.includes(q.label)))
      .sort((a, b) => b.number - a.number)
      .slice(0, q.limit)
      .map((i) => this.view(i, q.comments === true));
  }

  async listNotPlannedIssues(repo: string, q: { limit: number }): Promise<HostIssue[]> {
    this.call('list not_planned', repo);
    return [...this.issues.values()]
      .filter((i) => i.state === 'closed' && i.stateReason === 'not_planned')
      .sort((a, b) => b.number - a.number)
      .slice(0, q.limit)
      .map((i) => this.view(i, true));
  }

  async createIssue(
    repo: string,
    issue: { title: string; body: string; labels: string[] },
  ): Promise<{ number: number; url: string }> {
    this.call(`create ${issue.title}`, repo);
    const created = this.add({ ...issue, author: this.master });
    return { number: created.number, url: created.url };
  }

  async editIssue(repo: string, number: number, edit: { body: string }): Promise<void> {
    this.call(`editIssue #${number}`, repo);
    this.get(number).body = edit.body;
  }

  async getIssue(repo: string, number: number): Promise<HostIssue> {
    this.call(`getIssue #${number}`, repo);
    return this.view(this.get(number), false);
  }

  async getLabels(repo: string, number: number): Promise<string[]> {
    this.call(`getLabels #${number}`, repo);
    return [...this.get(number).labels];
  }

  async setLabels(repo: string, number: number, labels: string[]): Promise<void> {
    this.call(`setLabels #${number} ${labels.join(',')}`, repo);
    this.get(number).labels = [...labels];
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    this.call(`comment #${number}`, repo);
    this.commentAs(number, this.master, body);
  }

  /** Branch heads pushed, in order. */
  readonly pushes: string[] = [];

  /** The Runs' branches (ares1/...) on GitHub and the commits they point at, as pushed. */
  readonly remoteBranches = new Map<string, string>();

  async push(
    path: string,
    repo: string,
    branch: string,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    this.call(`push ${branch}`, repo);
    if (opts.force && !forcePushable(branch)) throw new Error(`push ${branch}: no force allowed`);
    const head = execFileSync('git', ['rev-parse', branch], { cwd: path, encoding: 'utf8' }).trim();
    if (branch.startsWith('ares1/')) {
      // A Run's branch, kept apart from the target branch's remoteHead and pushes.
      const before = this.remoteBranches.get(branch);
      if (before !== undefined && !opts.force) {
        const ff = spawnSync('git', ['merge-base', '--is-ancestor', before, head], { cwd: path });
        if (ff.status !== 0) throw new Error(`push ${branch} rejected: not a fast-forward`);
      }
      this.remoteBranches.set(branch, head);
      // An open pull request from the branch follows it, as on GitHub. Its checks are those of
      // the head commit: a new head has none until a test sets them. Whether it merges into its
      // base is worked out again: unknown until a test says.
      for (const pull of this.pulls.values()) {
        if (pull.state === 'open' && pull.headRefName === branch && pull.headRefOid !== head) {
          pull.headRefOid = head;
          pull.checks = [];
          pull.mergeable = null;
        }
      }
      return;
    }
    if (this.remoteMissing) {
      // The push creates the branch on GitHub.
      this.remoteMissing = false;
      this.remoteHead = head;
    } else if (this.remoteHead !== null) {
      // GitHub refuses what is not a fast-forward of what it has.
      const ff = spawnSync('git', ['merge-base', '--is-ancestor', this.remoteHead, head], {
        cwd: path,
      });
      if (ff.status !== 0) throw new Error(`push ${branch} rejected: not a fast-forward`);
      this.remoteHead = head;
    }
    this.pushes.push(head);
  }

  /**
   * The commit the branch points at on GitHub, as `fetch` returns it; null: the local branch's
   * current commit, as if GitHub had what the clone has. The commit must exist in the clone.
   */
  remoteHead: string | null = null;

  /** GitHub has no such branch yet (a new, empty repo): fetch finds none, a push creates it. */
  remoteMissing = false;

  async fetch(path: string, repo: string, branch: string): Promise<string | null> {
    this.call(`fetch ${branch}`, repo);
    if (this.remoteMissing) return null;
    if (this.remoteHead !== null) return this.remoteHead;
    return execFileSync('git', ['rev-parse', branch], { cwd: path, encoding: 'utf8' }).trim();
  }

  async listComments(repo: string, number: number): Promise<HostComment[]> {
    this.call(`listComments #${number}`, repo);
    return this.commentsOf(this.get(number));
  }

  async close(repo: string, number: number, reason: 'completed' | 'not_planned'): Promise<void> {
    this.call(`close #${number} ${reason}`, repo);
    const issue = this.get(number);
    issue.state = 'closed';
    issue.stateReason = reason;
  }

  /** Pull requests by number; numbered from the same counter as issues, as on GitHub. */
  readonly pulls = new Map<number, FakePull>();

  pull(number: number): FakePull {
    const pull = this.pulls.get(number);
    if (!pull) throw new Error(`no pull request #${number}`);
    return pull;
  }

  async findOpenChangeRequest(repo: string, head: string): Promise<ChangeRequest | null> {
    this.call(`findPull ${head}`, repo);
    const open = [...this.pulls.values()].find((p) => p.state === 'open' && p.headRefName === head);
    return open ? pullView(open) : null;
  }

  async createChangeRequest(
    repo: string,
    pr: { head: string; base: string; title: string; body: string },
  ): Promise<{ number: number; url: string }> {
    this.call(`createPull ${pr.head}`, repo);
    // GitHub refuses a pull request from a branch it does not have, or a second open one.
    const headRefOid = this.remoteBranches.get(pr.head);
    if (headRefOid === undefined) throw new Error(`no branch ${pr.head} on GitHub`);
    const open = [...this.pulls.values()].some(
      (p) => p.state === 'open' && p.headRefName === pr.head && p.baseRefName === pr.base,
    );
    if (open) throw new Error(`a pull request for ${pr.head} already exists`);
    const number = this.next++;
    const url = this.platform.pullUrl(number);
    this.pulls.set(number, {
      number,
      url,
      state: 'open',
      mergeable: true,
      mergeCommit: null,
      headRefName: pr.head,
      baseRefName: pr.base,
      headRefOid,
      reviewVerdict: null,
      reviews: [],
      reviewComments: [],
      checks: [],
      title: pr.title,
      body: pr.body,
      comments: [],
    });
    return { number, url };
  }

  async getChangeRequest(repo: string, number: number): Promise<ChangeRequestStatus> {
    this.call(`getPull #${number}`, repo);
    return pullStatusView(this.pull(number));
  }

  /** As gh does: refused once merged, nothing done once closed, else commented on and closed. */
  async closeChangeRequest(repo: string, number: number, comment: string): Promise<void> {
    this.call(`closePull #${number}`, repo);
    const pull = this.pull(number);
    if (pull.state === 'merged') throw new Error(`pull request #${number} was already merged`);
    if (pull.state === 'closed') return;
    pull.comments.push(comment);
    pull.state = 'closed';
  }

  /**
   * A human submits a review on the pull request, on its head commit unless `commit` says
   * otherwise; `reviewVerdict`, when given, is what GitHub makes of the reviews afterwards.
   */
  reviewPull(number: number, review: FakeReview): void {
    const pull = this.pull(number);
    pull.reviews.push({
      ...this.authoredBy(review),
      state: review.state,
      body: review.body,
      commit: review.commit === undefined ? pull.headRefOid : review.commit,
      submittedAt: review.state === 'pending' ? null : new Date().toISOString(),
    });
    if (review.reviewVerdict !== undefined) pull.reviewVerdict = review.reviewVerdict;
  }

  /** A human comments on a line of the pull request's changes, of its head unless told. */
  commentPull(number: number, comment: FakeReviewComment): void {
    const pull = this.pull(number);
    pull.reviewComments.push({
      ...this.authoredBy(comment),
      path: comment.path,
      line: comment.line,
      body: comment.body,
      commit: comment.commit === undefined ? pull.headRefOid : comment.commit,
    });
  }

  /** Who wrote a review or a line comment, judged as the platform's client does. */
  private authoredBy(by: {
    author: string | null;
    association: string;
    accessLevel?: number | null;
    permission?: string | null;
  }): HostAuthored {
    return this.platform.authored({
      login: by.author,
      association: by.association,
      accessLevel: by.accessLevel,
      permission: by.permission,
    });
  }

  /**
   * The checks of the pull request's head commit, as CI reports them; on GitLab, the jobs of the
   * merge request's head pipeline.
   */
  setChecks(number: number, checks: readonly HostCheck[]): void {
    this.pull(number).checks = checks.map((c) => ({ ...c }));
  }

  /** The checks of commits by sha, as CI reports them (`setCommitChecks`). */
  private readonly commitCheckResults = new Map<string, HostCheck[]>();

  /**
   * The checks of commit `sha`, as CI reports them: on GitHub its check runs and commit statuses,
   * on GitLab the jobs of its latest pipeline. A commit none were set for has none.
   */
  setCommitChecks(sha: string, checks: readonly HostCheck[]): void {
    this.commitCheckResults.set(
      sha,
      checks.map((c) => ({ ...c })),
    );
  }

  async commitChecks(repo: string, sha: string): Promise<HostCheck[]> {
    this.call(`commitChecks ${sha}`, repo);
    return (this.commitCheckResults.get(sha) ?? []).map((c) => ({ ...c }));
  }

  /** The logs of checks by their names, as CI wrote them (`setCheckLog`). */
  private readonly checkLogs = new Map<string, string>();

  /**
   * The log CI wrote for the checks named `name`, whose end `checkLogTail` gives as the clients
   * do (`logTail`); null: none the client can read, as for a commit status.
   */
  setCheckLog(name: string, log: string | null): void {
    if (log === null) this.checkLogs.delete(name);
    else this.checkLogs.set(name, log);
  }

  async checkLogTail(repo: string, check: HostCheck): Promise<string | null> {
    this.call(`checkLogTail ${check.name}`, repo);
    const log = this.checkLogs.get(check.name);
    return log === undefined ? null : logTail(log);
  }

  /** What GitHub makes of the reviews, e.g. after a human dismissed one. */
  setReviewVerdict(number: number, value: ReviewVerdict | null): void {
    this.pull(number).reviewVerdict = value;
  }

  /**
   * A human merges the pull request on GitHub: its base branch there moves to `commit` (which
   * must exist in the clone, as for `remoteHead`), and the issues its body closes ("Closes #N")
   * are closed as completed, unless `closeIssues` is false: a GitLab project or a Gitea repo can
   * have closing issues automatically turned off.
   */
  mergePull(number: number, commit: string, opts: { closeIssues?: boolean } = {}): void {
    const pull = this.pull(number);
    pull.state = 'merged';
    pull.mergeable = null;
    pull.mergeCommit = commit;
    this.remoteMissing = false;
    this.remoteHead = commit;
    if (opts.closeIssues === false) return;
    for (const [, ref] of pull.body.matchAll(CLOSING_REFS)) {
      const issue = this.issues.get(Number(ref));
      if (issue && issue.state === 'open') {
        issue.state = 'closed';
        issue.stateReason = 'completed';
      }
    }
  }

  /** A human closes the pull request on GitHub without merging it. */
  closePull(number: number): void {
    this.pull(number).state = 'closed';
  }
}

/**
 * GitLab in memory: the issues of one project on a multi-level path, "grp/sub/demo" unless told,
 * linked as GitLab does (https://<host>/<path>/-/issues/<n>), their authors judged as the GitLab
 * client does, by their access level to the project (`gitlabAuthor`: Developer and up trusted),
 * also those of reviews and line comments on its merge requests. Otherwise FakeGitHub's: the
 * calls, the projects they named, the pushes and fetches, and the merge requests as its pull
 * requests, numbered from the same counter as the issues (GitLab numbers them apart; nothing the
 * Master does depends on it).
 */
export class FakeGitLab extends FakeGitHub {
  constructor(project = 'grp/sub/demo', host = 'gitlab.com') {
    super({
      project,
      issueUrl: (n) => `https://${host}/${project}/-/issues/${n}`,
      pullUrl: (n) => `https://${host}/${project}/-/merge_requests/${n}`,
      authored: (a) => gitlabAuthor(a.login, a.accessLevel ?? null),
      owner: GITLAB_OWNER,
    });
  }
}

/**
 * Gitea in memory: the issues of one repo, "org/demo" on https://gitea.example.com unless told,
 * linked as Gitea does (<url>/<owner>/<name>/issues/<n>), their authors judged as the Gitea client
 * does, by their permission on the repo (`giteaAuthor`: write and up trusted). Gitea closes an
 * issue without a reason, so one the Master closes as not planned carries LABELS.notPlanned, as
 * the client leaves it (and one closed as completed loses it). Pull requests are FakeGitHub's,
 * linked as Gitea does (<url>/<owner>/<name>/pulls/<n>), numbered from the issues' counter as
 * Gitea does: opened, found, closed and merged (`mergePull` closing the issues of the body's
 * "Closes #N"), with reviews and line comments whose authors are judged by their permission, and
 * a conflict as `mergeable` false. Gitea gives no verdict on the reviews, so the one here is the
 * client's own (`giteaReviewVerdict`) unless a test sets it. A commit's CI is set as its commit
 * statuses (`setCommitStatuses`), made checks as the client makes them, and a check's log is read
 * only where the client could read one (its `logRef`); a pull request's checks, the statuses of
 * its head commit, are set apart (`setPullStatuses`). Otherwise FakeGitHub's: the calls, the repos
 * they named, the pushes and fetches.
 */
export class FakeGitea extends FakeGitHub {
  constructor(
    project = 'org/demo',
    readonly url = 'https://gitea.example.com',
  ) {
    super({
      project,
      issueUrl: (n) => `${url}/${project}/issues/${n}`,
      pullUrl: (n) => `${url}/${project}/pulls/${n}`,
      authored: (a) => giteaAuthor(a.login, a.permission ?? null),
      owner: GITEA_OWNER,
    });
  }

  /**
   * A human submits a review on the pull request, as on FakeGitHub. Its verdict afterwards is what
   * the Gitea client makes of all its reviews (`giteaReviewVerdict`), unless `reviewVerdict` is
   * given.
   */
  override reviewPull(number: number, review: FakeReview): void {
    super.reviewPull(number, review);
    if (review.reviewVerdict !== undefined) return;
    const pull = this.pull(number);
    pull.reviewVerdict = giteaReviewVerdict(pull.reviews);
  }

  /**
   * The commit statuses of commit `sha`, the latest of each context among them, as Gitea gives
   * them: the checks of the commit are what the client makes of them (`giteaChecks`), linked
   * against this Gitea's address.
   */
  setCommitStatuses(sha: string, statuses: readonly GiteaCommitStatus[]): void {
    this.setCommitChecks(sha, giteaChecks(statuses, { url: this.url, repo: this.project, sha }));
  }

  /**
   * The commit statuses of the pull request's head commit as it is now, which are its checks as
   * the client makes them (`giteaChecks`); a new head has none until a test sets them.
   */
  setPullStatuses(number: number, statuses: readonly GiteaCommitStatus[]): void {
    const sha = this.pull(number).headRefOid;
    this.setChecks(number, giteaChecks(statuses, { url: this.url, repo: this.project, sha }));
  }

  /** As the client: no log for a check that leads to no job of Gitea Actions. */
  override async checkLogTail(repo: string, check: HostCheck): Promise<string | null> {
    const log = await super.checkLogTail(repo, check);
    return check.logRef ? log : null;
  }

  override async close(
    repo: string,
    number: number,
    reason: 'completed' | 'not_planned',
  ): Promise<void> {
    await super.close(repo, number, reason);
    const issue = this.get(number);
    const others = issue.labels.filter((l) => l !== LABELS.notPlanned);
    issue.labels = reason === 'not_planned' ? [...others, LABELS.notPlanned] : others;
  }

  /** A human closes the issue as not planned on Gitea: closes it and adds LABELS.notPlanned. */
  closeAsNotPlanned(number: number): void {
    const issue = this.get(number);
    issue.state = 'closed';
    issue.stateReason = 'not_planned';
    if (!issue.labels.includes(LABELS.notPlanned)) issue.labels.push(LABELS.notPlanned);
  }
}

/** A pull request as the GitHub client returns it: a copy, without what FakeGitHub adds. */
function pullView(pull: FakePull): ChangeRequest {
  return {
    number: pull.number,
    url: pull.url,
    state: pull.state,
    mergeable: pull.mergeable,
    mergeCommit: pull.mergeCommit,
    headRefName: pull.headRefName,
    baseRefName: pull.baseRefName,
  };
}

/**
 * A pull request as `getChangeRequest` returns it: a deep copy, without what FakeGitHub adds. Its
 * review comments are read only while it is open, as GhCli does.
 */
function pullStatusView(pull: FakePull): ChangeRequestStatus {
  return {
    ...pullView(pull),
    headRefOid: pull.headRefOid,
    reviewVerdict: pull.reviewVerdict,
    reviews: pull.reviews.map((r) => ({ ...r })),
    reviewComments: pull.state === 'open' ? pull.reviewComments.map((c) => ({ ...c })) : [],
    checks: pull.checks.map((c) => ({ ...c })),
  };
}
