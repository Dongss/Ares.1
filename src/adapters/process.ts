import { execFile, spawn } from 'node:child_process';
import { createWriteStream, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  ASKPASS_VARS,
  GITEA_TOKEN_VARS,
  GITHUB_TOKEN_VARS,
  GITLAB_TOKEN_VARS,
  isReservedEnvName,
} from '../config/flow.js';
import { secretMasker, secretStream, withJsonEscaped } from '../github/redact.js';

/**
 * The GitHub token agents and their commands get: invalid on purpose. gh takes GH_TOKEN before
 * any login it keeps elsewhere (its config, the macOS keychain), so it fails instead of falling
 * back to one of those.
 */
export const AGENT_GH_TOKEN = 'ares1-agent-no-github-access';

/**
 * The GitLab token agents and their commands get: invalid on purpose. glab takes GITLAB_TOKEN
 * before the token it keeps in its own config (`~/.config/glab-cli`), so it fails instead of
 * falling back to that one.
 */
export const AGENT_GITLAB_TOKEN = 'ares1-agent-no-gitlab-access';

/**
 * The environment of agent CLIs and of the commands run on their work (setup and verify
 * commands, which execute code the agents wrote): the Master's own with the repo's variables
 * (`repoEnv`), without access to the code hosts (GitHub, GitLab, Gitea). The Master reads issues
 * and pushes by itself, so agents need no such credentials; with them they could read what
 * people the Master does not trust wrote, and act as every account logged in on this machine.
 * - the repo's variables go over the Master's own, except reserved ones (`isReservedEnvName`,
 *   with `opts.dropEnv`), which are skipped even if one got past validation; the isolation below
 *   comes after them, so no repo variable can undo it;
 * - GitHub tokens are dropped and GH_TOKEN is an invalid one;
 * - gh's config directory is `ghConfigDir`, meant to be an empty directory: gh has no login;
 * - GitLab tokens are dropped and GITLAB_TOKEN is an invalid one, which glab takes over its
 *   stored login;
 * - Gitea tokens (`GITEA_TOKEN_VARS`) and the variables of `opts.dropEnv` (the one config.yaml's
 *   `gitea.token_env` names: `hostTokenEnvNames`) are dropped, nothing in their place: no CLI on
 *   this machine would read them, so there is no stored login to keep it from;
 * - git has no credential helper (keychain, gh) or askpass program and never prompts;
 * - `opts.binDir`, when given, comes first in PATH: the Run's directory holding `ares1-run`
 *   (`src/verify/run-script.ts`), for the agents of a repo that registered an image;
 * - `opts.tmpDir`, when given, is TMPDIR: the Run's temporary directory (`runTmpDir`), which goes
 *   with the Run, so that what its commands and agents leave there does not pile up in the
 *   system's. TMPDIR is reserved, so no repo variable sets it either way.
 * Everything else stays as it is, PATH, HOME, TMPDIR without `opts.tmpDir` and the agent CLIs'
 * own logins included.
 */
export function agentEnv(
  base: NodeJS.ProcessEnv,
  ghConfigDir: string,
  repoEnv: Readonly<Record<string, string>> = {},
  opts: AgentEnvOptions = {},
): NodeJS.ProcessEnv {
  const { binDir, tmpDir, dropEnv = [] } = opts;
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of Object.entries(repoEnv)) {
    if (isReservedEnvName(name, dropEnv)) continue;
    // Defined, not assigned: assigning __proto__ (refused by validation, but say one got past
    // it) would set the object's prototype and drop the variable.
    Object.defineProperty(env, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  for (const name of [
    ...GITHUB_TOKEN_VARS,
    ...GITLAB_TOKEN_VARS,
    ...GITEA_TOKEN_VARS,
    ...ASKPASS_VARS,
    ...dropEnv,
  ]) {
    delete env[name];
  }
  env.GH_TOKEN = AGENT_GH_TOKEN;
  env.GH_CONFIG_DIR = ghConfigDir;
  env.GITLAB_TOKEN = AGENT_GITLAB_TOKEN;
  env.GIT_TERMINAL_PROMPT = '0';
  // git reads config from the environment after every config file, and an empty helper empties
  // the list of helpers set before it, URL-specific ones included. Added after any such config
  // the Master's environment already has (the repo's variables never set any).
  const count = Number(base.GIT_CONFIG_COUNT ?? 0);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  env[`GIT_CONFIG_KEY_${n}`] = 'credential.helper';
  env[`GIT_CONFIG_VALUE_${n}`] = '';
  env.GIT_CONFIG_COUNT = String(n + 1);
  // PATH is reserved, so no repo variable set it; an empty one would end in an empty entry,
  // which shells take for the current directory.
  if (binDir !== undefined) env.PATH = env.PATH ? `${binDir}${delimiter}${env.PATH}` : binDir;
  if (tmpDir !== undefined) env.TMPDIR = tmpDir;
  return env;
}

/** What `agentEnv` sets for a Run's commands and agents, besides the isolation. */
export interface AgentEnvOptions {
  /** First in PATH: the directory holding the agent's `ares1-run`. */
  binDir?: string;
  /** TMPDIR: the Run's temporary directory (`runTmpDir`), or a trial's, which the caller makes. */
  tmpDir?: string;
  /**
   * Variables dropped from the environment, which no repo variable sets either: the token
   * variables config.yaml names (`hostTokenEnvNames`), besides the fixed lists `agentEnv` drops.
   */
  dropEnv?: readonly string[];
}

/**
 * `agentEnv` of the Master's environment and the repo's variables (`repoEnv`, none by default),
 * with `ghConfigDir` emptied first: whatever an earlier agent wrote there (a gh login, say) does
 * not reach the next one. `opts.binDir` first in PATH, `opts.tmpDir` as TMPDIR and
 * `opts.dropEnv` dropped when given (`agentEnv`): callers pass the token variables of the config
 * they have now (`hostTokenEnvNames`).
 */
export function prepareAgentEnv(
  ghConfigDir: string,
  repoEnv: Readonly<Record<string, string>> = {},
  opts: AgentEnvOptions = {},
): NodeJS.ProcessEnv {
  emptyDir(ghConfigDir);
  return agentEnv(process.env, ghConfigDir, repoEnv, opts);
}

/** Makes `dir` an empty directory. A symlink put in its place is removed, never followed. */
export function emptyDir(dir: string): void {
  let isDir = false;
  try {
    isDir = lstatSync(dir).isDirectory();
  } catch {
    // missing
  }
  if (!isDir) {
    rmSync(dir, { force: true });
    mkdirSync(dir, { recursive: true });
    return;
  }
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

export interface ProcessOptions {
  bin: string;
  args: string[];
  cwd: string;
  /** Written to stdin, then stdin is closed. */
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Raw stdout is appended here; stderr goes to `<logPath>.stderr`. */
  logPath: string;
  /**
   * Values masked in both logs (`maskSecrets`): in each stdout line, also as written inside a
   * JSON string (`withJsonEscaped`), since the CLIs print JSON lines; in stderr, a value cut
   * between two pieces too (`secretStream`). `onStdoutLine`, `onStderr` and `stderrTail` get the
   * output as it is.
   */
  secrets?: readonly string[];
  onStdoutLine?: (line: string) => void;
  onStderr?: (text: string) => void;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

export interface ProcessOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Why it ended early, if it did. */
  ended: 'exit' | 'stopped' | 'timeout' | 'spawn_error';
  stderrTail: string;
  spawnError?: string;
  /**
   * With `spawn_error`: the error's code (`err.code`), e.g. ENOENT when there is no such
   * executable, EACCES when it cannot be executed.
   */
  spawnErrorCode?: string;
}

export interface RunningProcess {
  pid?: number;
  command: string;
  done: Promise<ProcessOutcome>;
  stop(): Promise<void>;
}

const STDERR_TAIL = 8000;

/**
 * Spawn a CLI in its own process group so that stopping it also stops everything it started.
 */
export function runProcess(opts: ProcessOptions): RunningProcess {
  mkdirSync(dirname(opts.logPath), { recursive: true });
  const stdoutLog = createWriteStream(opts.logPath, { flags: 'a' });
  const stderrLog = createWriteStream(`${opts.logPath}.stderr`, { flags: 'a' });
  const maskLine = secretMasker(withJsonEscaped(opts.secrets ?? []));
  const stderrMask = secretStream(opts.secrets ?? []);
  const command = [opts.bin, ...opts.args].map(shellQuote).join(' ');

  const child = spawn(opts.bin, opts.args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stopReason: 'stopped' | 'timeout' | null = null;
  let stderrTail = '';
  let exited = false;

  // Signals the whole group even after the leader has exited: other members may still be there.
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // the group is empty
    }
  };

  const done = new Promise<ProcessOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: ProcessOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdoutLog.end();
      stderrLog.end(stderrMask.flush());
      resolve(outcome);
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      exited = true;
      finish({
        exitCode: null,
        signal: null,
        ended: 'spawn_error',
        stderrTail,
        spawnError: err.message,
        ...(typeof err.code === 'string' ? { spawnErrorCode: err.code } : {}),
      });
    });

    // Wait for stdout to be fully consumed before resolving, so no line is lost.
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      stdoutLog.write(`${maskLine(line)}\n`);
      opts.onStdoutLine?.(line);
    });
    const stdoutClosed = new Promise<void>((r) => rl.on('close', () => r()));

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const masked = stderrMask.write(text);
      if (masked) stderrLog.write(masked);
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL);
      opts.onStderr?.(text);
    });

    child.on('close', (code, signal) => {
      exited = true;
      void stdoutClosed.then(() =>
        finish({ exitCode: code, signal, ended: stopReason ?? 'exit', stderrTail }),
      );
    });
  });

  const stop = async (reason: 'stopped' | 'timeout') => {
    // Once the leader has ended on its own there is nothing to stop.
    if (exited) return;
    stopReason ??= reason;
    killGroup('SIGTERM');
    // The leader may exit on SIGTERM while members that ignore it live on, so the SIGKILL is
    // not tied to `done`: it goes to whatever is left of the group when the grace period ends.
    // Unref'd so that it never holds the Master's exit.
    setTimeout(() => {
      if (child.pid !== undefined && groupAlive(child.pid)) killGroup('SIGKILL');
    }, opts.killGraceMs ?? 5000).unref();
    await done;
  };

  const timer = setTimeout(() => void stop('timeout'), opts.timeoutMs);

  child.stdin.on('error', () => {
    // The CLI may exit before reading stdin; ignore EPIPE.
  });
  child.stdin.end(opts.stdin ?? '');

  return { pid: child.pid, command, done, stop: () => stop('stopped') };
}

/** `arg` as one word for sh: as it is when nothing in it is special, else single-quoted. */
export function shellQuote(arg: string): string {
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Whether a process is still alive and its command line contains `expect`. */
export async function isOurProcess(pid: number, expect: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'command=', '-p', String(pid)], (err, stdout) => {
      if (err) return resolve(false);
      resolve(stdout.includes(expect));
    });
  });
}

/**
 * Whether any process is left in the group `pgid`, the leader or any other member. A group id is
 * not reused while the group has members, so signalling a group that is still there is safe.
 */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM and the like mean the group exists even if we may not signal it.
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Polls the group `pgid` every `pollMs` until no process is left in it (`groupAlive`) or
 * `timeoutMs` has passed; whether it is gone.
 */
export async function waitGroupGone(
  pgid: number,
  timeoutMs = Number.POSITIVE_INFINITY,
  pollMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (!groupAlive(pgid)) return true;
  }
  return !groupAlive(pgid);
}

/**
 * SIGTERM a process group, then SIGKILL whatever is left of it after the grace period. The
 * whole group is watched, not just the leader: members that ignore SIGTERM outlive it.
 */
export async function killProcessGroup(pid: number, graceMs = 5000): Promise<void> {
  const send = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!send('SIGTERM')) return;
  if (await waitGroupGone(pid, graceMs)) return;
  send('SIGKILL');
}

/**
 * `killProcessGroup`, and then waits until no process is left in the group, however long the
 * SIGKILL takes: once it resolves, nothing of the group runs or holds a port any more.
 */
export async function stopProcessGroup(pid: number, graceMs = 5000): Promise<void> {
  await killProcessGroup(pid, graceMs);
  await waitGroupGone(pid, Number.POSITIVE_INFINITY, 20);
}
