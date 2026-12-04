// Whether the CLIs the adapters start are on this machine: where their executable is, and which
// version it says it is. A human sees at once which CLIs can be used, before a Run fails for the
// lack of one. Never calls an agent's API: it looks at files and runs `<bin> --version`, nothing
// else, through no shell.

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, resolve } from 'node:path';
import type { CliInfo, CliProblem } from '../api/types.js';
import { CLI_VERSION_TIMEOUT_MS } from '../config/flow.js';
import { redactForGitHub } from '../github/redact.js';
import type { AgentAdapter } from './types.js';

/** The longest version kept, in characters; a longer first line is cut. */
export const CLI_VERSION_MAX = 120;

/** The most of each output of `--version` kept; only its first line is used. */
const OUTPUT_MAX = 16 * 1024;

/** What one check found of a CLI's executable (`detectCli`). */
export interface CliDetection {
  cli: string;
  /** The executable the adapter starts, as config.yaml's `bins` gives it or the default. */
  bin: string;
  /**
   * The file found, the user's home directory as `~`: the one that is used, or with
   * `not_executable` the first one that cannot be executed.
   */
  path?: string;
  /** Whether the executable is there and can be executed; its version may still have failed. */
  found: boolean;
  /** The first line `--version` printed, the home directory as `~`. */
  version?: string;
  problem?: CliProblem;
}

/** How `<file> --version` went (`VersionRunner`). */
export interface VersionOutcome {
  /** It exited with 0 in time. */
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Runs `<file> --version` for at most `timeoutMs`, or until `signal` aborts; never rejects. */
export type VersionRunner = (
  file: string,
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<VersionOutcome>;

export interface DetectOptions {
  /** The directories a `bin` that is not an absolute path is looked for in; default `env.PATH`. */
  pathEnv?: string;
  /** Environment of `--version`; default the Master's. */
  env?: NodeJS.ProcessEnv;
  /** How long `--version` may take, past which its process group is killed; default 10 s. */
  timeoutMs?: number;
  /** The home directory paths and versions show as `~`; default the user's. */
  home?: string;
  /** Runs `--version` (tests replace it); default `runVersion`. */
  runVersion?: VersionRunner;
  /** Aborted: a `--version` still running is killed, and counts as failed. */
  signal?: AbortSignal;
}

/**
 * Finds the executable `bin` and reads its version. An absolute path is looked at as it is; any
 * other `bin` is looked for in each directory of PATH in turn, as the adapters' spawn does: the
 * first file there that can be executed is the one used. Never rejects.
 */
export async function detectCli(
  cli: string,
  bin: string,
  opts: DetectOptions = {},
): Promise<CliDetection> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const located = isAbsolute(bin)
    ? await atAbsolutePath(bin)
    : await searchPath(bin, opts.pathEnv ?? env.PATH ?? '');
  const path = located.file === undefined ? {} : { path: redactForGitHub(located.file, home) };
  if (located.problem !== undefined || located.file === undefined) {
    return { cli, bin, ...path, found: false, problem: located.problem ?? 'not_found' };
  }
  const run = opts.runVersion ?? runVersion;
  const outcome = await run(located.file, {
    env,
    timeoutMs: opts.timeoutMs ?? CLI_VERSION_TIMEOUT_MS,
    signal: opts.signal,
  }).catch((): VersionOutcome => ({ ok: false, stdout: '', stderr: '' }));
  if (!outcome.ok) return { cli, bin, ...path, found: true, problem: 'version_failed' };
  const version = versionLine(outcome.stdout, outcome.stderr, home);
  return { cli, bin, ...path, found: true, ...(version === null ? {} : { version }) };
}

interface Located {
  file?: string;
  problem?: 'not_found' | 'not_executable';
}

/** What is at `file`: an executable file, a file or directory that cannot be executed, nothing. */
async function fileState(file: string): Promise<'executable' | 'file' | 'directory' | 'missing'> {
  let isFile: boolean;
  try {
    // Follows a symlink, as exec does; a dangling one is missing.
    isFile = (await stat(file)).isFile();
  } catch {
    return 'missing';
  }
  if (!isFile) return 'directory';
  try {
    await access(file, constants.X_OK);
    return 'executable';
  } catch {
    return 'file';
  }
}

async function atAbsolutePath(bin: string): Promise<Located> {
  const state = await fileState(bin);
  if (state === 'executable') return { file: bin };
  if (state === 'missing') return { problem: 'not_found' };
  return { file: bin, problem: 'not_executable' };
}

/**
 * The first file named `bin` in the directories of `pathEnv` that can be executed. A directory of
 * that name is passed over, as exec does with it. Empty entries, which a shell takes for the
 * current directory, are passed over too: the adapters start their CLI in a worktree, not here.
 */
async function searchPath(bin: string, pathEnv: string): Promise<Located> {
  let unusable: string | undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === '') continue;
    const file = resolve(dir, bin);
    const state = await fileState(file);
    if (state === 'executable') return { file };
    if (state === 'file') unusable ??= file;
  }
  return unusable === undefined
    ? { problem: 'not_found' }
    : { file: unusable, problem: 'not_executable' };
}

/** Escape sequences (colors and the like) a CLI may print even to a pipe. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
const CONTROLS = /[\u0000-\u001f\u007f]/g;

/**
 * The version a CLI printed: the first line of `stdout` that is not blank, else of `stderr`
 * (some print it there), without escape sequences and control characters, the home directory as
 * `~`, cut at CLI_VERSION_MAX characters. null when both are blank.
 */
export function versionLine(
  stdout: string,
  stderr: string,
  home: string = homedir(),
): string | null {
  const first = (text: string) =>
    text
      .replace(ESCAPES, '')
      .split(/\r?\n|\r/)
      .map((line) => line.replace(CONTROLS, ' ').trim())
      .find((line) => line !== '');
  const line = first(stdout) ?? first(stderr);
  if (line === undefined) return null;
  const text = redactForGitHub(line, home);
  return text.length > CLI_VERSION_MAX ? `${text.slice(0, CLI_VERSION_MAX - 1)}…` : text;
}

/**
 * Runs `<file> --version` with no shell and no stdin, in its own process group, which is killed
 * when it takes longer than `timeoutMs` or `signal` aborts: whatever it started goes too, and the
 * answer comes then, even if something it started holds the output open.
 */
export const runVersion: VersionRunner = (file, { env, timeoutMs, signal }) =>
  new Promise((resolveOutcome) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(file, ['--version'], {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // the group is gone already
      }
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stopped);
      resolveOutcome({ ok, stdout, stderr });
    };
    const stopped = () => {
      kill();
      finish(false);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      if (stdout.length < OUTPUT_MAX) stdout += text;
    });
    child.stderr.on('data', (text: string) => {
      if (stderr.length < OUTPUT_MAX) stderr += text;
    });
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    if (signal?.aborted) {
      stopped();
      return;
    }
    signal?.addEventListener('abort', stopped, { once: true });
    timer = setTimeout(stopped, timeoutMs);
  });

export interface CliChecksOptions extends Omit<DetectOptions, 'signal'> {
  /** The clock, in epoch milliseconds, for when each check ended. */
  now?: () => number;
}

/**
 * What the checks found of the adapters' CLIs (`detectCli`), kept from one to the next. Only one
 * check runs at a time: asking for one while one goes on joins it. An adapter that starts no
 * executable (`AgentAdapter.bin`, tests') is never checked.
 */
export class CliChecks {
  private readonly last = new Map<string, CliDetection & { checkedAt: string }>();
  private current: Promise<void> | undefined;
  private readonly controller = new AbortController();

  constructor(
    private readonly adapters: readonly AgentAdapter[],
    private readonly opts: CliChecksOptions = {},
  ) {}

  /** Checks every adapter's executable at once; joins the check going on. Never rejects. */
  refresh(): Promise<void> {
    if (this.controller.signal.aborted) return Promise.resolve();
    this.current ??= this.checkAll().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }

  private async checkAll(): Promise<void> {
    const signal = this.controller.signal;
    await Promise.all(
      this.adapters.map(async (adapter) => {
        if (adapter.bin === undefined) return;
        const found = await detectCli(adapter.cli, adapter.bin, { ...this.opts, signal });
        // A check cut short by `stop` found nothing worth keeping.
        if (signal.aborted) return;
        const checkedAt = new Date((this.opts.now ?? Date.now)()).toISOString();
        this.last.set(adapter.cli, { ...found, checkedAt });
      }),
    );
  }

  /** Whether a check is going on. */
  get checking(): boolean {
    return this.current !== undefined;
  }

  /** Every adapter's CLI, in the adapters' order, with what the last check found of it. */
  list(): CliInfo[] {
    const checking = this.checking;
    return this.adapters.map((adapter) => {
      const found = this.last.get(adapter.cli);
      return {
        cli: adapter.cli,
        readOnly: adapter.supportsReadOnly === true,
        bin: adapter.bin ?? null,
        found: found?.found ?? null,
        path: found?.path ?? null,
        version: found?.version ?? null,
        problem: found?.problem ?? null,
        checkedAt: found?.checkedAt ?? null,
        checking: adapter.bin !== undefined && checking,
      };
    });
  }

  /** Kills the `--version`s still running and waits for the check to end; never rejects. */
  async stop(): Promise<void> {
    this.controller.abort();
    await this.current;
  }
}
