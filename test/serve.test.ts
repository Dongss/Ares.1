import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { serviceContainerName, trialServiceContainerName } from '../src/config/flow.js';
import { setLang } from '../src/i18n.js';
import {
  bootId,
  formatServiceFailure,
  freePort,
  type LeftoverServiceContainersOptions,
  type LeftoverServiceGroupsOptions,
  type ListedProcess,
  leftoverGroupAction,
  leftoverServiceGroupsWarning,
  listProcesses,
  removeLeftoverServiceContainers,
  type ServiceContainer,
  type ServiceFailure,
  type ServiceGroupRecord,
  type ServiceOptions,
  type ServiceResult,
  serviceContainerLabels,
  serviceEnvironmentProblem,
  serviceGroupRecordPath,
  startService,
  sweepLeftoverServiceGroups,
} from '../src/verify/serve.js';
import {
  FAKE_DOCKER_MISSING_IMAGE,
  FAKE_DOCKER_NO_SHELL_IMAGE,
  type FakeDocker,
  type FakeDockerCall,
  fakeDocker,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

// These tests start real processes through /bin/sh and rely on POSIX process groups
// (macOS and Linux).

/** Set: `createServer` of node:net throws it, so that no free port can be picked. */
const net = vi.hoisted(() => ({ refuse: null as Error | null }));
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      if (net.refuse) throw net.refuse;
      return actual.createServer(...args);
    },
  };
});

const dirs: string[] = [];
/** Services started by a test; whatever is left of them is stopped after each test. */
const services: ServiceResult[] = [];
/** Process groups a test learned of; whatever is left of them is killed after each test. */
const groups: number[] = [];

afterEach(async () => {
  setLang('zh');
  net.refuse = null;
  for (const service of services.splice(0)) if (service.ok) await service.stop();
  for (const pgid of groups.splice(0)) signal(-pgid, 'SIGKILL');
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function signal(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Whether the process group `pgid` has no process left: kill(-pgid, 0) fails with ESRCH. */
function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function alive(pid: number): boolean {
  return signal(pid, 0);
}

/**
 * A worktree with `server.mjs`: an HTTP server on 127.0.0.1:$PORT answering every request with
 * $STATUS (default 200) and a body naming its port and the service variables it got. It prints
 * a line when it starts and when it listens, waits $DELAY_MS before listening, ignores SIGTERM
 * when $IGNORE_TERM is set, and exits by itself with 4 once the file $EXIT_ON names appears.
 */
function worktree(): string {
  const dir = tmpDir('ares1-serve-');
  dirs.push(dir);
  writeFile(
    join(dir, 'server.mjs'),
    `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
const status = Number(process.env.STATUS ?? 200);
if (process.env.IGNORE_TERM) process.on('SIGTERM', () => console.log('ignoring SIGTERM'));
if (process.env.EXIT_ON) {
  setInterval(() => {
    if (!existsSync(process.env.EXIT_ON)) return;
    console.log('exiting by itself');
    process.exit(4);
  }, 20);
}
console.log('server starting');
setTimeout(() => {
  createServer((req, res) => {
    res.statusCode = status;
    res.end(\`port=\${process.env.PORT} url=\${process.env.ARES1_SERVICE_URL} ci=\${process.env.CI} path=\${req.url}\`);
  }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('server listening'));
}, Number(process.env.DELAY_MS ?? 0));
`,
  );
  return dir;
}

const NODE = JSON.stringify(process.execPath);

async function start(dir: string, opts: Partial<ServiceOptions> = {}): Promise<ServiceResult> {
  const result = await startService({
    command: `${NODE} server.mjs`,
    cwd: dir,
    env: process.env,
    logPath: join(dir, 'logs', 'serve.log'),
    readyPath: '/',
    readyTimeoutMs: 10_000,
    pollIntervalMs: 50,
    killGraceMs: 300,
    ...opts,
  });
  services.push(result);
  return result;
}

function ready(result: ServiceResult): Extract<ServiceResult, { ok: true }> {
  if (!result.ok) throw new Error(`service not ready: ${JSON.stringify(result)}`);
  return result;
}

function failed(result: ServiceResult): ServiceFailure {
  if (result.ok) throw new Error(`service unexpectedly ready at ${result.url}`);
  return result;
}

/** The pid a command wrote to `file`, waiting for it to be written. */
async function readPid(file: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    try {
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (pid > 0) return pid;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no pid in ${file}`);
}

describe('freePort', () => {
  it('returns a port on 127.0.0.1 that can be listened on', async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    await new Promise((r) => server.close(r));
  });
});

describe('startService', () => {
  it('starts the service on a free port, waits until it answers, and logs its output', async () => {
    const dir = worktree();
    const service = ready(await start(dir, { readyPath: '/health', env: { ...process.env } }));

    expect(service.container).toBeNull();
    expect(service.url).toBe(`http://127.0.0.1:${service.port}`);
    expect(service.env).toEqual({
      PORT: String(service.port),
      ARES1_SERVICE_URL: service.url,
    });
    const body = await (await fetch(`${service.url}/x`)).text();
    expect(body).toBe(`port=${service.port} url=${service.url} ci=1 path=/x`);

    await service.stop();
    expect(groupGone(service.pid)).toBe(true);
    // Its output up to the stop, without the log's own lines.
    expect(service.outputTail()).toBe('server starting\nserver listening\n');
    const log = readFileSync(join(dir, 'logs', 'serve.log'), 'utf8');
    expect(log.startsWith(`$ ${NODE} server.mjs\n`)).toBe(true);
    expect(log).toContain('server starting');
    expect(log).toContain('server listening');
    expect(log).toMatch(/\[stopped, (signal SIGTERM|exit \d+)\]\n$/);
    await expect(fetch(service.url)).rejects.toThrow();
  });

  it('masks the secrets in its log and output tails, a value cut between pieces of output too', async () => {
    const dir = worktree();
    const value = 'sk-live-0123456789';
    const logPath = join(dir, 'logs', 'serve.log');
    const service = ready(
      await start(dir, {
        // The value comes out in two pieces, the pause between them making two chunks of output.
        command: `printf 'key=sk-live-01'; sleep 0.3; printf '23456789 ok\\n'; echo "$TOKEN"; exec ${NODE} server.mjs # ${value}`,
        env: { ...process.env, TOKEN: value },
        secrets: [value],
        logPath,
      }),
    );
    expect(service.outputTail()).toBe('key=*** ok\n***\nserver starting\nserver listening\n');
    await service.stop();
    const log = readFileSync(logPath, 'utf8');
    expect(log).not.toContain(value);
    expect(log).not.toContain('\nkey=sk-live-01');
    expect(log).toContain(`server.mjs # ***\nkey=*** ok\n***\nserver starting\n`);
    expect(log).toMatch(/\[ready after \d+ms at http:\/\/127\.0\.0\.1:\d+\]\n/);
    expect(log).toMatch(/\[stopped, (signal SIGTERM|exit \d+)\]\n$/);

    // A service that does not become ready: its failure's output tail too.
    const failure = failed(
      await start(dir, {
        command: `printf 'key=sk-live-01'; sleep 0.3; echo '23456789'; exit 3`,
        secrets: [value],
        logPath,
      }),
    );
    expect(failure.outputTail).toBe('key=***\n');
    expect(readFileSync(logPath, 'utf8')).toContain('key=***\n\n[exited before ready, exit 3]');
  });

  it('waits for a service that takes a while to listen', async () => {
    const dir = worktree();
    const started = Date.now();
    const service = ready(await start(dir, { command: `DELAY_MS=500 ${NODE} server.mjs` }));
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect((await fetch(service.url)).status).toBe(200);
  });

  it('counts any answer below 500 as ready, a 404 too', async () => {
    const dir = worktree();
    const service = ready(await start(dir, { command: `STATUS=404 ${NODE} server.mjs` }));
    expect((await fetch(service.url)).status).toBe(404);
  });

  it('does not count a 500 as ready: it waits until the timeout and stops the service', async () => {
    const dir = worktree();
    const pidFile = join(dir, 'pid');
    const started = Date.now();
    const result = failed(
      await start(dir, {
        command: `echo $$ > pid; STATUS=500 exec ${NODE} server.mjs`,
        readyTimeoutMs: 1000,
      }),
    );
    const pid = await readPid(pidFile);
    groups.push(pid);

    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(result.reason).toBe('timeout');
    expect(result.exitCode).toBeNull();
    expect(result.readyTimeoutMs).toBe(1000);
    expect(result.outputTail).toContain('server listening');
    expect(groupGone(pid)).toBe(true);
  });

  it('times out on a service that never listens', async () => {
    const dir = worktree();
    const result = failed(
      await start(dir, { command: 'echo $$ > pid; exec sleep 30', readyTimeoutMs: 500 }),
    );
    const pid = await readPid(join(dir, 'pid'));
    groups.push(pid);
    expect(result.reason).toBe('timeout');
    expect(groupGone(pid)).toBe(true);
    expect(readFileSync(join(dir, 'logs', 'serve.log'), 'utf8')).toContain(
      '[not ready within 500ms, signal SIGTERM]',
    );
  });

  it('fails with the exit code and output of a command that exits before it is ready', async () => {
    const dir = worktree();
    const started = Date.now();
    const result = failed(await start(dir, { command: 'echo boom; echo oops >&2; exit 3' }));

    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.reason).toBe('exited');
    expect(result.exitCode).toBe(3);
    expect(result.outputTail).toContain('boom');
    expect(result.outputTail).toContain('oops');
    expect(readFileSync(join(dir, 'logs', 'serve.log'), 'utf8')).toContain(
      '[exited before ready, exit 3]',
    );
  });

  it('fails with exit code 127 when the start command is not found', async () => {
    const dir = worktree();
    const result = failed(await start(dir, { command: 'ares1-no-such-program --serve' }));
    expect(result.reason).toBe('exited');
    expect(result.exitCode).toBe(127);
    // On this machine, what is missing is looked up in its PATH.
    expect(result.image).toBeUndefined();
    expect(result.environment).toBeUndefined();
    expect(serviceEnvironmentProblem(result, 'ares1-no-such-program --serve', process.env)).toBe(
      'ares1-no-such-program',
    );
  });

  it('fails when the start command cannot be started at all', async () => {
    const dir = worktree();
    const result = failed(await start(dir, { cwd: join(dir, 'missing') }));
    expect(result.reason).toBe('exited');
    expect(result.exitCode).toBeNull();
    expect(result.outputTail).not.toBe('');
  });

  it('fails when spawn refuses the command before starting anything', async () => {
    const dir = worktree();
    const result = failed(await start(dir, { command: 'echo \0' }));
    expect(result.reason).toBe('exited');
    expect(result.exitCode).toBeNull();
    expect(result.outputTail).not.toBe('');
    expect(readFileSync(join(dir, 'logs', 'serve.log'), 'utf8')).toContain('[not started]');
  });

  it('gives up with an error, starting nothing, when it gets no free port', async () => {
    const dir = worktree();
    net.refuse = new Error('EMFILE: too many open files');
    const result = failed(await start(dir, { command: 'echo started > started' }));
    net.refuse = null;
    expect(result).toMatchObject({
      reason: 'error',
      exitCode: null,
      port: 0,
      outputTail: '',
      error: 'EMFILE: too many open files',
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(dir, 'started'))).toBe(false);
    // The ports work again afterwards.
    ready(await start(dir));
  });

  it('gives up with an error, starting nothing, when its log cannot be written', async () => {
    const dir = worktree();
    // A directory where the log goes: no line can be appended to it.
    mkdirSync(join(dir, 'logs', 'serve.log'), { recursive: true });
    const result = failed(await start(dir, { command: 'echo started > started' }));
    expect(result).toMatchObject({ reason: 'error', exitCode: null, port: 0, outputTail: '' });
    expect(result.error).toContain('EISDIR');
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('stops the service and gives up with an error when its log cannot be written while it starts', async () => {
    const dir = worktree();
    const log = JSON.stringify(join(dir, 'logs', 'serve.log'));
    // Once its first line is in, the log turns into a directory: the output after it cannot be
    // written there.
    const result = failed(
      await start(dir, {
        command: `echo $$ > pid; rm ${log} && mkdir ${log} && echo after; exec sleep 30`,
      }),
    );
    const pid = await readPid(join(dir, 'pid'));
    groups.push(pid);
    expect(result.reason).toBe('error');
    expect(result.error).toContain('EISDIR');
    expect(result.port).toBeGreaterThan(0);
    expect(result.outputTail).toBe('after\n');
    expect(groupGone(pid)).toBe(true);
  });

  it('stops the whole process group, processes the shell started included', async () => {
    const dir = worktree();
    const service = ready(
      await start(dir, { command: `${NODE} server.mjs & echo $! > child.pid; sleep 30 & wait` }),
    );
    const child = await readPid(join(dir, 'child.pid'));
    expect(child).not.toBe(service.pid);
    expect(alive(service.pid)).toBe(true);
    expect(alive(child)).toBe(true);

    await service.stop();

    expect(groupGone(service.pid)).toBe(true);
    expect(alive(child)).toBe(false);
    // Stopping again waits for the same stop and changes nothing.
    await service.stop();
    expect(groupGone(service.pid)).toBe(true);
  });

  it('SIGKILLs a service that ignores SIGTERM after the grace period', async () => {
    const dir = worktree();
    const service = ready(
      await start(dir, { command: `IGNORE_TERM=1 exec ${NODE} server.mjs`, killGraceMs: 400 }),
    );

    const started = Date.now();
    await service.stop();

    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(groupGone(service.pid)).toBe(true);
    const log = readFileSync(join(dir, 'logs', 'serve.log'), 'utf8');
    expect(log).toContain('ignoring SIGTERM');
    expect(log).toContain('[stopped, signal SIGKILL]');
  });

  it('stops the service and ends the wait when the signal aborts', async () => {
    const dir = worktree();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const started = Date.now();
    const result = failed(
      await start(dir, {
        command: 'echo $$ > pid; sleep 30 & wait',
        signal: controller.signal,
      }),
    );
    const pid = await readPid(join(dir, 'pid'));
    groups.push(pid);

    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.reason).toBe('aborted');
    expect(result.exitCode).toBeNull();
    expect(groupGone(pid)).toBe(true);
  });

  it('does not start the service when the signal has already aborted', async () => {
    const dir = worktree();
    const result = failed(
      await start(dir, { command: 'echo started > started', signal: AbortSignal.abort() }),
    );
    expect(result.reason).toBe('aborted');
    await new Promise((r) => setTimeout(r, 100));
    expect(() => readFileSync(join(dir, 'started'))).toThrow();
  });

  it('gives services running at the same time different ports', async () => {
    const dir = worktree();
    const [a, b] = await Promise.all([
      start(dir, { logPath: join(dir, 'logs', 'a.log') }),
      start(dir, { logPath: join(dir, 'logs', 'b.log') }),
    ]);
    const first = ready(a);
    const second = ready(b);
    expect(first.port).not.toBe(second.port);
    expect(await (await fetch(first.url)).text()).toContain(`port=${first.port} `);
    expect(await (await fetch(second.url)).text()).toContain(`port=${second.port} `);
  });
});

describe('serviceContainerLabels', () => {
  it("names the Master's data directory by a hash of its absolute path, not the path", () => {
    const labels = serviceContainerLabels('/Users/someone/.ares1');
    expect(Object.keys(labels)).toEqual(['ares1.home']);
    expect(labels['ares1.home']).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(labels)).not.toContain('someone');
    // The same directory however it is written; another directory, another label.
    expect(serviceContainerLabels('/Users/someone/x/../.ares1/')).toEqual(labels);
    expect(serviceContainerLabels('/Users/someone/.ares1-dev')).not.toEqual(labels);
  });
});

describe('startService in a container', () => {
  const user = `${process.getuid?.()}:${process.getgid?.()}`;
  const labels = serviceContainerLabels('/tmp/ares1-test-home');
  const label = `ares1.home=${labels['ares1.home']}`;
  const NAME = 'ares1-serve-run-0123456789-stage-0123456789';

  function inContainer(docker: FakeDocker, over: Partial<ServiceContainer> = {}): ServiceContainer {
    return { image: 'node:24', bin: docker.bin, env: {}, name: NAME, labels, ...over };
  }

  /** The variables of an env-file the fake docker read. */
  function envFileVars(call: FakeDockerCall): Record<string, string> {
    if (!call.envFile) throw new Error('no env-file');
    const vars: Record<string, string> = {};
    for (const line of call.envFile.content.split('\n')) {
      const at = line.indexOf('=');
      if (at > 0) vars[line.slice(0, at)] = line.slice(at + 1);
    }
    return vars;
  }

  /** The fake docker's calls, `run` ones as `run <script>`, the others as their arguments. */
  function callsOf(docker: FakeDocker): string[] {
    return docker
      .calls()
      .map((call) => (call.args[0] === 'run' ? `run ${call.args.at(-1)}` : call.args.join(' ')));
  }

  it('starts it with docker run, its port published on the same port here, and removes the container on stop', async () => {
    const docker = fakeDocker();
    const dir = worktree();
    const token = 'sk-container-0123456789';
    const command = `echo "token=$TOKEN host=$HOST_ONLY home=$HOME"; exec ${NODE} server.mjs`;
    const service = ready(
      await start(dir, {
        command,
        readyPath: '/health',
        env: { ...process.env, HOST_ONLY: 'host-only' },
        secrets: [token],
        container: inContainer(docker, { env: { TOKEN: token } }),
      }),
    );

    expect(service.container).toBe(NAME);
    const { port, url } = service;
    expect(url).toBe(`http://127.0.0.1:${port}`);
    expect(service.env).toEqual({ PORT: String(port), ARES1_SERVICE_URL: url });
    // The service answers at this machine's port, which the container's PORT is.
    const body = await (await fetch(`${url}/x`)).text();
    expect(body).toBe(`port=${port} url=${url} ci=1 path=/x`);

    // A container of the same name left behind is removed before it starts.
    expect(callsOf(docker)).toEqual([`rm -f ${NAME}`, `run ${command}`]);
    const [run] = docker.runs();
    if (!run?.envFile) throw new Error('no env-file');
    expect(run.args).toEqual([
      'run',
      '--rm',
      '--init',
      '--name',
      NAME,
      '--label',
      label,
      '--user',
      user,
      '-v',
      `${dir}:${dir}`,
      '-w',
      dir,
      '-p',
      `127.0.0.1:${port}:${port}`,
      '--env-file',
      run.envFile.path,
      'node:24',
      '/bin/sh',
      '-c',
      command,
    ]);
    expect(run.publish).toBe(`127.0.0.1:${port}:${port}`);
    expect(run.labels).toEqual([label]);
    // Only the repo's variables, the service's and those of every command: none of this
    // machine's, and no value on docker's command line.
    expect(envFileVars(run)).toEqual({
      TOKEN: token,
      PORT: String(port),
      ARES1_SERVICE_URL: url,
      CI: '1',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      HOME: '/tmp',
    });
    expect(run.envFile.mode).toBe(0o600);
    expect(run.args.join(' ')).not.toContain(token);
    expect(run.cli.PATH).toBe(process.env.PATH);
    expect(existsSync(run.envFile.path)).toBe(true);

    await service.stop();
    // The container is removed before the stop resolves, the env-file with it.
    expect(callsOf(docker)).toEqual([`rm -f ${NAME}`, `run ${command}`, `rm -f ${NAME}`]);
    expect(existsSync(dirname(run.envFile.path))).toBe(false);
    expect(groupGone(service.pid)).toBe(true);
    await expect(fetch(url)).rejects.toThrow();

    expect(service.outputTail()).toBe(
      'token=*** host= home=/tmp\nserver starting\nserver listening\n',
    );
    const log = readFileSync(join(dir, 'logs', 'serve.log'), 'utf8');
    expect(log.startsWith(`$ ${command}\n`)).toBe(true);
    expect(log).not.toContain(token);
    expect(log).not.toContain('--env-file');
    expect(log).toMatch(/\[ready after \d+ms at http:\/\/127\.0\.0\.1:\d+\]\n/);
    expect(log).toMatch(/\[stopped, (signal SIGTERM|exit \d+)\]\n$/);
  });

  it("mounts the Run's temporary directory at its own path as the service's TMPDIR, the look into the image too", async () => {
    const dir = worktree();
    const tmp = tmpDir('ares1-run-tmp-');
    /** What a `docker run` mounted (`-v`). */
    const mounts = (args: string[]) =>
      args.flatMap((arg, i) => (args[i - 1] === '-v' ? [arg] : []));
    const docker = fakeDocker();
    const command = `echo "tmp=$TMPDIR"; touch "$TMPDIR/left"; exec ${NODE} server.mjs`;
    const service = ready(
      await start(dir, { command, container: inContainer(docker, { tmpDir: tmp }) }),
    );
    const { port } = service;
    const [run] = docker.runs();
    if (!run?.envFile) throw new Error('no env-file');
    expect(run.args).toEqual([
      'run',
      '--rm',
      '--init',
      '--name',
      NAME,
      '--label',
      label,
      '--user',
      user,
      '-v',
      `${dir}:${dir}`,
      '-v',
      `${tmp}:${tmp}`,
      '-w',
      dir,
      '-p',
      `127.0.0.1:${port}:${port}`,
      '--env-file',
      run.envFile.path,
      'node:24',
      '/bin/sh',
      '-c',
      command,
    ]);
    expect(envFileVars(run)).toEqual({
      PORT: String(port),
      ARES1_SERVICE_URL: service.url,
      CI: '1',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      HOME: '/tmp',
      TMPDIR: tmp,
    });
    await service.stop();
    expect(service.outputTail()).toContain(`tmp=${tmp}\n`);
    expect(existsSync(join(tmp, 'left'))).toBe(true);

    // The look for a program the image lacks after a 127 mounts it as well.
    const bare = fakeDocker({ path: tmpDir('ares1-empty-path-') });
    const missing = failed(
      await start(dir, {
        command: 'sh -c "exec sleep 30"',
        container: inContainer(bare, { tmpDir: tmp }),
      }),
    );
    expect(missing.environment).toEqual({ kind: 'program', missing: 'sh' });
    const looked = bare.runs();
    expect(looked).toHaveLength(2);
    for (const r of looked) expect(mounts(r.args)).toEqual([`${dir}:${dir}`, `${tmp}:${tmp}`]);

    // Without it, the worktree alone and no TMPDIR: the image's own.
    const alone = fakeDocker();
    const plain = ready(await start(dir, { container: inContainer(alone) }));
    await plain.stop();
    const [first] = alone.runs();
    if (!first) throw new Error('no docker run');
    expect(mounts(first.args)).toEqual([`${dir}:${dir}`]);
    expect(envFileVars(first)).not.toHaveProperty('TMPDIR');
  });

  it('tells whether the service ended by itself before stop, waiting for it when asked', async () => {
    const dir = worktree();
    const gate = join(dir, 'exit-now');
    const docker = fakeDocker();
    const service = ready(
      await start(dir, { container: inContainer(docker, { env: { EXIT_ON: gate } }) }),
    );
    // Running: none at once, and none after waiting the time given.
    expect(await service.exited()).toBeNull();
    const before = Date.now();
    expect(await service.exited(200)).toBeNull();
    expect(Date.now() - before).toBeGreaterThanOrEqual(190);

    // It ends by itself while one waits: how, as soon as it has, its container gone (`--rm`).
    const waiting = service.exited(10_000);
    writeFile(gate, '');
    expect(await waiting).toEqual({ exitCode: 4, signal: null });
    expect(docker.containers()).toEqual([]);
    // Ended already: at once, without waiting.
    const again = Date.now();
    expect(await service.exited(10_000)).toEqual({ exitCode: 4, signal: null });
    expect(Date.now() - again).toBeLessThan(1000);
    expect(service.outputTail()).toContain('exiting by itself');

    // Once stopped, the end is the stop's.
    await service.stop();
    expect(await service.exited()).toBeNull();
  });

  it("does not take a stop's end for the service's own", async () => {
    const dir = worktree();
    const docker = fakeDocker();
    const service = ready(await start(dir, { container: inContainer(docker) }));
    // Stopped while one waits: null, without waiting out the time given.
    const waiting = service.exited(10_000);
    const before = Date.now();
    await service.stop();
    expect(await waiting).toBeNull();
    expect(Date.now() - before).toBeLessThan(5000);
    expect(await service.exited()).toBeNull();
    expect(await service.exited(100)).toBeNull();
    expect(callsOf(docker)).toEqual([`rm -f ${NAME}`, `run ${NODE} server.mjs`, `rm -f ${NAME}`]);
  });

  it('removes the container when it times out, the wait is aborted, it exits early or its log cannot be written', async () => {
    const dir = worktree();
    const removed = async (
      opts: Partial<ServiceOptions>,
      reason: ServiceFailure['reason'],
      docker = fakeDocker(),
    ): Promise<ServiceFailure> => {
      const result = failed(await start(dir, { ...opts, container: inContainer(docker) }));
      expect(result.reason).toBe(reason);
      expect(result.image).toBe('node:24');
      expect(result.environment).toBeUndefined();
      expect(serviceEnvironmentProblem(result, opts.command ?? '', process.env)).toBeNull();
      const calls = callsOf(docker);
      expect(calls).toEqual([`rm -f ${NAME}`, `run ${opts.command}`, `rm -f ${NAME}`]);
      const envFile = docker.runs()[0]?.envFile;
      if (!envFile) throw new Error('no env-file');
      expect(existsSync(dirname(envFile.path))).toBe(false);
      return result;
    };

    await removed({ command: 'exec sleep 30', readyTimeoutMs: 500 }, 'timeout');

    // Aborted once its container runs.
    const docker = fakeDocker();
    const controller = new AbortController();
    void waitFor(() => docker.runs().length > 0, 'docker run').then(() => controller.abort());
    await removed({ command: 'exec sleep 30', signal: controller.signal }, 'aborted', docker);

    const exited = await removed({ command: 'echo boom; exit 3' }, 'exited');
    expect(exited.exitCode).toBe(3);
    expect(exited.outputTail).toContain('boom');

    const log = JSON.stringify(join(dir, 'logs', 'unwritable.log'));
    const unwritable = await removed(
      {
        command: `rm ${log} && mkdir ${log} && echo after; exec sleep 30`,
        logPath: join(dir, 'logs', 'unwritable.log'),
      },
      'error',
    );
    expect(unwritable.error).toContain('EISDIR');
  });

  it('starts nothing without docker, which is the environment', async () => {
    const dir = worktree();
    const docker = fakeDocker();
    const bin = 'ares1-no-such-docker';
    const result = failed(
      await start(dir, {
        command: 'echo started > started',
        container: inContainer(docker, { bin }),
      }),
    );
    expect(result).toMatchObject({
      reason: 'exited',
      exitCode: null,
      image: 'node:24',
      environment: { kind: 'docker', missing: bin },
    });
    expect(result.outputTail).toContain(bin);
    expect(serviceEnvironmentProblem(result, 'echo started > started', process.env)).toBe(bin);
    expect(docker.calls()).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(dir, 'started'))).toBe(false);
    expect(readFileSync(join(dir, 'logs', 'serve.log'), 'utf8')).toMatch(/\[not started\]\n$/);
  });

  it('tells an image docker cannot run (125) and a program the image lacks (127) from a failing service', async () => {
    const dir = worktree();
    const start127 = async (docker: FakeDocker, command: string, image = 'node:24') => {
      const result = failed(
        await start(dir, { command, container: inContainer(docker, { image }) }),
      );
      expect(result.reason).toBe('exited');
      expect(result.image).toBe(image);
      return result;
    };

    const pull = fakeDocker();
    const image = await start127(pull, 'npm start', FAKE_DOCKER_MISSING_IMAGE);
    expect(image.exitCode).toBe(125);
    expect(image.environment).toEqual({ kind: 'image', missing: FAKE_DOCKER_MISSING_IMAGE });
    expect(serviceEnvironmentProblem(image, 'npm start', process.env)).toBe(
      FAKE_DOCKER_MISSING_IMAGE,
    );
    expect(callsOf(pull)).toEqual([`rm -f ${NAME}`, 'run npm start', `rm -f ${NAME}`]);

    // A start command's own 125 counts the same: no probe running `:`, which could not tell a
    // taken port (also 125) from the image either.
    const own = fakeDocker();
    const exited = await start127(own, 'exit 125');
    expect(exited.exitCode).toBe(125);
    expect(exited.environment).toEqual({ kind: 'image', missing: 'node:24' });
    expect(callsOf(own)).toEqual([`rm -f ${NAME}`, 'run exit 125', `rm -f ${NAME}`]);

    const shell = fakeDocker();
    const noShell = await start127(shell, 'npm start', FAKE_DOCKER_NO_SHELL_IMAGE);
    expect(noShell.exitCode).toBe(127);
    expect(noShell.environment).toEqual({ kind: 'program', missing: '/bin/sh' });

    // A program this machine has, but the image does not: the image's PATH is what counts.
    const bare = fakeDocker({ path: tmpDir('ares1-empty-path-') });
    const missing = await start127(bare, 'sh -c "exec sleep 30"');
    expect(missing.exitCode).toBe(127);
    expect(missing.environment).toEqual({ kind: 'program', missing: 'sh' });
    expect(serviceEnvironmentProblem(missing, 'sh -c "exec sleep 30"', process.env)).toBe('sh');
    // The service's container is gone before the look in the image, which gets one of its own.
    const calls = callsOf(bare);
    expect(calls.slice(0, 3)).toEqual([
      `rm -f ${NAME}`,
      'run sh -c "exec sleep 30"',
      `rm -f ${NAME}`,
    ]);
    expect(calls[3]).toBe("run command -v 'sh' >/dev/null || exit 3");
    expect(bare.runs()[1]?.name).not.toBe(NAME);

    // A 127 from inside a program the image has is the service's.
    const inside = await start127(fakeDocker(), 'sh -c "exit 127"');
    expect(inside.exitCode).toBe(127);
    expect(inside.environment).toBeUndefined();
    expect(serviceEnvironmentProblem(inside, 'sh -c "exit 127"', process.env)).toBeNull();
  });
});

describe('removeLeftoverServiceContainers', () => {
  const home = tmpDir('ares1-home-');
  const mine = serviceContainerLabels(home);
  const theirs = serviceContainerLabels(tmpDir('ares1-other-home-'));
  const leftRun = serviceContainerName('run-aaaaaaaaaa', 'stage-0000000001');
  const executing = serviceContainerName('run-bbbbbbbbbb', 'stage-0000000002');
  const leftTrial = trialServiceContainerName('repo-cccccccccc', 'beef0001');
  const trying = trialServiceContainerName('repo-dddddddddd', 'beef0002');
  const command = 'ares1-0123456789abcdef';
  const another = serviceContainerName('run-eeeeeeeeee', 'stage-0000000003');

  /** A fake docker listing every kind of container: this home's, another's, none's. */
  function populated(): FakeDocker {
    const docker = fakeDocker();
    for (const name of [leftRun, executing, leftTrial, trying, command]) {
      docker.addContainer(name, mine);
    }
    docker.addContainer(another, theirs);
    docker.addContainer('postgres');
    return docker;
  }

  const sweep = (docker: FakeDocker, over: Partial<LeftoverServiceContainersOptions> = {}) =>
    removeLeftoverServiceContainers({
      bin: docker.bin,
      env: process.env,
      home,
      activeRunIds: () => ['run-bbbbbbbbbb'],
      trying: () => new Set(['repo-dddddddddd']),
      ...over,
    });

  /** A docker executable that runs `script` with /bin/sh, whatever it is asked. */
  function shellDocker(script: string): string {
    const bin = join(tmpDir('ares1-docker-'), 'docker');
    writeFile(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  it("lists this home's service containers and removes those of no Run executing and no repo trying", async () => {
    const docker = populated();
    // Those of the Run executing and of the repo trying are left.
    expect(await sweep(docker)).toEqual({ removed: [leftRun, leftTrial], remaining: true });
    const calls = docker.calls().map((call) => call.args);
    expect(calls).toEqual([
      [
        'ps',
        '-a',
        '--filter',
        `label=ares1.home=${mine['ares1.home']}`,
        '--filter',
        'name=ares1-',
        '--format',
        '{{.Names}}',
      ],
      ['rm', '-f', leftRun],
      ['rm', '-f', leftTrial],
    ]);
    // A command's container, another home's and anything else stay.
    expect(docker.containers()).toEqual([another, command, executing, trying, 'postgres'].sort());
  });

  it('reads the Runs executing and the repos trying once the containers are listed, and again before each removal', async () => {
    const docker = populated();
    const listed = () => docker.calls().some((call) => call.args[0] === 'ps');
    const reads: boolean[] = [];
    // Nothing executes at the first read; the Run of leftRun starts executing right after it.
    let active: string[] = [];
    const removed = await sweep(docker, {
      activeRunIds: () => {
        reads.push(listed());
        const now = active;
        active = ['run-aaaaaaaaaa'];
        return now;
      },
      trying: () => new Set(),
    });
    expect(reads.every(Boolean)).toBe(true);
    expect(removed).toEqual({ removed: [executing, leftTrial, trying], remaining: true });
    expect(docker.containers()).toContain(leftRun);
    expect(docker.calls().map((call) => call.args.join(' '))).not.toContain(`rm -f ${leftRun}`);
  });

  it('goes on to the next container when one cannot be removed, and names it', async () => {
    const docker = fakeDocker();
    docker.addContainer(leftRun, mine, { rmFails: true });
    docker.addContainer(leftTrial, mine);
    await expect(sweep(docker)).rejects.toThrow(
      `1 个容器没删掉，下次再试：\n${leftRun}: Error response from daemon: cannot remove container "/${leftRun}": could not kill: permission denied (docker rm)`,
    );
    expect(docker.containers()).toEqual([leftRun]);

    setLang('en');
    docker.addContainer(leftTrial, mine, { rmFails: true });
    const error = await sweep(docker).catch((err: Error) => err.message);
    expect(error).toMatch(/^2 containers were not removed and will be tried again next time:\n/);
    expect(error).not.toMatch(/[一-鿿]/);
  });

  it('looks at nothing without the docker executable, and rejects when docker does not answer', async () => {
    const missing = join(tmpDir('ares1-no-docker-'), 'docker');
    // Not looked at, so maybe left.
    expect(await sweep(fakeDocker(), { bin: missing })).toEqual({ removed: [], remaining: true });

    const down = shellDocker(
      'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2; exit 1',
    );
    await expect(
      removeLeftoverServiceContainers({
        bin: down,
        env: process.env,
        home,
        activeRunIds: () => [],
        trying: () => new Set(),
      }),
    ).rejects.toThrow('Cannot connect to the Docker daemon');
  });

  it('kills the docker call under way when the signal aborts, and resolves with what it removed', async () => {
    const dir = tmpDir('ares1-docker-');
    const started = join(dir, 'started');
    const hangs = shellDocker(`echo $$ > ${JSON.stringify(started)}; exec sleep 30`);
    const controller = new AbortController();
    const sweeping = removeLeftoverServiceContainers({
      bin: hangs,
      env: process.env,
      home,
      activeRunIds: () => [],
      trying: () => new Set(),
      signal: controller.signal,
    });
    await waitFor(() => existsSync(started) && readFileSync(started, 'utf8').trim() !== '', 'ps');
    const pid = Number(readFileSync(started, 'utf8'));
    controller.abort();
    expect(await sweeping).toEqual({ removed: [], remaining: true });
    await waitFor(() => !processAlive(pid), 'docker ps to be killed');

    // Aborted already: docker is not called at all.
    const docker = populated();
    expect(await sweep(docker, { signal: AbortSignal.abort() })).toEqual({
      removed: [],
      remaining: true,
    });
    expect(docker.calls()).toEqual([]);
  });

  it("says none is left once each of this home's service containers listed is gone", async () => {
    // A command's container, another home's and anything else are no service's of this home.
    const docker = populated();
    expect(await sweep(docker, { activeRunIds: () => [], trying: () => new Set() })).toEqual({
      removed: [leftRun, executing, leftTrial, trying],
      remaining: false,
    });
    expect(docker.containers()).toEqual([another, command, 'postgres'].sort());
    expect(await sweep(docker)).toEqual({ removed: [], remaining: false });

    // One gone by itself before its `docker rm -f` (`--rm`) is gone all the same.
    const vanishing = shellDocker(
      `if [ "$1" = ps ]; then echo ${leftRun}; exit 0; fi\necho "Error response from daemon: No such container: $3" >&2; exit 1`,
    );
    expect(await sweep(fakeDocker(), { bin: vanishing })).toEqual({
      removed: [],
      remaining: false,
    });
  });
});

/** Whether the process `pid` is alive. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('formatServiceFailure', () => {
  const failure = (over: Partial<ServiceFailure>): ServiceFailure => ({
    ok: false,
    reason: 'exited',
    exitCode: 1,
    port: 4000,
    outputTail: 'Error: listen EADDRINUSE',
    readyTimeoutMs: 120_000,
    error: null,
    ...over,
  });

  it('says why, the start command and the end of the output', () => {
    expect(formatServiceFailure(failure({ exitCode: 3 }), 'npm start')).toBe(
      '服务没有就绪：启动命令 `npm start`（进程提前退出，退出码 3）。输出末尾：\n```\nError: listen EADDRINUSE\n```',
    );
    expect(formatServiceFailure(failure({ reason: 'timeout', exitCode: null }), 'npm start')).toBe(
      '服务没有就绪：启动命令 `npm start`（120 秒内没有就绪）。输出末尾：\n```\nError: listen EADDRINUSE\n```',
    );
    expect(formatServiceFailure(failure({ reason: 'aborted' }), 'npm start')).toMatch(
      /^服务没有就绪：启动命令 `npm start`（等待被中止）/,
    );
    expect(
      formatServiceFailure(
        failure({ reason: 'error', exitCode: null, port: 0, error: 'EMFILE', outputTail: '' }),
        'npm start',
      ),
    ).toBe(
      '服务没有就绪：启动命令 `npm start`（Master 没能启动它：EMFILE）。输出末尾：\n```\n\n```',
    );
  });

  it('has no Chinese left in English', () => {
    setLang('en');
    const texts = [
      formatServiceFailure(failure({ exitCode: 3 }), 'npm start'),
      formatServiceFailure(failure({ exitCode: null }), 'npm start'),
      formatServiceFailure(failure({ reason: 'timeout', readyTimeoutMs: 1000 }), 'npm start'),
      formatServiceFailure(failure({ reason: 'timeout' }), 'npm start'),
      formatServiceFailure(failure({ reason: 'aborted' }), 'npm start'),
      formatServiceFailure(failure({ reason: 'error', error: 'EMFILE' }), 'npm start'),
    ];
    for (const text of texts) {
      expect(text).toMatch(/^The service did not become ready: start command `npm start` \(/);
      expect(text).toMatch(/End of the output:\n```\nError: listen EADDRINUSE\n```$/);
      expect(text).not.toMatch(/[一-鿿]/);
    }
    expect(texts[0]).toContain('(it exited early with exit code 3)');
    expect(texts[2]).toContain('(it was not ready within 1 second)');
    expect(texts[3]).toContain('(it was not ready within 120 seconds)');
    expect(texts[5]).toContain('(the Master could not start it: EMFILE)');
  });
});

const RUN = 'run-aaaaaaaaaa';
const ROUND = 'stage-0000000001';

/** When the process `pid` started, as `listProcesses` lists it. */
async function startOf(pid: number): Promise<string> {
  const found = (await listProcesses()).find((p) => p.pid === pid);
  if (!found) throw new Error(`no process ${pid}`);
  return found.start;
}

/** The boot of this machine as a record has it: left out when it cannot be read. */
async function bootField(): Promise<{ boot?: string }> {
  const boot = await bootId();
  return boot ? { boot } : {};
}

describe('listProcesses and bootId', () => {
  it('lists the processes with their group and when each started', async () => {
    const self = (await listProcesses()).find((p) => p.pid === process.pid);
    expect(self?.pgid).toBeGreaterThan(0);
    // As ps prints it in the C locale, e.g. "Fri Dec 4 10:00:00 2026".
    expect(self?.start).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/);
  });

  it('reads which boot of the machine this is', async () => {
    const boot = await bootId();
    if (process.platform === 'darwin' || process.platform === 'linux') {
      expect(boot).toMatch(
        /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
      );
    }
    expect(await bootId()).toBe(boot);
  });
});

describe('startService: the record of its process group', () => {
  const where = (logsDir: string) => ({ logsDir, runId: RUN, stageRunId: ROUND });
  const readRecord = (logsDir: string) =>
    JSON.parse(
      readFileSync(serviceGroupRecordPath(logsDir, RUN, ROUND), 'utf8'),
    ) as ServiceGroupRecord;

  it('records the group once the service started, its command masked, and removes it once stopped', async () => {
    const dir = worktree();
    const logsDir = join(dir, 'data', 'logs');
    const token = 'sk-record-0123456789';
    const command = `echo "${token}" >/dev/null; exec ${NODE} server.mjs`;
    const service = ready(
      await start(dir, { command, secrets: [token], groupRecord: where(logsDir) }),
    );

    const path = serviceGroupRecordPath(logsDir, RUN, ROUND);
    expect(path).toBe(join(logsDir, RUN, `service-${ROUND}.json`));
    // Its leader, the server once the shell exec'd it, is all the group has.
    expect(readRecord(logsDir)).toEqual({
      runId: RUN,
      stageRunId: ROUND,
      pgid: service.pid,
      command: `echo "***" >/dev/null; exec ${NODE} server.mjs`,
      ...(await bootField()),
      processes: [{ pid: service.pid, start: await startOf(service.pid) }],
    });

    await service.stop();
    expect(groupGone(service.pid)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it('records the server a start command put in the background, by which a sweep ends it', async () => {
    const dir = worktree();
    const logsDir = join(dir, 'data', 'logs');
    const pidFile = join(dir, 'pid');
    // The shell exits at once; the server keeps the service's output open.
    const command = `${NODE} server.mjs & echo $! > ${pidFile}`;
    const service = ready(await start(dir, { command, groupRecord: where(logsDir) }));
    const server = await readPid(pidFile);
    await waitFor(() => !alive(service.pid), 'the leader to exit');
    expect(readRecord(logsDir).processes).toContainEqual({
      pid: server,
      start: await startOf(server),
    });

    // As the next Master finds it, this one having stopped without stopping it.
    const ended = await sweepLeftoverServiceGroups({ logsDir, executing: () => false });
    expect(ended.map((record) => record.pgid)).toEqual([service.pid]);
    expect(groupGone(service.pid)).toBe(true);
    expect(alive(server)).toBe(false);
    expect(existsSync(serviceGroupRecordPath(logsDir, RUN, ROUND))).toBe(false);
  });

  it('removes the record of a service that did not become ready', async () => {
    const dir = worktree();
    const logsDir = join(dir, 'data', 'logs');
    const pidFile = join(dir, 'pid');
    const result = failed(
      await start(dir, { command: `echo $$ > ${pidFile}; exit 3`, groupRecord: where(logsDir) }),
    );
    expect(result).toMatchObject({ reason: 'exited', exitCode: 3 });
    expect(await readPid(pidFile)).toBeGreaterThan(0);
    expect(existsSync(serviceGroupRecordPath(logsDir, RUN, ROUND))).toBe(false);
  });

  it('records nothing without a Run to record it for, or in a container', async () => {
    const dir = worktree();
    const logsDir = join(dir, 'data', 'logs');
    // A trial's service.
    const trial = ready(await start(dir));
    await trial.stop();
    expect(existsSync(logsDir)).toBe(false);

    const docker = fakeDocker();
    const service = ready(
      await start(dir, {
        container: {
          image: 'node:24',
          bin: docker.bin,
          env: {},
          name: serviceContainerName(RUN, ROUND),
          labels: serviceContainerLabels('/tmp/ares1-test-home'),
        },
        groupRecord: where(logsDir),
      }),
    );
    expect(existsSync(serviceGroupRecordPath(logsDir, RUN, ROUND))).toBe(false);
    await service.stop();
  });
});

describe('sweepLeftoverServiceGroups', () => {
  /** A process group of its own, as a service's: /bin/sh running `script`, its leader. */
  function group(script = 'exec sleep 60'): number {
    const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' });
    if (child.pid === undefined) throw new Error('/bin/sh did not start');
    groups.push(child.pid);
    return child.pid;
  }

  /** The data directory's logs of a Master. */
  function logs(): string {
    const dir = tmpDir('ares1-logs-');
    dirs.push(dir);
    return dir;
  }

  /** A record a Master left, as `startService` writes it; its path. */
  function leave(logsDir: string, record: ServiceGroupRecord): string {
    const path = serviceGroupRecordPath(logsDir, record.runId, record.stageRunId);
    writeFile(path, `${JSON.stringify(record)}\n`);
    return path;
  }

  /** The record of the group `pgid`, with the processes the Master saw in it. */
  function recordOf(
    pgid: number,
    processes: ServiceGroupRecord['processes'],
    over: Partial<ServiceGroupRecord> = {},
  ): ServiceGroupRecord {
    return { runId: RUN, stageRunId: ROUND, pgid, command: 'npm start', processes, ...over };
  }

  /** The record of the group of `pid`, its leader, as it started. */
  async function recordOfLeader(
    pid: number,
    over: Partial<ServiceGroupRecord> = {},
  ): Promise<ServiceGroupRecord> {
    return recordOf(pid, [{ pid, start: await startOf(pid) }], over);
  }

  /** A group whose leader put `sleep` in the background and exited: the sleep's pid. */
  async function backgrounded(): Promise<{ pgid: number; server: number }> {
    const pidFile = join(logs(), 'pid');
    const pgid = group(`sleep 60 & echo $! > ${pidFile}`);
    const server = await readPid(pidFile);
    await waitFor(() => !alive(pgid), 'the leader to exit');
    expect(alive(server)).toBe(true);
    return { pgid, server };
  }

  function sweep(logsDir: string, over: Partial<LeftoverServiceGroupsOptions> = {}) {
    const killed: ServiceGroupRecord[] = [];
    const swept = sweepLeftoverServiceGroups({
      logsDir,
      executing: () => false,
      killed: (record) => killed.push(record),
      killGraceMs: 300,
      ...over,
    });
    return { swept, killed };
  }

  it('ends the group a Master left, its leader started when recorded, and removes the record', async () => {
    const logsDir = logs();
    const pgid = group();
    const record = await recordOfLeader(pgid, await bootField());
    const path = leave(logsDir, record);

    const { swept, killed } = sweep(logsDir);
    expect(await swept).toEqual([record]);
    expect(killed).toEqual([record]);
    expect(groupGone(pgid)).toBe(true);
    expect(existsSync(path)).toBe(false);
    // The Run's other files stay.
    expect(readdirSync(dirname(path))).toEqual([]);
  });

  it('kills a leader that ignores SIGTERM after the grace period', async () => {
    const logsDir = logs();
    const pidFile = join(logs(), 'pid');
    // An ignored signal stays ignored across exec; the pid is written once it is.
    const pgid = group(`trap '' TERM; echo $$ > ${pidFile}; exec sleep 60`);
    expect(await readPid(pidFile)).toBe(pgid);
    // Of a boot that could not be read: the processes alone tell.
    const record = await recordOfLeader(pgid);
    leave(logsDir, record);
    const began = Date.now();
    expect(await sweep(logsDir).swept).toEqual([record]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(250);
    expect(groupGone(pgid)).toBe(true);
  });

  it.each([
    ['started at another time', [{ start: 'Thu Jan 1 00:00:00 1970' }]],
    ['of no known start time', []],
  ])(
    'kills nothing when the leader running was %s, and only removes the record',
    async (_, recorded) => {
      const logsDir = logs();
      // The service's pid given to another process since, as far as the record can tell.
      const pgid = group();
      const path = leave(
        logsDir,
        recordOf(
          pgid,
          recorded.map(({ start }) => ({ pid: pgid, start })),
        ),
      );

      const { swept, killed } = sweep(logsDir);
      expect(await swept).toEqual([]);
      expect(killed).toEqual([]);
      expect(alive(pgid)).toBe(true);
      expect(existsSync(path)).toBe(false);
    },
  );

  it('ends what is left of a group whose leader exited, by a process the Master saw in it', async () => {
    const logsDir = logs();
    // The start command put the server in the background and exited.
    const { pgid, server } = await backgrounded();
    const record = recordOf(pgid, [{ pid: server, start: await startOf(server) }], {
      command: 'npm start &',
      ...(await bootField()),
    });
    const path = leave(logsDir, record);

    expect(await sweep(logsDir).swept).toEqual([record]);
    expect(groupGone(pgid)).toBe(true);
    expect(alive(server)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it('kills nothing of a group with the id of the service but none of its processes', async () => {
    const logsDir = logs();
    // The service ended, and its pid went to a process that made a group of its own and exited,
    // leaving a child, as a daemon that detaches does: the group the record names, its leader
    // gone, as if the service had put its server in the background.
    const { pgid, server } = await backgrounded();
    const path = leave(
      logsDir,
      recordOf(pgid, [{ pid: pgid, start: 'Thu Jan 1 00:00:00 1970' }], await bootField()),
    );

    const { swept, killed } = sweep(logsDir);
    expect(await swept).toEqual([]);
    expect(killed).toEqual([]);
    expect(alive(server)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    ['its leader', false],
    ['what its leader left', true],
  ])(
    'kills nothing recorded in another boot of the machine, though %s runs as recorded',
    async (_, leaderGone) => {
      const logsDir = logs();
      // The process recorded, still running in the group.
      let pid: number;
      let pgid: number;
      if (leaderGone) ({ pgid, server: pid } = await backgrounded());
      else pid = pgid = group();
      const path = leave(
        logsDir,
        recordOf(pgid, [{ pid, start: await startOf(pid) }], { boot: 'a-boot-before-this-one' }),
      );

      const { swept, killed } = sweep(logsDir);
      expect(await swept).toEqual([]);
      expect(killed).toEqual([]);
      expect(alive(pid)).toBe(true);
      expect(existsSync(path)).toBe(false);
    },
  );

  it('only removes the record of a service that ended by itself', async () => {
    const logsDir = logs();
    const pgid = group('exit 0');
    await waitFor(() => groupGone(pgid), 'the service to end');
    const path = leave(logsDir, recordOf(pgid, [{ pid: pgid, start: 'Fri Dec 4 10:00:00 2026' }]));

    const { swept, killed } = sweep(logsDir);
    expect(await swept).toEqual([]);
    expect(killed).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it('leaves the services of the Runs executing alone', async () => {
    const logsDir = logs();
    const pgid = group();
    const record = await recordOfLeader(pgid);
    const path = leave(logsDir, record);

    expect(await sweep(logsDir, { executing: (runId) => runId === RUN }).swept).toEqual([]);
    expect(alive(pgid)).toBe(true);
    expect(existsSync(path)).toBe(true);

    // A Run that begins executing again while ps lists the processes.
    const executing = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    expect(await sweep(logsDir, { executing }).swept).toEqual([]);
    expect(executing).toHaveBeenCalledTimes(2);
    expect(alive(pgid)).toBe(true);
    expect(existsSync(path)).toBe(true);

    // Once the Run no longer executes, it is a leftover.
    expect(await sweep(logsDir).swept).toEqual([record]);
    expect(groupGone(pgid)).toBe(true);
  });

  it('removes what is no record, signalling nothing', async () => {
    const logsDir = logs();
    const garbage = join(logsDir, RUN, 'service-stage-garbage.json');
    writeFile(garbage, 'not json');
    const pgid = group();
    const processes = [{ pid: pgid, start: await startOf(pgid) }];
    // Group ids no record may name: 0 is the Master's own group, -1 every process it may signal.
    const own = leave(logsDir, { ...recordOf(0, processes), stageRunId: 'stage-own' });
    const all = leave(logsDir, { ...recordOf(1, processes), stageRunId: 'stage-all' });
    // Without the processes that tell its group.
    const bare = join(logsDir, RUN, 'service-stage-bare.json');
    writeFile(bare, JSON.stringify({ runId: RUN, stageRunId: 'stage-bare', pgid, command: 'x' }));
    // Not a record of a service: left as it is.
    const log = join(logsDir, RUN, `serve-${ROUND}.log`);
    writeFile(log, '$ npm start\n');

    expect(await sweep(logsDir).swept).toEqual([]);
    for (const path of [garbage, own, all, bare]) expect(existsSync(path)).toBe(false);
    expect(alive(pgid)).toBe(true);
    expect(existsSync(log)).toBe(true);
  });

  it('does nothing without logs, or once told to stop', async () => {
    expect(await sweep(join(logs(), 'none')).swept).toEqual([]);
    const logsDir = logs();
    const pgid = group();
    const path = leave(logsDir, await recordOfLeader(pgid));
    expect(await sweep(logsDir, { stopped: () => true }).swept).toEqual([]);
    expect(alive(pgid)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it('says in either language that it failed', () => {
    expect(leftoverServiceGroupsWarning(new Error('EACCES'))).toBe(
      '[服务] 结束上一个 Master 留下的服务进程组失败：EACCES',
    );
    setLang('en');
    const text = leftoverServiceGroupsWarning(new Error('EACCES'));
    expect(text).toBe(
      '[services] Could not end the process groups of services a previous Master left running: EACCES',
    );
    expect(text).not.toMatch(/[一-鿿]/);
  });
});

describe('leftoverGroupAction', () => {
  const START = 'Fri Dec 4 10:00:00 2026';
  const LATER = 'Fri Dec 4 10:00:01 2026';
  // The service's group 100: its leader, and the server it put in the background.
  const record = (over: Partial<ServiceGroupRecord> = {}) => ({
    pgid: 100,
    boot: 'boot-1',
    processes: [
      { pid: 100, start: START },
      { pid: 101, start: START },
    ],
    ...over,
  });
  const now = (processes: ListedProcess[], boot: string | null = 'boot-1') => ({ boot, processes });

  it('kills the group while a process recorded in it runs in it, started when recorded', () => {
    expect(leftoverGroupAction(record(), now([{ pid: 100, pgid: 100, start: START }]))).toBe(
      'kill',
    );
    // Its leader gone, what it left.
    expect(leftoverGroupAction(record(), now([{ pid: 101, pgid: 100, start: START }]))).toBe(
      'kill',
    );
  });

  it('kills nothing given a recorded pid or group id since', () => {
    // The leader's pid, another process's.
    expect(leftoverGroupAction(record(), now([{ pid: 100, pgid: 100, start: LATER }]))).toBe(
      'drop',
    );
    // A group of the service's id, its leader gone, of processes the Master never saw in it.
    expect(leftoverGroupAction(record(), now([{ pid: 102, pgid: 100, start: LATER }]))).toBe(
      'drop',
    );
    // A recorded process in a group of its own since.
    expect(leftoverGroupAction(record(), now([{ pid: 101, pgid: 101, start: START }]))).toBe(
      'drop',
    );
    // Nothing recorded to tell the group by.
    expect(
      leftoverGroupAction(record({ processes: [] }), now([{ pid: 100, pgid: 100, start: START }])),
    ).toBe('drop');
    // Nothing of it running.
    expect(leftoverGroupAction(record(), now([]))).toBe('drop');
  });

  it('kills nothing recorded in another boot of the machine', () => {
    const running = [{ pid: 100, pgid: 100, start: START }];
    expect(leftoverGroupAction(record(), now(running, 'boot-2'))).toBe('drop');
    // Either boot unknown: the processes alone tell.
    expect(leftoverGroupAction(record(), now(running, null))).toBe('kill');
    expect(leftoverGroupAction(record({ boot: undefined }), now(running))).toBe('kill');
  });
});
