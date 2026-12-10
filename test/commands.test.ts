import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_GH_TOKEN, agentEnv } from '../src/adapters/process.js';
import { homePaths } from '../src/config/load.js';
import { saveRepoFiles, writeRepoEnv } from '../src/config/repo-env.js';
import { GiteaSchema } from '../src/config/schema.js';
import { setLang } from '../src/i18n.js';
import {
  type CommandContainer,
  commandContainer,
  commandOptions,
  dockerBin,
  dockerCliEnv,
  ENV_FILE_DIR_MAX_AGE_MS,
  environmentProblem,
  firstMissingCommand,
  firstProgram,
  formatCommandFailure,
  missingProgram,
  repoCommandEnv,
  runCommand,
  runCommands,
  sweepEnvFileDirs,
} from '../src/verify/commands.js';
import {
  FAKE_DOCKER_MISSING_IMAGE,
  FAKE_DOCKER_NO_SHELL_IMAGE,
  type FakeDocker,
  fakeDocker,
  type Harness,
  harness,
  readEnvFile,
  tmpDir,
  waitFor,
} from './helpers.js';

/** The programs node:child_process's spawn was called with, in order. */
const spawned = vi.hoisted(() => ({ bins: [] as string[] }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      spawned.bins.push(String(args[0]));
      return actual.spawn(...args);
    }) as typeof actual.spawn,
  };
});

describe('runCommand', () => {
  it('asks tools not to color their output', async () => {
    const dir = tmpDir();
    const result = await runCommand('echo "CI=$CI NO_COLOR=$NO_COLOR"; exit 3', dir, {
      timeoutMs: 10_000,
      logPath: join(dir, 'logs', 'verify.log'),
      env: process.env,
    });
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.outputTail.trim()).toBe('CI=1 NO_COLOR=1');
    expect(formatCommandFailure(result)).toBe(
      '检查命令 `echo "CI=$CI NO_COLOR=$NO_COLOR"; exit 3` 未通过（退出码 3）。输出末尾：\n```\nCI=1 NO_COLOR=1\n\n```',
    );
    expect(formatCommandFailure(result, 'setup')).toBe(
      '准备命令 `echo "CI=$CI NO_COLOR=$NO_COLOR"; exit 3` 失败（退出码 3）。输出末尾：\n```\nCI=1 NO_COLOR=1\n\n```',
    );
  });

  it('masks the secrets in its log and output tail, a value cut between pieces of output too', async () => {
    const dir = tmpDir();
    const logPath = join(dir, 'logs', 'verify.log');
    const value = 'sk-live-0123456789';
    // The value comes out in two pieces, the pause between them making two chunks of output.
    const command = `printf 'key=sk-live-01'; sleep 0.3; printf '23456789 ok\\n'; echo "$TOKEN" >&2; echo 'not in the env: sk-live-0123456789'; exit 1 # sk-live-0123456789`;
    const result = await runCommand(command, dir, {
      timeoutMs: 10_000,
      logPath,
      env: { ...process.env, TOKEN: value },
      secrets: [value, 'abc'],
    });
    expect(result.passed).toBe(false);
    expect(result.outputTail).not.toContain(value);
    expect(result.outputTail).toContain('key=*** ok\n');
    expect(result.outputTail).toContain('not in the env: ***');
    expect(result.outputTail.split('***')).toHaveLength(4);
    const log = readFileSync(logPath, 'utf8');
    expect(log).not.toContain(value);
    // Not even the value's first piece, which the command line holds as it is.
    expect(log).not.toContain('\nkey=sk-live-01');
    // The command line too.
    expect(log).toContain('exit 1 # ***\n');
    expect(log).toContain('key=*** ok\n');
    expect(log).toMatch(/\n\[exit 1\]\n$/);
  });

  it('kills what is left of its process group once the shell is gone, after an abort', async () => {
    const dir = tmpDir();
    const started = join(dir, 'started');
    // The shell forks a child in its group, which waits; `; true` keeps the shell from exec'ing it.
    const command = `/bin/sh -c 'touch "$0"; exec sleep 60' ${JSON.stringify(started)}; true`;
    const controller = new AbortController();
    const kill = process.kill.bind(process);
    let missed = false;
    // As when the child is forked while the group is signalled: the first SIGKILL to the group
    // reaches the shell only.
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (!missed && pid < 0 && signal === 'SIGKILL') {
        missed = true;
        return kill(-pid, signal);
      }
      return kill(pid, signal);
    });
    try {
      const running = runCommand(command, dir, {
        timeoutMs: 120_000,
        logPath: join(dir, 'logs', 'verify.log'),
        env: process.env,
        signal: controller.signal,
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(started) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(existsSync(started)).toBe(true);
      controller.abort();
      const result = await running;
      expect(missed).toBe(true);
      expect(result.passed).toBe(false);
      expect(result.durationMs).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('tells of each result as its command ends, up to the first failure', async () => {
    const dir = tmpDir();
    const told: string[] = [];
    const results = await runCommands(
      ['true', 'exit 2', 'true'],
      dir,
      { timeoutMs: 10_000, logPath: join(dir, 'logs', 'verify.log'), env: process.env },
      (r) => told.push(`${r.command}:${r.exitCode}`),
    );
    expect(results.map((r) => r.command)).toEqual(['true', 'exit 2']);
    expect(told).toEqual(['true:0', 'exit 2:2']);
  });

  it('runs every command in the environment it is given: the agent one has no GitHub access', async () => {
    const dir = tmpDir();
    const ghDir = join(dir, 'gh-config');
    const base = {
      ...process.env,
      GH_TOKEN: 'gho_master',
      GITHUB_TOKEN: 'ghp_master',
      GH_ENTERPRISE_TOKEN: 'ghe_master',
      GITHUB_ENTERPRISE_TOKEN: 'ghe_master2',
      KEEP_ME: 'kept',
    };
    const results = await runCommands(['env > first.env', 'env > second.env'], dir, {
      timeoutMs: 10_000,
      logPath: join(dir, 'logs', 'setup.log'),
      env: agentEnv(base, ghDir),
    });
    expect(results.map((r) => r.passed)).toEqual([true, true]);
    for (const file of ['first.env', 'second.env']) {
      const env = readEnvFile(join(dir, file));
      expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined();
      expect(env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
      expect(env.GH_CONFIG_DIR).toBe(ghDir);
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(env.KEEP_ME).toBe('kept');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.HOME).toBe(process.env.HOME);
      expect(env.CI).toBe('1');
    }
  });

  it('leaves git no credential helper in the agent environment', async () => {
    const dir = tmpDir();
    // Only the helper set here, none from the user's config files (and no keychain lookups).
    const base: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_CONFIG')),
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '!f() { echo username=me; echo password=leaked; }; f',
    };
    const fill = "printf 'protocol=https\\nhost=example.invalid\\n\\n' | git credential fill";
    const opts = { timeoutMs: 10_000, logPath: join(dir, 'logs', 'verify.log') };

    // The helper works with the Master's environment...
    const master = await runCommand(fill, dir, { ...opts, env: base });
    expect(master.passed).toBe(true);
    expect(master.outputTail).toContain('password=leaked');

    // ...and is gone with the agents', which does not prompt for a password either.
    const agent = await runCommand(fill, dir, { ...opts, env: agentEnv(base, join(dir, 'gh')) });
    expect(agent.passed).toBe(false);
    expect(agent.outputTail).not.toContain('leaked');
  });
});

describe('firstProgram', () => {
  it('finds the program a command line starts first', () => {
    expect(firstProgram('npm test')).toBe('npm');
    expect(firstProgram('  npm ci --no-audit && npm run build')).toBe('npm');
    expect(firstProgram('CI=1 FOO=bar npx vitest run; echo done')).toBe('npx');
    expect(firstProgram('env -i PATH=/x node --version | head')).toBe('node');
    expect(firstProgram('exec pnpm lint')).toBe('pnpm');
    expect(firstProgram('"npm" test')).toBe('npm');
    expect(firstProgram('/usr/local/bin/npm test')).toBe('/usr/local/bin/npm');
  });

  it('gives up on what only the shell can tell', () => {
    expect(firstProgram('cd web && npm test')).toBeNull();
    expect(firstProgram('(cd web && npm test)')).toBeNull();
    expect(firstProgram('if true; then npm test; fi')).toBeNull();
    expect(firstProgram('$NPM test')).toBeNull();
    expect(firstProgram('~/bin/check')).toBeNull();
    expect(firstProgram('   ')).toBeNull();
  });
});

describe('environmentProblem', () => {
  /** A directory holding executable scripts `name` → body. */
  function bin(scripts: Record<string, string>): string {
    const dir = tmpDir('ares1-bin-');
    for (const [name, body] of Object.entries(scripts)) {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    return dir;
  }

  async function run(command: string, path: string) {
    const dir = tmpDir();
    const env = { ...process.env, PATH: path };
    const result = await runCommand(command, dir, {
      timeoutMs: 10_000,
      logPath: join(dir, 'logs', 'verify.log'),
      env,
    });
    return { result, env };
  }

  const system = '/usr/bin:/bin';

  it('names the program the shell could not find (exit code 127)', async () => {
    const { result, env } = await run('ares1-no-such-tool --check', system);
    expect(result.exitCode).toBe(127);
    expect(environmentProblem(result, env)).toBe('ares1-no-such-tool');
    // An absolute path that is not there counts the same.
    const gone = await run('/nowhere/bin/npm test', system);
    expect(environmentProblem(gone.result, gone.env)).toBe('/nowhere/bin/npm');
  });

  it("names a script's missing interpreter, as npm's #!/usr/bin/env node with node gone", async () => {
    const dir = bin({ 'fake-npm': '#!/usr/bin/env ares1-no-such-node\nconsole.log(1)\n' });
    const { result, env } = await run('fake-npm test', `${dir}:${system}`);
    expect(result.exitCode).toBe(127);
    expect(environmentProblem(result, env)).toBe('ares1-no-such-node');
    expect(missingProgram('fake-npm', env)).toBe('ares1-no-such-node');
    expect(missingProgram('sh', env)).toBeNull();
  });

  it('leaves a 127 from inside a program that is there, or a relative path, to the code', async () => {
    // e.g. an npm script calling a tool the repo does not install.
    const inside = await run('sh -c "ares1-no-such-tool"', system);
    expect(inside.result.exitCode).toBe(127);
    expect(environmentProblem(inside.result, inside.env)).toBeNull();
    const relative = await run('./scripts/check.sh', system);
    expect(relative.result.exitCode).toBe(127);
    expect(environmentProblem(relative.result, relative.env)).toBeNull();
    // Other failures are the code's too.
    const failed = await run('false', system);
    expect(environmentProblem(failed.result, failed.env)).toBeNull();
  });

  it('tells the first command that cannot find its program without running any', () => {
    const dir = bin({ 'fake-npm': '#!/usr/bin/env ares1-no-such-node\nconsole.log(1)\n' });
    const env = { ...process.env, PATH: `${dir}:${system}` };
    expect(
      firstMissingCommand(
        ['cd web && ares1-no-such-tool', './scripts/check.sh', 'grep -q ok f', 'fake-npm test'],
        env,
      ),
    ).toEqual({ command: 'fake-npm test', missing: 'ares1-no-such-node' });
    expect(
      firstMissingCommand(['FOO=1 ares1-no-such-tool --check', '/nowhere/bin/npm test'], env),
    ).toEqual({ command: 'FOO=1 ares1-no-such-tool --check', missing: 'ares1-no-such-tool' });
    // Shell words and relative paths cannot be told, or are the code's.
    expect(firstMissingCommand(['cd web && npm test', 'node_modules/.bin/vitest'], env)).toBeNull();
    expect(firstMissingCommand([], env)).toBeNull();
  });
});

describe('runCommand in a container', () => {
  afterEach(() => setLang('zh'));

  const CJK = /[　-〿一-鿿＀-￯]/;
  const user = `${process.getuid?.()}:${process.getgid?.()}`;

  function container(docker: FakeDocker, env: Record<string, string> = {}): CommandContainer {
    return { image: 'node:24', bin: docker.bin, env };
  }

  function opts(dir: string, extra: Partial<Parameters<typeof runCommand>[2]> = {}) {
    return {
      timeoutMs: 10_000,
      logPath: join(dir, 'logs', 'verify.log'),
      env: process.env,
      ...extra,
    };
  }

  it('runs the command through docker run, the worktree mounted as this user, its variables in an env-file', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const token = 'sk-container-0123456789';
    const multiline = 'first line\nsecond-line-9876543210';
    // Longer than a line docker reads of an env-file.
    const long = 'L'.repeat(70_000);
    const command =
      'echo "TOKEN=$TOKEN HOME=$HOME CI=$CI NO_COLOR=$NO_COLOR"; printf %s "$MULTI" > multi.txt; printf %s "$LONG" > long.txt; env > env.txt; pwd > pwd.txt';
    const result = await runCommand(
      command,
      dir,
      opts(dir, {
        env: { ...process.env, KEEP_ME: 'host-only' },
        secrets: [token, multiline],
        container: container(docker, { TOKEN: token, MULTI: multiline, LONG: long }),
      }),
    );
    expect(result.passed).toBe(true);
    expect(result.image).toBe('node:24');
    expect(result.environment).toBeUndefined();
    expect(environmentProblem(result, process.env)).toBeNull();

    const runs = docker.runs();
    expect(runs).toHaveLength(1);
    const [run] = runs;
    if (!run?.envFile) throw new Error('no env-file');
    expect(run.name).toMatch(/^ares1-[0-9a-f]+$/);
    expect(run.args).toEqual([
      'run',
      '--rm',
      '--init',
      '--name',
      run.name,
      '--user',
      user,
      '-v',
      `${dir}:${dir}`,
      '-w',
      dir,
      '--env-file',
      run.envFile.path,
      '--env',
      'MULTI',
      '--env',
      'LONG',
      'node:24',
      '/bin/sh',
      '-c',
      command,
    ]);
    // No value on docker's command line, not even a piece of one.
    for (const arg of run.args) {
      expect(arg).not.toContain('sk-container');
      expect(arg).not.toContain('second-line');
      expect(arg).not.toContain('LLLL');
    }
    // The env-file: the container's variables only, none of this machine's; outside the
    // mounted worktree, only the user can read it, and it is gone once the command is over.
    expect(relative(dir, run.envFile.path).startsWith('..')).toBe(true);
    expect(run.envFile.mode).toBe(0o600);
    expect(run.envFile.dirMode).toBe(0o700);
    expect(run.envFile.content.split('\n').filter(Boolean).sort()).toEqual(
      ['CI=1', 'FORCE_COLOR=0', 'HOME=/tmp', 'NO_COLOR=1', `TOKEN=${token}`].sort(),
    );
    expect(existsSync(run.envFile.path)).toBe(false);
    expect(existsSync(dirname(run.envFile.path))).toBe(false);
    // The values a line cannot hold go by name, from the docker CLI's environment, which is
    // this machine's.
    expect(run.byName).toEqual({ MULTI: multiline, LONG: long });
    expect(run.cli).toEqual({ PATH: process.env.PATH, HOME: process.env.HOME });

    // What the command saw in the container.
    const env = readEnvFile(join(dir, 'env.txt'));
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.HOME).toBe('/tmp');
    expect(env.TOKEN).toBe(token);
    expect(env.KEEP_ME).toBeUndefined();
    expect(readFileSync(join(dir, 'multi.txt'), 'utf8')).toBe(multiline);
    expect(readFileSync(join(dir, 'long.txt'), 'utf8')).toBe(long);
    expect(realpathSync(readFileSync(join(dir, 'pwd.txt'), 'utf8').trim())).toBe(realpathSync(dir));

    // Secrets masked as ever; the log shows the command, not docker's.
    expect(result.outputTail.trim()).toBe('TOKEN=*** HOME=/tmp CI=1 NO_COLOR=1');
    const log = readFileSync(join(dir, 'logs', 'verify.log'), 'utf8');
    expect(log).not.toContain(token);
    expect(log).toContain(`\n$ ${command}\n`);
    expect(log).not.toContain('--env-file');
    expect(log).toMatch(/\n\[exit 0\]\n$/);
  });

  it("joins a service container's network when given one, the look in the image never", async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const network = 'ares1-serve-run-0123456789-stage-0123456789';
    // The service's container, running.
    docker.addContainer(network);
    const command = 'echo ok';
    const joined = await runCommand(
      command,
      dir,
      opts(dir, { container: { ...container(docker, { TOKEN: 'x' }), network } }),
    );
    expect(joined.passed).toBe(true);
    const [run] = docker.runs();
    if (!run?.envFile) throw new Error('no env-file');
    expect(run.args).toEqual([
      'run',
      '--rm',
      '--init',
      '--name',
      run.name,
      '--user',
      user,
      '-v',
      `${dir}:${dir}`,
      '-w',
      dir,
      '--network',
      `container:${network}`,
      '--env-file',
      run.envFile.path,
      'node:24',
      '/bin/sh',
      '-c',
      command,
    ]);

    // With the service's container gone (`--rm` once it ended), docker exits 125, which the
    // command alone cannot tell from an image docker cannot run, nor can the probe after it,
    // which joins the same network.
    const gone = fakeDocker();
    const orphan = await runCommand(
      command,
      dir,
      opts(dir, { container: { ...container(gone), network } }),
    );
    expect(orphan).toMatchObject({
      passed: false,
      exitCode: 125,
      environment: { kind: 'image', missing: 'node:24' },
    });
    expect(orphan.outputTail).toContain(`No such container: ${network}.`);
    const orphanRuns = gone.runs();
    expect(orphanRuns.map((r) => r.script)).toEqual([command, ':']);
    expect(orphanRuns[1]?.network).toBe(`container:${network}`);

    // Without one, the arguments are those of any command.
    const alone = fakeDocker();
    await runCommand(command, dir, opts(dir, { container: container(alone) }));
    expect(alone.runs()[0]?.args).not.toContain('--network');

    // A 127 is looked into in a container of the image alone, on docker's default network.
    const missing = fakeDocker();
    missing.addContainer(network);
    const result = await runCommand(
      'ares1-no-such-tool --check',
      dir,
      opts(dir, { container: { ...container(missing), network } }),
    );
    expect(result.environment).toEqual({ kind: 'program', missing: 'ares1-no-such-tool' });
    const runs = missing.runs();
    expect(runs).toHaveLength(2);
    expect(runs[0]?.args).toContain(`container:${network}`);
    expect(runs[1]?.script).toBe("command -v 'ares1-no-such-tool' >/dev/null || exit 3");
    expect(runs[1]?.args).not.toContain('--network');
    expect(runs[1]?.args).not.toContain(`container:${network}`);
  });

  it('finds docker by name in PATH, each of the commands in a container of its own', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    spawned.bins.length = 0;
    const results = await runCommands(
      ['true', 'exit 2', 'true'],
      dir,
      opts(dir, {
        env: { ...process.env, PATH: `${docker.dir}:${process.env.PATH}` },
        container: { image: 'node:24', bin: 'docker', env: {} },
      }),
    );
    expect(results.map((r) => [r.command, r.exitCode, r.image])).toEqual([
      ['true', 0, 'node:24'],
      ['exit 2', 2, 'node:24'],
    ]);
    expect(results[1]?.environment).toBeUndefined();
    const runs = docker.runs();
    expect(runs.map((r) => r.script)).toEqual(['true', 'exit 2']);
    expect(new Set(runs.map((r) => r.name)).size).toBe(2);
    // What the spy sees, for the test that nothing is spawned without docker.
    expect(spawned.bins).toEqual(['docker', 'docker']);
  });

  it('removes the container by name when the command times out', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const result = await runCommand(
      'sleep 60',
      dir,
      opts(dir, { timeoutMs: 2000, container: container(docker) }),
    );
    expect(result.timedOut).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.environment).toBeUndefined();
    expect(result.durationMs).toBeLessThan(10_000);
    const [run] = docker.runs();
    expect(run?.name).toMatch(/^ares1-/);
    // Removed before the result was given.
    expect(docker.calls().at(-1)?.args).toEqual(['rm', '-f', run?.name]);
    expect(existsSync(run?.envFile?.path ?? '')).toBe(false);
  });

  it('removes the container by name when the command is stopped', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const started = join(dir, 'started');
    const controller = new AbortController();
    const running = runCommand(
      'touch started; sleep 60',
      dir,
      opts(dir, { timeoutMs: 120_000, signal: controller.signal, container: container(docker) }),
    );
    await waitFor(() => existsSync(started), 'the command to start');
    controller.abort();
    const result = await running;
    expect(result.passed).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeLessThan(10_000);
    const [run] = docker.runs();
    expect(docker.calls().map((c) => c.args[0])).toEqual(['run', 'rm']);
    expect(docker.calls().at(-1)?.args).toEqual(['rm', '-f', run?.name]);
    expect(existsSync(run?.envFile?.path ?? '')).toBe(false);
  });

  it('tells an image docker could not run (exit code 125)', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const result = await runCommand(
      'npm test',
      dir,
      opts(dir, { container: { ...container(docker), image: FAKE_DOCKER_MISSING_IMAGE } }),
    );
    expect(result.exitCode).toBe(125);
    expect(result.passed).toBe(false);
    expect(result.environment).toEqual({ kind: 'image', missing: FAKE_DOCKER_MISSING_IMAGE });
    expect(environmentProblem(result, process.env)).toBe(FAKE_DOCKER_MISSING_IMAGE);
    // The command's output only: the probe's, the same error, is not in it.
    expect(result.outputTail.match(/Unable to find image/g)).toHaveLength(1);
    // `:` with the same options failed too; no look for the program: docker ran nothing.
    const runs = docker.runs();
    expect(runs.map((r) => r.script)).toEqual(['npm test', ':']);
    expect(runs[1]?.image).toBe(FAKE_DOCKER_MISSING_IMAGE);
    const log = readFileSync(join(dir, 'logs', 'verify.log'), 'utf8');
    expect(log).toContain("\n[probe: ':' with the same docker run options, exit 125]\n");
    expect(log).toMatch(/\n\[exit 125\]\n$/);
  });

  it('leaves a 125 the command exits with by itself to the code, once `:` runs with the same options', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const network = 'ares1-serve-run-0123456789-stage-0123456789';
    docker.addContainer(network);
    const token = 'sk-probe-0123456789';
    const multiline = 'first line\nsecond-line-9876543210';
    const command = 'echo "own failure $TOKEN"; exit 125';
    const result = await runCommand(
      command,
      dir,
      opts(dir, {
        secrets: [token, multiline],
        container: { ...container(docker, { TOKEN: token, MULTI: multiline }), network },
      }),
    );
    expect(result).toMatchObject({
      passed: false,
      exitCode: 125,
      timedOut: false,
      image: 'node:24',
    });
    expect(result.environment).toBeUndefined();
    expect(environmentProblem(result, process.env)).toBeNull();
    expect(result.outputTail.trim()).toBe('own failure ***');
    expect(formatCommandFailure(result)).toContain('退出码 125');

    // The probe: the command's options exactly, its own name and `:` aside, on the same
    // network, with the same env-file, still there as it ran, and the same variables by name.
    const [run, probe] = docker.runs();
    if (!run?.envFile || !probe?.envFile) throw new Error('no env-file');
    expect(docker.runs()).toHaveLength(2);
    expect(probe.script).toBe(':');
    expect(probe.name).not.toBe(run.name);
    const options = (args: string[], name: string) =>
      args.slice(0, -1).map((arg) => (arg === name ? '<name>' : arg));
    expect(options(probe.args, probe.name)).toEqual(options(run.args, run.name));
    expect(probe.network).toBe(`container:${network}`);
    expect(probe.envFile).toEqual(run.envFile);
    expect(probe.byName).toEqual({ MULTI: multiline });
    // Gone once the probe is over.
    expect(existsSync(dirname(run.envFile.path))).toBe(false);

    // A line of the log says what the probe found; its output is no part of the command's.
    const log = readFileSync(join(dir, 'logs', 'verify.log'), 'utf8');
    expect(log).not.toContain(token);
    expect(log).toContain("\n[probe: ':' with the same docker run options, exit 0]\n[exit 125]\n");
  });

  it('tells the image when the probe after a 125 cannot tell: stopped or out of time', async () => {
    const dir = tmpDir();
    const bin = join(tmpDir('ares1-docker-'), 'docker');
    const probing = join(dir, 'probing');
    // Exits 125 for the command; hangs for the probe, `:` being its last argument.
    writeFileSync(
      bin,
      `#!/bin/sh\nfor arg; do last=$arg; done\nif [ "$last" = ":" ]; then touch ${JSON.stringify(probing)}; exec sleep 30; fi\nexit 125\n`,
    );
    chmodSync(bin, 0o755);
    const hanging = { image: 'node:24', bin, env: { TOKEN: 'x' } };

    const controller = new AbortController();
    const running = runCommand(
      'npm test',
      dir,
      opts(dir, { timeoutMs: 120_000, signal: controller.signal, container: hanging }),
    );
    await waitFor(() => existsSync(probing), 'the probe to start');
    controller.abort();
    const stopped = await running;
    expect(stopped).toMatchObject({
      passed: false,
      exitCode: 125,
      timedOut: false,
      environment: { kind: 'image', missing: 'node:24' },
    });
    expect(stopped.durationMs).toBeLessThan(10_000);
    const log = readFileSync(join(dir, 'logs', 'verify.log'), 'utf8');
    expect(log).toContain("\n[probe: ':' with the same docker run options, stopped]\n");

    // Within the command's timeout, though not the command's: it ended by itself.
    const timedOut = await runCommand(
      'npm test',
      dir,
      opts(dir, { timeoutMs: 1000, container: hanging }),
    );
    expect(timedOut).toMatchObject({
      passed: false,
      exitCode: 125,
      timedOut: false,
      environment: { kind: 'image', missing: 'node:24' },
    });
    expect(timedOut.durationMs).toBeLessThan(10_000);

    // Stopped before the probe: none.
    rmSync(probing);
    const before = new AbortController();
    before.abort();
    const aborted = await runCommand(
      'npm test',
      dir,
      opts(dir, { signal: before.signal, container: hanging }),
    );
    expect(aborted.environment).toEqual({ kind: 'image', missing: 'node:24' });
    expect(existsSync(probing)).toBe(false);
  });

  it('tells a program the image does not have (exit code 127), whatever this machine has', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const result = await runCommand(
      'ares1-no-such-tool --check',
      dir,
      opts(dir, { container: container(docker) }),
    );
    expect(result.exitCode).toBe(127);
    expect(result.environment).toEqual({ kind: 'program', missing: 'ares1-no-such-tool' });
    expect(environmentProblem(result, process.env)).toBe('ares1-no-such-tool');
    // Looked for in a container of the same image, the name quoted for the shell.
    const runs = docker.runs();
    expect(runs).toHaveLength(2);
    const probe = runs[1];
    expect(probe?.image).toBe('node:24');
    expect(probe?.script).toBe("command -v 'ares1-no-such-tool' >/dev/null || exit 3");
    expect(probe?.args).toContain('--user');
    expect(probe?.args).not.toContain('--env-file');
    expect(probe?.name).not.toBe(runs[0]?.name);

    // sh is in this machine's PATH, not in the image's: the image is what counts.
    const bare = fakeDocker({ path: tmpDir('ares1-empty-path-') });
    const sh = await runCommand('sh -c true', dir, opts(dir, { container: container(bare) }));
    expect(sh.environment).toEqual({ kind: 'program', missing: 'sh' });
    expect(environmentProblem(sh, process.env)).toBe('sh');
  });

  it('tells an image without /bin/sh', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const result = await runCommand(
      'cd web && npm test',
      dir,
      opts(dir, { container: { ...container(docker), image: FAKE_DOCKER_NO_SHELL_IMAGE } }),
    );
    expect(result.exitCode).toBe(127);
    expect(result.environment).toEqual({ kind: 'program', missing: '/bin/sh' });
    expect(docker.runs().map((r) => r.script)).toEqual(['cd web && npm test', ':']);
  });

  it('leaves a 127 from inside a program the image has, or from a relative path, to the code', async () => {
    const docker = fakeDocker();
    const dir = tmpDir();
    const inside = await runCommand(
      'sh -c "ares1-no-such-tool"',
      dir,
      opts(dir, { container: container(docker) }),
    );
    expect(inside.exitCode).toBe(127);
    expect(inside.image).toBe('node:24');
    expect(inside.environment).toBeUndefined();
    expect(environmentProblem(inside, process.env)).toBeNull();
    expect(docker.runs()[1]?.script).toBe("command -v 'sh' >/dev/null || exit 3");

    const relativePath = await runCommand(
      './scripts/check.sh',
      dir,
      opts(dir, { container: container(docker) }),
    );
    expect(relativePath.exitCode).toBe(127);
    expect(relativePath.environment).toBeUndefined();
    expect(environmentProblem(relativePath, process.env)).toBeNull();
    // Only the shell was looked for: the file is the worktree's.
    expect(docker.runs()[3]?.script).toBe(':');
  });

  it('tells a missing docker without running anything', async () => {
    const dir = tmpDir();
    const env = { ...process.env, PATH: '/usr/bin:/bin' };
    const bin = 'ares1-no-such-docker';
    spawned.bins.length = 0;
    const result = await runCommand(
      'npm test',
      dir,
      opts(dir, { env, container: { image: 'node:24', bin, env: { TOKEN: 'x' } } }),
    );
    expect(spawned.bins).toEqual([]);
    expect(result).toMatchObject({
      command: 'npm test',
      passed: false,
      exitCode: null,
      timedOut: false,
      image: 'node:24',
      environment: { kind: 'docker', missing: bin },
    });
    expect(environmentProblem(result, env)).toBe(bin);
    expect(result.outputTail).toContain('找不到 docker（ares1-no-such-docker）');
    expect(result.outputTail).toContain('bins.docker');
    const log = readFileSync(join(dir, 'logs', 'verify.log'), 'utf8');
    expect(log).toContain('\n$ npm test\n');
    expect(log).toContain('找不到 docker');
    expect(log).toMatch(/\n\[exit null\]\n$/);

    // An absolute path that is not there counts the same.
    const gone = join(tmpDir(), 'docker');
    const absolute = await runCommand(
      'npm test',
      dir,
      opts(dir, { container: { image: 'node:24', bin: gone, env: {} } }),
    );
    expect(absolute.environment).toEqual({ kind: 'docker', missing: gone });
    expect(spawned.bins).toEqual([]);
  });

  it('checks only for docker before running the commands of a container', () => {
    const docker = fakeDocker();
    const env = { ...process.env, PATH: '/usr/bin:/bin' };
    // This machine's PATH has no say on what the image has.
    expect(firstMissingCommand(['ares1-no-such-tool --check'], env, container(docker))).toBeNull();
    const bin = 'ares1-no-such-docker';
    expect(firstMissingCommand(['cd web', 'npm test'], env, { bin })).toEqual({
      command: 'cd web',
      missing: bin,
      environment: { kind: 'docker', missing: bin },
    });
    expect(firstMissingCommand([], env, { bin })).toBeNull();
  });

  it("makes a repo's container of its image, the docker of bins and its variables", () => {
    expect(dockerBin({})).toBe('docker');
    expect(dockerBin({ docker: '/opt/docker/bin/docker', gh: '/usr/bin/gh' })).toBe(
      '/opt/docker/bin/docker',
    );
    expect(commandContainer(null, {}, { TOKEN: 'x' })).toBeUndefined();
    expect(commandContainer(undefined, {})).toBeUndefined();
    expect(
      commandContainer(
        { image: 'node:24' },
        { docker: '/opt/docker' },
        { TOKEN: 'x', PATH: '/evil', HOME: '/home/x', GH_TOKEN: 'g', PORT: '1', ARES1_X: 'y' },
      ),
    ).toEqual({ image: 'node:24', bin: '/opt/docker', env: { TOKEN: 'x' } });
    // The Run's temporary directory, made absolute; TMPDIR of the repo's is reserved.
    const tmp = tmpDir('ares1-run-tmp-');
    expect(
      commandContainer({ image: 'node:24' }, {}, { TOKEN: 'x', TMPDIR: '/repo-tmp' }, tmp),
    ).toEqual({ image: 'node:24', bin: 'docker', env: { TOKEN: 'x' }, tmpDir: tmp });
    expect(commandContainer({ image: 'node:24' }, {}, {}, 'rel/tmp')?.tmpDir).toBe(
      join(process.cwd(), 'rel/tmp'),
    );
    expect(commandContainer({ image: 'node:24' }, {}, {}, '')).not.toHaveProperty('tmpDir');
    // Gitea's token variables, and the one config.yaml names, stay out of the container.
    expect(
      commandContainer(
        { image: 'node:24' },
        {},
        { TOKEN: 'x', GITEA_TOKEN: 'g', FORGEJO_TOKEN: 'f', MY_PAT: 'p' },
        undefined,
        ['MY_PAT'],
      ),
    ).toEqual({ image: 'node:24', bin: 'docker', env: { TOKEN: 'x' } });
  });

  it("reads how a repo's commands run, on this machine or in its image, as every caller does", () => {
    const paths = homePaths(tmpDir());
    writeRepoEnv(paths, 'r1', { TOKEN: 'sk-repo-1234567890' });
    saveRepoFiles(paths, 'r1', { '.env': 'API_KEY=file-secret-0987\n' });
    const tmp = tmpDir('ares1-run-tmp-');

    // On this machine: the agents' environment with the repo's variables and TMPDIR, for the
    // commands themselves; nothing for a container.
    const here = repoCommandEnv(paths, { id: 'r1', container: null }, { bins: {} }, tmp);
    expect(here.container).toBeUndefined();
    expect(here.processEnv).toBe(here.env);
    expect(here.env).toMatchObject({ TOKEN: 'sk-repo-1234567890', TMPDIR: tmp });
    expect(here.env.PATH).toBe(process.env.PATH);
    expect(here.env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(here.secrets).toEqual(
      expect.arrayContaining(['sk-repo-1234567890', 'file-secret-0987']),
    );
    expect(here.files).toEqual({ '.env': 'API_KEY=file-secret-0987\n' });
    expect(commandOptions(here)).toEqual({ env: here.env, secrets: here.secrets });
    // A stage's service's variables over the repo's.
    const service = { env: { PORT: '4000', ARES1_SERVICE_URL: 'http://127.0.0.1:4000' } };
    expect(commandOptions(here, { ...service, container: null }).env).toMatchObject({
      TOKEN: 'sk-repo-1234567890',
      PORT: '4000',
    });

    // In the image: the variables and the temporary directory go to the container, and the
    // docker CLI goes without them.
    const image = repoCommandEnv(
      paths,
      { id: 'r1', container: { image: 'node:24' } },
      { bins: { docker: '/opt/docker' } },
      tmp,
    );
    expect(image.container).toEqual({
      image: 'node:24',
      bin: '/opt/docker',
      env: { TOKEN: 'sk-repo-1234567890' },
      tmpDir: tmp,
    });
    expect(image.env.TOKEN).toBe('sk-repo-1234567890');
    expect(image.processEnv.TOKEN).toBeUndefined();
    expect(image.processEnv.TMPDIR).toBe(process.env.TMPDIR);
    expect(image.processEnv.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(commandOptions(image)).toEqual({
      env: image.processEnv,
      secrets: image.secrets,
      container: image.container,
    });
    // A service in a container of its own: each command's container joins its network.
    expect(commandOptions(image, { ...service, container: 'ares1-svc-1' }).container).toEqual({
      ...image.container,
      env: { TOKEN: 'sk-repo-1234567890', ...service.env },
      network: 'ares1-svc-1',
    });

    // No temporary directory of their own (the checks of a merge from the remote): the system's.
    const plain = repoCommandEnv(
      paths,
      { id: 'r1', container: { image: 'node:24' } },
      { bins: {} },
    );
    expect(plain.env.TMPDIR).toBe(process.env.TMPDIR);
    expect(plain.container).not.toHaveProperty('tmpDir');
  });

  it("keeps the Gitea token variables out of a repo's commands, on this machine and in its image", () => {
    const paths = homePaths(tmpDir());
    // Saved before config.yaml's token_env named it: still the repo's, never its commands'.
    writeRepoEnv(paths, 'r1', { TOKEN: 'sk-repo-1234567890', MY_GITEA_PAT: 'repo-value' });
    const master = {
      bins: {},
      gitea: GiteaSchema.parse({ url: 'https://codeberg.org', token_env: 'MY_GITEA_PAT' }),
    };
    vi.stubEnv('MY_GITEA_PAT', 'master-gitea-token');
    vi.stubEnv('GITEA_TOKEN', 'master-default-token');
    vi.stubEnv('FORGEJO_TOKEN', 'master-forgejo-token');
    try {
      const here = repoCommandEnv(paths, { id: 'r1', container: null }, master);
      expect(here.env.TOKEN).toBe('sk-repo-1234567890');
      for (const name of ['MY_GITEA_PAT', 'GITEA_TOKEN', 'FORGEJO_TOKEN']) {
        expect(here.env, name).not.toHaveProperty(name);
      }
      const image = repoCommandEnv(paths, { id: 'r1', container: { image: 'node:24' } }, master);
      expect(image.container?.env).toEqual({ TOKEN: 'sk-repo-1234567890' });
      for (const name of ['MY_GITEA_PAT', 'GITEA_TOKEN', 'FORGEJO_TOKEN']) {
        expect(image.processEnv, name).not.toHaveProperty(name);
      }
      expect(dockerCliEnv(paths.agentGhConfigDir, ['MY_GITEA_PAT'])).not.toHaveProperty(
        'MY_GITEA_PAT',
      );
      // Without a gitea section, the name is the repo's like any other; the fixed ones never are.
      const none = repoCommandEnv(paths, { id: 'r1', container: null }, { bins: {} });
      expect(none.env.MY_GITEA_PAT).toBe('repo-value');
      expect(none.env).not.toHaveProperty('GITEA_TOKEN');
      expect(none.env).not.toHaveProperty('FORGEJO_TOKEN');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("mounts the Run's temporary directory at its own path as the container's TMPDIR, the looks into the image too", async () => {
    const dir = tmpDir();
    const tmp = tmpDir('ares1-run-tmp-');
    /** What each `docker run` mounted (`-v`). */
    const mounts = (args: string[]) =>
      args.flatMap((arg, i) => (args[i - 1] === '-v' ? [arg] : []));
    const docker = fakeDocker();
    const command = 'printf %s "$TMPDIR" > tmpdir.txt; touch "$TMPDIR/left"';
    const result = await runCommand(
      command,
      dir,
      opts(dir, { container: { ...container(docker, { TOKEN: 'x' }), tmpDir: tmp } }),
    );
    expect(result.passed).toBe(true);
    const [run] = docker.runs();
    if (!run?.envFile) throw new Error('no env-file');
    expect(run.args).toEqual([
      'run',
      '--rm',
      '--init',
      '--name',
      run.name,
      '--user',
      user,
      '-v',
      `${dir}:${dir}`,
      '-v',
      `${tmp}:${tmp}`,
      '-w',
      dir,
      '--env-file',
      run.envFile.path,
      'node:24',
      '/bin/sh',
      '-c',
      command,
    ]);
    expect(run.envFile.content.split('\n').filter(Boolean).sort()).toEqual(
      ['CI=1', 'FORCE_COLOR=0', 'HOME=/tmp', 'NO_COLOR=1', `TMPDIR=${tmp}`, 'TOKEN=x'].sort(),
    );
    // What the command saw, and left where the Run's temporary directory is.
    expect(readFileSync(join(dir, 'tmpdir.txt'), 'utf8')).toBe(tmp);
    expect(existsSync(join(tmp, 'left'))).toBe(true);

    // The probe after a 125 runs with the command's options: the same mounts and env-file.
    const own = fakeDocker();
    const exited = await runCommand(
      'exit 125',
      dir,
      opts(dir, { container: { ...container(own), tmpDir: tmp } }),
    );
    expect(exited.environment).toBeUndefined();
    const probed = own.runs();
    expect(probed.map((r) => r.script)).toEqual(['exit 125', ':']);
    for (const r of probed) expect(mounts(r.args)).toEqual([`${dir}:${dir}`, `${tmp}:${tmp}`]);
    expect(probed[1]?.envFile?.content).toContain(`\nTMPDIR=${tmp}\n`);

    // The look for a program the image lacks after a 127 mounts it as well.
    const lacking = fakeDocker();
    const missing = await runCommand(
      'ares1-no-such-tool --check',
      dir,
      opts(dir, { container: { ...container(lacking), tmpDir: tmp } }),
    );
    expect(missing.environment).toEqual({ kind: 'program', missing: 'ares1-no-such-tool' });
    const looked = lacking.runs();
    expect(looked).toHaveLength(2);
    for (const r of looked) expect(mounts(r.args)).toEqual([`${dir}:${dir}`, `${tmp}:${tmp}`]);

    // Without it, the worktree alone and no TMPDIR: the image's own.
    const alone = fakeDocker();
    await runCommand(
      'printf %s "$TMPDIR" > tmpdir.txt',
      dir,
      opts(dir, { container: container(alone) }),
    );
    const [plain] = alone.runs();
    expect(mounts(plain?.args ?? [])).toEqual([`${dir}:${dir}`]);
    expect(plain?.envFile?.content).not.toContain('TMPDIR');
    expect(readFileSync(join(dir, 'tmpdir.txt'), 'utf8')).toBe('');
  });

  it('tells it in English', async () => {
    setLang('en');
    const dir = tmpDir();
    const env = { ...process.env, PATH: '/usr/bin:/bin' };
    const result = await runCommand(
      'npm test',
      dir,
      opts(dir, { env, container: { image: 'node:24', bin: 'ares1-no-such-docker', env: {} } }),
    );
    expect(result.outputTail).toContain('docker (ares1-no-such-docker) was not found');
    expect(result.outputTail).toContain('bins.docker');
    expect(result.outputTail).not.toMatch(CJK);
    expect(formatCommandFailure(result)).not.toMatch(CJK);
    expect(formatCommandFailure(result, 'setup')).not.toMatch(CJK);

    const docker = fakeDocker();
    const image = await runCommand(
      'npm test',
      dir,
      opts(dir, { container: { ...container(docker), image: FAKE_DOCKER_MISSING_IMAGE } }),
    );
    expect(formatCommandFailure(image)).toMatch(
      /^Verify command `npm test` failed \(exit code 125\)/,
    );
    expect(formatCommandFailure(image)).not.toMatch(CJK);
  });
});

describe('sweepEnvFileDirs', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
    vi.restoreAllMocks();
  });

  const DAY = ENV_FILE_DIR_MAX_AGE_MS;
  /** Sets the times of `path` itself, a symbolic link's own and not its target's, `ago` ms back. */
  const age = (path: string, ago: number) => {
    const at = new Date(Date.now() - ago);
    lutimesSync(path, at, at);
  };
  const CJK = /[　-〿一-鿿＀-￯]/;
  /** A directory as `writeEnvFile` leaves one, named `name` in `root`, `ago` ms old. */
  const envDir = (root: string, name: string, ago: number) => {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'env'), 'TOKEN=s3cret\n', { mode: 0o600 });
    age(dir, ago);
    return dir;
  };

  it('removes only the directories of env-files of this user older than a day', async () => {
    const root = tmpDir();
    const old = envDir(root, 'ares1-env-old', DAY + 60_000);
    const fresh = envDir(root, 'ares1-env-fresh', DAY - 60_000);
    const other = envDir(root, 'ares1-other-old', 7 * DAY);
    const file = join(root, 'ares1-env-file');
    writeFileSync(file, 'TOKEN=s3cret\n');
    age(file, 7 * DAY);
    // A link of the name to an old directory: the link and the directory it points to stay.
    const target = envDir(tmpDir(), 'ares1-env-target', 7 * DAY);
    const link = join(root, 'ares1-env-link');
    symlinkSync(target, link);
    age(link, 7 * DAY);

    expect(await sweepEnvFileDirs({ root, now: Date.now() })).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('TOKEN=s3cret\n');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(target, 'env'), 'utf8')).toBe('TOKEN=s3cret\n');
    // Nothing left to remove a second time.
    expect(await sweepEnvFileDirs({ root, now: Date.now() })).toEqual([]);
  });

  it('goes by now and the age it is given', async () => {
    const root = tmpDir();
    const dir = envDir(root, 'ares1-env-hour', 3_600_000);
    expect(await sweepEnvFileDirs({ root, now: Date.now() })).toEqual([]);
    expect(await sweepEnvFileDirs({ root, now: Date.now() + DAY })).toEqual([dir]);
    const short = envDir(root, 'ares1-env-minutes', 10 * 60_000);
    expect(await sweepEnvFileDirs({ root, now: Date.now(), maxAgeMs: 60_000 })).toEqual([short]);
  });

  it.skipIf(typeof process.getuid !== 'function')("leaves another user's directories", async () => {
    const root = tmpDir();
    const dir = envDir(root, 'ares1-env-theirs', 7 * DAY);
    const uid = (process.getuid as () => number)();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(await sweepEnvFileDirs({ root, now: Date.now() })).toEqual([]);
    expect(existsSync(join(dir, 'env'))).toBe(true);
  });

  // root can remove anything.
  it.skipIf(typeof process.getuid !== 'function' || process.getuid() === 0)(
    'skips a directory it cannot remove, without throwing',
    async () => {
      const root = tmpDir();
      const stuck = envDir(root, 'ares1-env-stuck', 7 * DAY);
      chmodSync(root, 0o500);
      try {
        expect(await sweepEnvFileDirs({ root, now: Date.now() })).toEqual([]);
      } finally {
        chmodSync(root, 0o700);
      }
      expect(existsSync(stuck)).toBe(true);
    },
  );

  it('throws when it cannot list the directory', async () => {
    await expect(
      sweepEnvFileDirs({ root: join(tmpDir(), 'missing'), now: Date.now() }),
    ).rejects.toThrow(/ENOENT/);
  });

  it('is swept by the Master when it starts', async () => {
    const root = tmpDir();
    const old = envDir(root, 'ares1-env-old', DAY + 60_000);
    const fresh = envDir(root, 'ares1-env-fresh', 60_000);
    h = await harness({ master: { envFileRoot: root } });
    await waitFor(() => !existsSync(old), 'the old env-file directory to go');
    expect(existsSync(join(fresh, 'env'))).toBe(true);
  });

  it('is told of in the Master output when it fails, in either language', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = join(tmpDir(), 'missing');
    h = await harness({ master: { envFileRoot: root } });
    const told = () => warn.mock.calls.map(([message]) => String(message));
    await waitFor(
      () => told().some((m) => m.startsWith('[容器] 补删系统临时目录里留下的 env-file 目录')),
      'the warning',
    );
    await h.close();

    setLang('en');
    try {
      h = await harness({ master: { envFileRoot: root } });
      await waitFor(
        () =>
          told().some((m) => m.startsWith('[containers] Could not remove the leftover env-file')),
        'the English warning',
      );
      const english = told().find((m) =>
        m.startsWith('[containers] Could not remove the leftover env-file'),
      );
      expect(english).not.toMatch(CJK);
    } finally {
      setLang('zh');
    }
  });
});
