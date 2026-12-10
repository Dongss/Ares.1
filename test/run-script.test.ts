import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentEnv } from '../src/adapters/process.js';
import { removeContainersNamed } from '../src/verify/commands.js';
import {
  isDockerCliVar,
  removeRunScript,
  runContainerPrefix,
  runEnvFileText,
  runScriptDir,
  runScriptUsed,
  usedRunScripts,
  writeRunScript,
} from '../src/verify/run-script.js';
import { fakeDocker, tmpDir, writeFile } from './helpers.js';

const SECRET = 'ares1-run-secret-0123456789';
const IMAGE = 'ares1-test/node:24';
const CONSTANTS = 'CI=1\nFORCE_COLOR=0\nNO_COLOR=1\nHOME=/tmp\n';

/**
 * A worktree with a subdirectory, ares1-run written for it with a fake docker, and the agent's
 * environment with the repo's variables `vars` and the script first in PATH (`agentEnv`).
 * `run` calls it through a shell, as an agent does.
 */
const setup = (
  opts: {
    vars?: Record<string, string>;
    service?: boolean;
    network?: string;
    worktreeName?: string;
    base?: NodeJS.ProcessEnv;
    /** The Run's temporary directory (`RunScriptOptions.tmpDir`), the agent's TMPDIR too. */
    tmp?: string;
  } = {},
) => {
  const docker = fakeDocker();
  const worktree = join(tmpDir('ares1-wt-'), opts.worktreeName ?? 'run-1');
  mkdirSync(join(worktree, 'sub'), { recursive: true });
  const vars = opts.vars ?? { TOKEN: SECRET };
  const script = writeRunScript({
    dir: runScriptDir(join(tmpDir('ares1-data-'), 'agent-run'), 'run-1'),
    runId: 'run-1',
    workdir: worktree,
    image: IMAGE,
    bin: docker.bin,
    names: Object.keys(vars),
    service: opts.service ?? false,
    ...(opts.network ? { network: opts.network } : {}),
    ...(opts.tmp !== undefined ? { tmpDir: opts.tmp } : {}),
    env: process.env,
  });
  const ghDir = join(tmpDir('ares1-gh-'), 'gh');
  const env = agentEnv(opts.base ?? process.env, ghDir, vars, {
    binDir: script.binDir,
    ...(opts.tmp !== undefined ? { tmpDir: opts.tmp } : {}),
  });
  const run = (args: string, cwd = worktree, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync('/bin/sh', ['-c', `ares1-run ${args}`], {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
  return { docker, worktree, script, env, run };
};

describe('ares1-run', () => {
  it('writes the script and its env-file apart from the worktree, for the user alone, names and never values', () => {
    const { worktree, script, docker } = setup();
    expect(script.binDir).toBe(join(script.dir, 'bin'));
    expect(script.path).toBe(join(script.binDir, 'ares1-run'));
    expect(script.envFile).toBe(join(script.dir, 'env'));
    // The directory put in PATH holds the script alone.
    expect(readdirSync(script.binDir)).toEqual(['ares1-run']);
    expect(statSync(script.dir).mode & 0o777).toBe(0o700);
    expect(statSync(script.binDir).mode & 0o777).toBe(0o700);
    expect(statSync(script.path).mode & 0o777).toBe(0o700);
    expect(statSync(script.envFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(worktree)).toEqual(['sub']);
    expect(readFileSync(script.envFile, 'utf8')).toBe(`TOKEN\n${CONSTANTS}`);
    const text = readFileSync(script.path, 'utf8');
    expect(text).not.toContain(SECRET);
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    // docker by its absolute path, the image and the env-file.
    expect(text).toContain(`exec ${docker.bin} run --rm --init --name "$name"`);
    expect(text).toContain(`--env-file ${script.envFile} ${IMAGE} "$@"`);
    expect(script.bin).toBe(docker.bin);
    expect(script.prefix).toBe('ares1-run-1-');
    // No credential: nothing of the code hosts at all.
    for (const word of ['GH_TOKEN', 'GITHUB', 'GITLAB', 'GH_CONFIG_DIR']) {
      expect(text).not.toContain(word);
    }
  });

  it('runs a command line through docker run in the image, in the worktree, the values from its environment', () => {
    const { docker, worktree, script, run } = setup();
    const ran = run(`'printf %s "$TOKEN|$HOME|$CI" > seen.txt; echo out; echo err >&2; exit 3'`);
    expect(ran.status).toBe(3);
    expect(ran.stdout).toBe('out\n');
    expect(ran.stderr).toBe('err\n');
    expect(readFileSync(join(worktree, 'seen.txt'), 'utf8')).toBe(`${SECRET}|/tmp|1`);
    const [call] = docker.runs();
    expect(docker.runs()).toHaveLength(1);
    const args = call?.args ?? [];
    expect(call?.image).toBe(IMAGE);
    expect(call?.script).toBe(
      'printf %s "$TOKEN|$HOME|$CI" > seen.txt; echo out; echo err >&2; exit 3',
    );
    expect(call?.name).toMatch(/^ares1-run-1-\d+-\d+$/);
    expect(args.slice(0, 3)).toEqual(['run', '--rm', '--init']);
    expect(args[args.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(args[args.indexOf('-v') + 1]).toBe(`${worktree}:${worktree}`);
    expect(args[args.indexOf('-w') + 1]).toBe(worktree);
    expect(args[args.indexOf('--env-file') + 1]).toBe(script.envFile);
    expect(JSON.stringify(args)).not.toContain(SECRET);
    expect(call?.byName).toEqual({ TOKEN: SECRET });
  });

  it('runs in the subdirectory of the worktree it is called from, else in the worktree', () => {
    const { docker, worktree, run } = setup();
    expect(run('pwd', join(worktree, 'sub')).status).toBe(0);
    expect(run('pwd', tmpdir()).status).toBe(0);
    const workdirs = docker.runs().map((r) => r.args[r.args.indexOf('-w') + 1]);
    expect(workdirs).toEqual([join(worktree, 'sub'), worktree]);
    // Always the worktree that is mounted.
    for (const r of docker.runs())
      expect(r.args[r.args.indexOf('-v') + 1]).toBe(`${worktree}:${worktree}`);
  });

  it('runs several arguments as a program and its arguments', () => {
    const { docker, run } = setup();
    const ran = run(`printf '%s|' 'a  b' '$TOKEN' c`);
    expect(ran.stdout).toBe('a  b|$TOKEN|c|');
    const args = docker.runs()[0]?.args ?? [];
    expect(args.slice(args.indexOf(IMAGE) + 1)).toEqual([
      '/bin/sh',
      '-c',
      'exec "$@"',
      'ares1-run',
      'printf',
      '%s|',
      'a  b',
      '$TOKEN',
      'c',
    ]);
  });

  it('says how to use it when given nothing, without running docker', () => {
    const { docker, script, run } = setup();
    const ran = run('');
    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain("usage: ares1-run '<command line>'");
    expect(docker.calls()).toEqual([]);
    expect(existsSync(script.marker)).toBe(false);
  });

  it("leaves its mark in the Run's directory before it starts a container", () => {
    const { docker, script, run } = setup();
    expect(script.marker).toBe(join(script.dir, 'used'));
    expect(existsSync(script.marker)).toBe(false);
    expect(runScriptUsed(script.dir)).toBe(false);
    // Whether the command passes or not: the container was started.
    expect(run(`'exit 3'`).status).toBe(3);
    expect(docker.runs()).toHaveLength(1);
    expect(existsSync(script.marker)).toBe(true);
    expect(runScriptUsed(script.dir)).toBe(true);
    // Beside the script, not in the directory put in PATH, nor in the worktree.
    expect(readdirSync(script.binDir)).toEqual(['ares1-run']);
  });

  it('starts no container when it cannot leave its mark, and says why', () => {
    const { docker, script, run } = setup();
    // A directory in its place: not even root can write it as a file.
    mkdirSync(script.marker);
    const ran = run(`'echo never'`);
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toContain(
      `ares1-run: could not write ${script.marker}, which Ares.1 looks for to remove this Run's containers once the agent ends; no container was started`,
    );
    expect(docker.calls()).toEqual([]);
  });

  it("keeps the repo's variables for docker itself from docker and the container, not the Master's", () => {
    const { docker, script, run } = setup({
      vars: { TOKEN: SECRET, DOCKER_HOST: 'tcp://repo-docker.invalid:2375' },
      // The Master's own DOCKER_ variables: only DOCKER_CONTEXT, whatever this machine has.
      base: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('DOCKER_')),
        ),
        DOCKER_CONTEXT: 'master-context',
      },
    });
    expect(readFileSync(script.envFile, 'utf8')).toBe(`TOKEN\n${CONSTANTS}`);
    expect(readFileSync(script.path, 'utf8')).toContain('\nunset DOCKER_HOST\n');
    expect(run(`'test -z "$DOCKER_HOST"'`).status).toBe(0);
    const [call] = docker.runs();
    expect(call?.cliDocker).toEqual({ DOCKER_CONTEXT: 'master-context' });
    expect(call?.byName).toEqual({ TOKEN: SECRET });
  });

  it("passes a service's address on by name", () => {
    const { docker, script, run } = setup({ service: true });
    expect(readFileSync(script.envFile, 'utf8')).toBe(
      `TOKEN\nPORT\nARES1_SERVICE_URL\n${CONSTANTS}`,
    );
    const url = 'http://127.0.0.1:5123';
    expect(run('true', undefined, { PORT: '5123', ARES1_SERVICE_URL: url }).status).toBe(0);
    expect(docker.runs()[0]?.byName).toEqual({
      TOKEN: SECRET,
      PORT: '5123',
      ARES1_SERVICE_URL: url,
    });
  });

  it("joins the network of the service's container when given one, publishing no port", () => {
    const name = 'ares1-serve-run-1-sr-1';
    const { docker, script, run } = setup({ service: true, network: name });
    expect(readFileSync(script.path, 'utf8')).toContain(` --network container:${name} `);
    // No such container (the service ended, taking its container with it): docker cannot join
    // its network, and exits 125.
    const gone = run('true');
    expect(gone.status).toBe(125);
    expect(gone.stderr).toContain(`No such container: ${name}.`);
    docker.addContainer(name);
    expect(run('true').status).toBe(0);
    for (const call of docker.runs()) {
      expect(call.network).toBe(`container:${name}`);
      expect(call.publish).toBeNull();
    }
  });

  it("mounts the Run's temporary directory at its own path as the container's TMPDIR when given one", () => {
    /** What a `docker run` mounted (`-v`). */
    const mounts = (args: string[]) =>
      args.flatMap((arg, i) => (args[i - 1] === '-v' ? [arg] : []));
    const tmp = tmpDir('ares1-run-tmp-');
    const { docker, worktree, script, run } = setup({ tmp });
    // The Master's path, written with its value as HOME is: no secret.
    expect(readFileSync(script.envFile, 'utf8')).toBe(`TOKEN\n${CONSTANTS}TMPDIR=${tmp}\n`);
    expect(readFileSync(script.path, 'utf8')).toContain(
      ` -v ${worktree}:${worktree} -v ${tmp}:${tmp} -w "$workdir" `,
    );
    // The agent's own TMPDIR is the same directory; the container gets it from the env-file.
    expect(run(`'printf %s "$TMPDIR" > tmpdir.txt; touch "$TMPDIR/left"'`).status).toBe(0);
    expect(readFileSync(join(worktree, 'tmpdir.txt'), 'utf8')).toBe(tmp);
    expect(existsSync(join(tmp, 'left'))).toBe(true);
    const [call] = docker.runs();
    expect(mounts(call?.args ?? [])).toEqual([`${worktree}:${worktree}`, `${tmp}:${tmp}`]);
    expect(call?.byName).toEqual({ TOKEN: SECRET });

    // Without it, the worktree alone and no TMPDIR: the image's own, whatever the agent's is.
    const alone = setup({ base: { ...process.env, TMPDIR: tmp } });
    expect(readFileSync(alone.script.envFile, 'utf8')).toBe(`TOKEN\n${CONSTANTS}`);
    expect(readFileSync(alone.script.path, 'utf8')).not.toContain(tmp);
    expect(alone.run(`'printf %s "$TMPDIR" > tmpdir.txt'`).status).toBe(0);
    expect(readFileSync(join(alone.worktree, 'tmpdir.txt'), 'utf8')).toBe('');
    expect(mounts(alone.docker.runs()[0]?.args ?? [])).toEqual([
      `${alone.worktree}:${alone.worktree}`,
    ]);

    // A path no line of the env-file can hold is left out, mount and all.
    const broken = setup({ tmp: `${tmp}/a\nb` });
    expect(readFileSync(broken.script.envFile, 'utf8')).toBe(`TOKEN\n${CONSTANTS}`);
    expect(readFileSync(broken.script.path, 'utf8')).not.toContain(tmp);
  });

  it("runs on docker's own network without a service's container", () => {
    for (const service of [false, true]) {
      const { docker, script, run } = setup({ service });
      expect(readFileSync(script.path, 'utf8')).not.toContain('--network');
      expect(run('true').status).toBe(0);
      expect(docker.runs()[0]?.network).toBeNull();
    }
  });

  it('copes with a worktree path a shell would split, quote or expand', () => {
    const { docker, worktree, run } = setup({ worktreeName: `run 'it' $HOME *` });
    expect(run(`'echo ok > ok.txt'`, join(worktree, 'sub')).status).toBe(0);
    expect(readFileSync(join(worktree, 'sub', 'ok.txt'), 'utf8')).toBe('ok\n');
    const args = docker.runs()[0]?.args ?? [];
    expect(args[args.indexOf('-v') + 1]).toBe(`${worktree}:${worktree}`);
    expect(args[args.indexOf('-w') + 1]).toBe(join(worktree, 'sub'));
  });

  it('writes a docker given by name as the path PATH finds, else as the name', () => {
    const docker = fakeDocker();
    const write = (env: NodeJS.ProcessEnv) =>
      writeRunScript({
        dir: join(tmpDir('ares1-data-'), 'run-1'),
        runId: 'run-1',
        workdir: tmpDir('ares1-wt-'),
        image: IMAGE,
        bin: 'docker',
        names: [],
        service: false,
        env,
      });
    expect(write({ PATH: docker.dir }).bin).toBe(docker.bin);
    const missing = write({ PATH: tmpDir('ares1-empty-path-') });
    expect(missing.bin).toBe('docker');
    expect(readFileSync(missing.path, 'utf8')).toContain('exec docker run ');
  });

  it('writes it anew each time, and removes it', () => {
    const { script, run } = setup({ vars: { OLD: 'x' } });
    expect(run('true').status).toBe(0);
    expect(runScriptUsed(script.dir)).toBe(true);
    writeFile(join(script.dir, 'stray'), 'x');
    const again = writeRunScript({
      dir: script.dir,
      runId: 'run-1',
      workdir: tmpDir('ares1-wt-'),
      image: IMAGE,
      bin: script.bin,
      names: ['NEW'],
      service: false,
      env: process.env,
    });
    // The last agent's mark gone with the rest: the new one has not run it yet.
    expect(readdirSync(again.dir).sort()).toEqual(['bin', 'env']);
    expect(runScriptUsed(again.dir)).toBe(false);
    expect(readFileSync(again.envFile, 'utf8')).toBe(`NEW\n${CONSTANTS}`);
    removeRunScript(again.dir);
    expect(existsSync(again.dir)).toBe(false);
    // Nothing there to remove is no error.
    removeRunScript(again.dir);
  });

  it('lists only the names a container can take: no reserved one, no docker one, sorted once each', () => {
    expect(
      runEnvFileText(
        ['ZED', 'API_KEY', 'ZED', 'PATH', 'ARES1_X', 'DOCKER_CONFIG', '1BAD', 'a-b'],
        false,
      ),
    ).toBe(`API_KEY\nZED\n${CONSTANTS}`);
    // Gitea's token variables, and the one config.yaml names, as the agent's environment has none.
    expect(
      runEnvFileText(['API_KEY', 'GITEA_TOKEN', 'FORGEJO_TOKEN', 'MY_PAT'], false, undefined, [
        'MY_PAT',
      ]),
    ).toBe(`API_KEY\n${CONSTANTS}`);
    expect(isDockerCliVar('DOCKER_HOST')).toBe(true);
    expect(isDockerCliVar('MY_DOCKER_HOST')).toBe(false);
    expect(runContainerPrefix('run-ab12')).toBe('ares1-run-ab12-');
    expect(runContainerPrefix('run/x y')).toBe('ares1-run-x-y-');
  });

  it('lists the Runs whose ares1-run left its mark, none when there is no directory', () => {
    const root = join(tmpDir('ares1-data-'), 'agent-run');
    expect(usedRunScripts(root)).toEqual([]);
    for (const runId of ['run-b', 'run-a', 'run-c']) {
      mkdirSync(join(runScriptDir(root, runId), 'bin'), { recursive: true });
    }
    writeFile(join(runScriptDir(root, 'run-b'), 'used'), '');
    writeFile(join(runScriptDir(root, 'run-a'), 'used'), '');
    // A stray file beside the Runs' directories is no Run.
    writeFile(join(root, 'stray'), '');
    expect(usedRunScripts(root)).toEqual(['run-a', 'run-b']);
  });
});

describe('removeContainersNamed', () => {
  /** A docker that records its calls and lists `ids` for `ps`, with a warning on stderr. */
  const listingDocker = (ids: string[]) => {
    const dir = tmpDir('ares1-docker-');
    const bin = join(dir, 'docker');
    const log = join(dir, 'calls.txt');
    writeFile(
      bin,
      `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = ps ]; then printf '${ids.map((id) => `${id}\\n`).join('')}'; echo 'WARNING: deprecated' >&2; fi\n`,
    );
    chmodSync(bin, 0o755);
    return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
  };

  it('removes every container named with the part, running or not', async () => {
    const docker = listingDocker(['0123456789ab', 'fedcba987654']);
    await removeContainersNamed(docker.bin, 'ares1-run-1-', process.env);
    expect(docker.calls()).toBe(
      'ps -aq --filter name=ares1-run-1-\nrm -f 0123456789ab fedcba987654\n',
    );
  });

  it('removes nothing when there is none, or docker is not there', async () => {
    const docker = listingDocker([]);
    await removeContainersNamed(docker.bin, 'ares1-run-1-', process.env);
    expect(docker.calls()).toBe('ps -aq --filter name=ares1-run-1-\n');
    await expect(
      removeContainersNamed(join(tmpDir('ares1-no-docker-'), 'docker'), 'x', process.env),
    ).resolves.toBeUndefined();
  });
});
