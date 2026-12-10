import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { killProcessGroup } from '../adapters/process.js';
import { gitRemoteNameProblem, repoFilePathProblem } from '../config/flow.js';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

/** Run git and return trimmed stdout; throws GitError on a non-zero exit. */
export async function git(cwd: string, args: string[]): Promise<string> {
  return (await gitRaw(cwd, args)).trimEnd();
}

/** Run git and return its stdout as is, e.g. a file's content; throws GitError like `git`. */
function gitRaw(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof err.code === 'number' ? err.code : null;
        reject(
          new GitError(
            t({
              zh: `git ${args.join(' ')} 失败：${stderr.trim() || err.message}`,
              en: `git ${args.join(' ')} failed: ${stderr.trim() || err.message}`,
            }),
            stderr,
            code,
          ),
        );
        return;
      }
      resolve(stdout);
    });
  });
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** Run git and return its stdout whatever the exit code (for commands that report by exiting 1). */
function gitOutput(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (_err, stdout) => {
      resolve(stdout ?? '');
    });
  });
}

/** The repo's identity when configured, otherwise an ares1 one (commits and merges need one). */
async function identityArgs(cwd: string): Promise<string[]> {
  return (await gitOk(cwd, ['config', 'user.email']))
    ? []
    : ['-c', 'user.name=ares1', '-c', 'user.email=ares1@localhost'];
}

export async function isGitRepo(path: string): Promise<boolean> {
  return gitOk(path, ['rev-parse', '--git-dir']);
}

/**
 * Whether the Master clones from `url`: https://, ssh://, scp-like user@host:path, or an absolute
 * path on this machine. Everything else is refused: remote helpers (`ext::<command>` runs a
 * command), file://, git:// and http:// (no transport security), relative paths, anything that
 * starts with `-` or has control characters, and a user, password, host or port starting with
 * `-`, which ssh could read as an option.
 */
export function cloneUrlAllowed(url: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
  if (url === '' || url.startsWith('-') || /[\u0000-\u001f\u007f]/.test(url)) return false;
  const remote = /^(?:https|ssh):\/\/([^/\s]+)(?:\/\S*)?$/i.exec(url);
  if (remote) {
    const authority = remote[1] as string;
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    return host !== '' && !authority.split(/[@:]/).some((part) => part.startsWith('-'));
  }
  // git reads "<user>@<host>:<path>" as ssh when no slash comes before the colon.
  const scp = /^([^\s/:@]+)@([^\s/:@]+):(.+)$/.exec(url);
  if (scp) return !scp[1]?.startsWith('-') && !scp[2]?.startsWith('-');
  return url.startsWith('/');
}

/**
 * `text` without the user, password or token of the URLs in it ("https://me:token@host/x" →
 * "https://host/x"), e.g. git's output before the dashboard shows it.
 */
export function withoutUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1');
}

/** The last lines of a program's output, enough to tell why it failed. */
function outputTail(output: string, lines = 5, chars = 2000): string {
  const tail = output.trim().split('\n').slice(-lines).join('\n');
  return tail.length > chars ? `…${tail.slice(-chars)}` : tail;
}

/**
 * Whether `name` may name a new branch: git accepts `refs/heads/<name>` and it does not start
 * with `-`, which `git init -b` or `git clone --branch` could take for an option.
 */
export function validBranchName(name: string): Promise<boolean> {
  if (name.startsWith('-')) return Promise.resolve(false);
  return gitOk(tmpdir(), ['check-ref-format', `refs/heads/${name}`]);
}

/** How much of the end of its stderr git run by `gitInGroup` keeps. */
const GIT_OUTPUT_KEEP = 64 * 1024;

/** How git run by `gitInGroup` ended, and what it wrote. */
interface GroupedGit {
  outcome: CloneOutcome;
  /** Why it was stopped, whatever it did then; null when it ended by itself. */
  stoppedBy: CloneStop | null;
  stdout: string;
  /** The end of its stderr (`GIT_OUTPUT_KEEP`). */
  stderr: string;
}

/**
 * Run git in a process group of its own, with the programs it starts (ssh, git-remote-https,
 * the local upload-pack), apart from the Master's: a Master that ends without stopping it leaves
 * it running to its end. After `timeoutMs`, or once `signal` aborts, the whole group is stopped,
 * SIGTERM and then SIGKILL for what is left after `graceMs` (`killProcessGroup`), and the promise
 * settles only once none of it is left. On Windows, which has no process groups, only git itself
 * is stopped. Never rejects: how git ended is in what it resolves to. Its stdout is kept whole,
 * for commands that write little there.
 */
function gitInGroup(
  cwd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number; graceMs?: number; signal?: AbortSignal },
): Promise<GroupedGit> {
  const { signal } = opts;
  const group = process.platform !== 'win32';
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: opts.env,
      detached: group,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    // Only the end is shown, so the output is never too much to keep, however long it gets.
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-GIT_OUTPUT_KEEP);
    });
    let stoppedBy: CloneStop | null = null;
    let stopped: Promise<void> = Promise.resolve();
    const stop = (by: CloneStop) => {
      if (stoppedBy !== null) return;
      stoppedBy = by;
      if (group && child.pid !== undefined) {
        stopped = killProcessGroup(child.pid, opts.graceMs);
      } else {
        child.kill('SIGTERM');
      }
    };
    const timer = setTimeout(() => stop('timeout'), opts.timeoutMs);
    const onAbort = () => stop('abort');
    signal?.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const settle = async (outcome: CloneOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await stopped;
      resolve({ outcome, stoppedBy, stdout, stderr });
    };
    child.on('error', (err) => void settle({ kind: 'error', message: err.message }));
    // 'close', not 'exit': the programs git started keep its output open until they end.
    child.on('close', (code, signal) => void settle({ kind: 'exited', code, signal }));
  });
}

/** git run by `gitInGroup` ended by itself with exit code 0. */
function groupedGitOk(run: GroupedGit): boolean {
  return run.stoppedBy === null && run.outcome.kind === 'exited' && run.outcome.code === 0;
}

/** Why git ended the way it did, when its output does not say: its exit code or signal. */
function outcomeReason(outcome: CloneOutcome): string {
  if (outcome.kind === 'error') return outcome.message;
  if (outcome.signal !== null) {
    return t({ zh: `git 被信号 ${outcome.signal} 结束`, en: `git was ended by ${outcome.signal}` });
  }
  return t({ zh: `git 退出码 ${outcome.code}`, en: `git exit code ${outcome.code}` });
}

/**
 * Clone `url` (see `cloneUrlAllowed`) into `path`, missing or an empty directory, with `branch`
 * checked out (else the remote's default branch). It is the Master's own git: it uses the
 * credentials of the machine's user, never an agent's environment. Remote helpers stay off even
 * if a URL got past the check (`protocol.ext.allow=never`), `--` keeps the URL from being read as
 * an option, and git never waits for a password at a prompt.
 *
 * git runs in a process group of its own (`gitInGroup`). After `timeoutMs`, or once `signal`
 * aborts (the Master stopping), the whole group is stopped, SIGTERM and then SIGKILL for what is
 * left after `graceMs`, and the promise settles only once none of it is left: nothing writes into
 * `path` any more when the caller removes it.
 *
 * Throws GitError, whose message ends with the last lines of git's output with no credentials in
 * them and says whether the clone failed, ran out of time or was stopped; what was cloned so far
 * is left for the caller to remove.
 */
export function cloneRepo(
  url: string,
  path: string,
  opts: { branch?: string; timeoutMs: number; graceMs?: number; signal?: AbortSignal },
): Promise<void> {
  const shown = withoutUrlCredentials(url);
  if (!cloneUrlAllowed(url)) {
    return Promise.reject(
      new GitError(
        t({ zh: `不支持的仓库地址：${shown}`, en: `Unsupported repository address: ${shown}` }),
        '',
        null,
      ),
    );
  }
  const { signal } = opts;
  if (signal?.aborted) {
    return Promise.reject(
      new GitError(
        t({
          zh: `Master 正在停止，没有克隆 ${shown}`,
          en: `The Master is stopping; ${shown} was not cloned`,
        }),
        '',
        null,
      ),
    );
  }
  const args = ['-c', 'protocol.ext.allow=never', 'clone', '-q'];
  if (opts.branch !== undefined) args.push('--branch', opts.branch);
  args.push('--', url, path);
  return gitInGroup(tmpdir(), args, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: opts.timeoutMs,
    graceMs: opts.graceMs,
    signal,
  }).then((run) => {
    if (groupedGitOk(run)) return;
    const output = withoutUrlCredentials(run.stderr);
    throw cloneError(shown, output, run.outcome, run.stoppedBy, opts.timeoutMs);
  });
}

/** How the git of a clone ended: it exited (or was killed), or it could not be started. */
export type CloneOutcome =
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'error'; message: string };

/** Why a clone was stopped: it ran out of time, or the Master is stopping. */
export type CloneStop = 'timeout' | 'abort';

/**
 * The error of a clone of `shown` that did not succeed: stopped (`stoppedBy`) after `timeoutMs`
 * or because the Master is stopping, whatever git did then; otherwise a failure, with git's exit
 * code (null when it was not started or a signal from elsewhere ended it). `output` is git's
 * stderr, without credentials; its last lines end the message (else the reason it could not
 * start, or the signal).
 */
export function cloneError(
  shown: string,
  output: string,
  outcome: CloneOutcome,
  stoppedBy: CloneStop | null,
  timeoutMs: number,
): GitError {
  const tail = outputTail(output || withoutUrlCredentials(outcomeReason(outcome)));
  const minutes = Math.round((timeoutMs / 60_000) * 10) / 10;
  const message =
    stoppedBy === 'timeout'
      ? t({
          zh: `克隆 ${shown} 超过 ${minutes} 分钟，已停止：\n${tail}`,
          en: `Cloning ${shown} took over ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} and was stopped:\n${tail}`,
        })
      : stoppedBy === 'abort'
        ? t({
            zh: `Master 正在停止，没有克隆完 ${shown}：\n${tail}`,
            en: `The Master is stopping; cloning ${shown} was not finished:\n${tail}`,
          })
        : t({ zh: `克隆 ${shown} 失败：\n${tail}`, en: `Cloning ${shown} failed:\n${tail}` });
  const code = stoppedBy === null && outcome.kind === 'exited' ? outcome.code : null;
  return new GitError(message.trimEnd(), output, code);
}

/** Message of the commit `initEmptyRepo` makes: in both languages, whichever the Master uses. */
export const INITIAL_COMMIT_MESSAGE = '初始提交\nInitial commit';

/**
 * Make `path` (an existing directory) a new repo with `branch` and an empty first commit on it,
 * so that the branch exists. Commits as the repo's identity when git has one, else as ares1.
 */
export async function initEmptyRepo(path: string, branch: string): Promise<void> {
  await git(path, ['init', '-q', '-b', branch]);
  const identity = await identityArgs(path);
  await git(path, [
    ...identity,
    'commit',
    '--allow-empty',
    '--no-verify',
    '-q',
    '-m',
    INITIAL_COMMIT_MESSAGE,
  ]);
}

export function revParse(cwd: string, ref: string): Promise<string> {
  return git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

/**
 * When `ref`'s commit was committed (the committer date, which a rebase or cherry-pick updates,
 * unlike the author date), in ms since the epoch; git keeps whole seconds.
 */
export async function commitTime(cwd: string, ref: string): Promise<number> {
  const out = await git(cwd, ['show', '-s', '--format=%ct', `${ref}^{commit}`]);
  const seconds = Number(out);
  if (!out || !Number.isFinite(seconds)) {
    throw new GitError(
      t({
        zh: `读不出 ${ref} 的提交时间：${out}`,
        en: `Could not read the commit time of ${ref}: ${out}`,
      }),
      '',
      null,
    );
  }
  return seconds * 1000;
}

export function branchExists(repo: string, branch: string): Promise<boolean> {
  return gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
}

/**
 * Names of the repo's local branches, with one git call (instead of `branchExists` per branch).
 * Like `branchExists`, a repo git cannot read has none.
 */
export async function listBranches(repo: string): Promise<Set<string>> {
  let out: string;
  try {
    out = await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/']);
  } catch {
    return new Set();
  }
  const names = out
    .split('\n')
    .filter((line) => line.startsWith('refs/heads/'))
    .map((line) => line.slice('refs/heads/'.length));
  return new Set(names);
}

/** Names of the repo's git remotes, as `git remote` lists them; throws GitError when git fails. */
export async function remoteNames(repo: string): Promise<string[]> {
  const out = await git(repo, ['remote']);
  return out.split('\n').filter((name) => name !== '');
}

/** A git remote of a repo: its name, and the URL it fetches from as shown (`remoteUrlShown`). */
export interface GitRemote {
  name: string;
  /** Empty when the remote has no URL. */
  url: string;
}

/**
 * The repo's git remotes in `git remote`'s order, each with the URL it fetches from as
 * `git remote -v` lists it, without the user, password or token in it (`remoteUrlShown`); throws
 * GitError when git fails.
 */
export async function listRemotes(repo: string): Promise<GitRemote[]> {
  const names = await remoteNames(repo);
  const urls = new Map<string, string>();
  // "<name>\t<url> (fetch)" and "<name>\t<url> (push)"; a path may have spaces.
  for (const line of (await git(repo, ['remote', '-v'])).split('\n')) {
    const tab = line.indexOf('\t');
    const fetched = /^(.*) \(fetch\)$/.exec(line.slice(tab + 1));
    const name = line.slice(0, tab);
    if (tab > 0 && fetched && !urls.has(name)) urls.set(name, fetched[1] as string);
  }
  return names.map((name) => ({ name, url: remoteUrlShown(urls.get(name) ?? '') }));
}

/**
 * A remote's URL as the dashboard shows it, without the user name, password or token in it: of
 * a URL ("https://me:token@host/x" → "https://host/x") or of the scp-like form
 * ("me@host:x" → "host:x"). Paths are left as they are.
 */
export function remoteUrlShown(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return withoutUrlCredentials(url);
  // git reads "<user>@<host>:<path>" as ssh when no slash comes before the colon.
  return url.replace(/^[^\s/@]+@(?=[^\s/:@]+:)/, '');
}

/** How long git may take to fetch from or push to a remote before it is stopped. */
export const REMOTE_GIT_TIMEOUT_MS = 120_000;

/**
 * How long git talking to a remote may take (default `REMOTE_GIT_TIMEOUT_MS`), and how long what
 * is left of it gets after SIGTERM before SIGKILL (`killProcessGroup`'s default).
 */
export interface RemoteGitOptions {
  timeoutMs?: number;
  graceMs?: number;
}

/**
 * The environment of the Master's own git talking to a remote of the repo at `cwd`: this
 * machine's, with its SSH keys and agent and git's credential helpers (never an agent's
 * environment), and nothing that waits for a person: no prompt on the terminal for a user name
 * or password (GIT_TERMINAL_PROMPT=0), none from Git Credential Manager (GCM_INTERACTIVE=never),
 * and ssh in batch mode, which fails rather than asks for a password or a key's passphrase. The
 * ssh command git would use anyway (GIT_SSH_COMMAND, else the repo's core.sshCommand, else ssh)
 * keeps its own options; batch mode comes after them. A GIT_SSH program, which git uses when
 * neither command is set, is left as it is, without batch mode: it may be no OpenSSH (plink, a
 * wrapper script) and fail on ssh's `-o`; whoever needs batch mode with it sets GIT_SSH_COMMAND.
 */
async function remoteGitEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
  const configured = (await gitOutput(cwd, ['config', '--get', 'core.sshCommand'])).trim();
  const command = process.env.GIT_SSH_COMMAND?.trim() || configured;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };
  if (command) env.GIT_SSH_COMMAND = `${command} -o BatchMode=yes`;
  // A blank GIT_SSH_COMMAND would still win over GIT_SSH in git.
  else if (env.GIT_SSH) delete env.GIT_SSH_COMMAND;
  else env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}

/**
 * Run git talking to a remote for the repo at `cwd` (`remoteGitEnv`) in a process group of its
 * own, stopped with everything it started once it runs out of time (`gitInGroup`); returns its
 * stdout, trimmed. Throws GitError with the message `failed` makes of why: what git wrote, with
 * no credentials in it, else how it ended, or that it ran out of time. Its exit code is null
 * when git did not exit by itself (it ran out of time, was ended by a signal or did not start).
 */
async function remoteGit(
  cwd: string,
  args: string[],
  opts: RemoteGitOptions,
  failed: (detail: string) => string,
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? REMOTE_GIT_TIMEOUT_MS;
  const env = await remoteGitEnv(cwd);
  const run = await gitInGroup(cwd, args, { env, timeoutMs, graceMs: opts.graceMs });
  if (groupedGitOk(run)) return run.stdout.trim();
  const output = withoutUrlCredentials(run.stderr);
  const tail = outputTail(output, 20);
  let detail = tail || withoutUrlCredentials(outcomeReason(run.outcome));
  if (run.stoppedBy !== null) {
    const seconds = Math.round(timeoutMs / 100) / 10;
    const timedOut = t({
      zh: `超时（${seconds} 秒）`,
      en: `timed out after ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
    });
    detail = tail ? `${timedOut}\n${tail}` : timedOut;
  }
  const code = run.stoppedBy === null && run.outcome.kind === 'exited' ? run.outcome.code : null;
  throw new GitError(failed(detail), output, code);
}

/**
 * Throws GitError with the message `failed` makes when `remote` is not a valid remote name
 * (`gitRemoteNameProblem`) or names no remote of the repo at `path`: git would take such a name
 * for a path or a URL.
 */
async function requireRemote(
  path: string,
  remote: string,
  failed: (detail: string) => string,
): Promise<void> {
  const problem = gitRemoteNameProblem(remote);
  if (problem !== null) throw new GitError(failed(problem), '', null);
  let names: string[];
  try {
    names = await remoteNames(path);
  } catch (err) {
    throw new GitError(failed(errorMessage(err)), '', null);
  }
  if (!names.includes(remote)) {
    throw new GitError(
      failed(
        t({ zh: `仓库没有名为 ${remote} 的远端`, en: `the repo has no remote named ${remote}` }),
      ),
      '',
      null,
    );
  }
}

/**
 * Fetch `branch` of the remote named `remote` into the clone at `path` and return the commit it
 * points at; null when the remote has no such branch (yet). Into FETCH_HEAD only (`--refmap=`
 * keeps git from moving the remote-tracking branch too): no ref of the clone moves, the commit's
 * objects are in it. The Master's own git with this machine's credentials (`remoteGitEnv`),
 * stopped after `opts.timeoutMs`. Throws GitError when the fetch fails.
 */
export async function fetchRemoteBranch(
  path: string,
  remote: string,
  branch: string,
  opts: RemoteGitOptions = {},
): Promise<string | null> {
  const failed = (detail: string) =>
    t({
      zh: `从远端 ${remote} 拉取 ${branch} 失败：${detail}`,
      en: `Fetching ${branch} from the remote ${remote} failed: ${detail}`,
    });
  await requireRemote(path, remote, failed);
  const ref = `refs/heads/${branch}`;
  try {
    await remoteGit(path, ['fetch', '-q', '--no-tags', '--refmap=', remote, ref], opts, failed);
  } catch (err) {
    // Whether the remote lacks the branch is asked of ls-remote rather than read from fetch's
    // message, which git may write in the system's language; only after git said no, so a round
    // still costs one request, and not after it ran out of time, which ls-remote would only do
    // again.
    if (!(err instanceof GitError) || err.exitCode === null) throw err;
    let heads: string;
    try {
      heads = await remoteGit(path, ['ls-remote', '--heads', remote, ref], opts, failed);
    } catch {
      throw err;
    }
    // ls-remote matches the end of a ref's name: only the branch itself counts.
    if (!heads.split('\n').some((line) => line.split('\t')[1] === ref)) return null;
    throw err;
  }
  return git(path, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
}

/**
 * Push `branch` of the clone at `path` to the same branch of the remote named `remote`, creating
 * it there when it has none; never forced, so a remote that moved on refuses it. The Master's own
 * git with this machine's credentials (`remoteGitEnv`), stopped after `opts.timeoutMs`. Throws
 * GitError when the push fails.
 */
export async function pushRemoteBranch(
  path: string,
  remote: string,
  branch: string,
  opts: RemoteGitOptions = {},
): Promise<void> {
  const failed = (detail: string) =>
    t({
      zh: `推送 ${branch} 到远端 ${remote} 失败：${detail}`,
      en: `Pushing ${branch} to the remote ${remote} failed: ${detail}`,
    });
  await requireRemote(path, remote, failed);
  const ref = `refs/heads/${branch}`;
  await remoteGit(path, ['push', '-q', remote, `${ref}:${ref}`], opts, failed);
}

/**
 * Set the clone's remote-tracking branch of `branch` on `remote` to `head`, a commit the remote
 * has, so that `git status` there stays honest. Throws GitError when git fails.
 */
export async function setRemoteTracking(
  path: string,
  remote: string,
  branch: string,
  head: string,
): Promise<void> {
  const problem = gitRemoteNameProblem(remote);
  if (problem !== null) throw new GitError(problem, '', null);
  await git(path, ['update-ref', `refs/remotes/${remote}/${branch}`, head]);
}

/** The branch currently checked out in the repo's main worktree. */
export function currentBranch(repo: string): Promise<string> {
  return git(repo, ['symbolic-ref', '--short', 'HEAD']);
}

export async function addWorktree(repo: string, path: string, branch: string, startPoint: string) {
  await git(repo, ['worktree', 'add', '-b', branch, path, startPoint]);
}

/** Check out an existing branch in a new worktree (e.g. after the old one was deleted). */
export async function addExistingWorktree(repo: string, path: string, branch: string) {
  await gitOk(repo, ['worktree', 'prune']);
  await git(repo, ['worktree', 'add', path, branch]);
}

/**
 * A worktree of commit `ref` with a detached HEAD: no branch is created, and no branch has to be
 * free to check out.
 */
export async function addDetachedWorktree(repo: string, path: string, ref: string): Promise<void> {
  await pruneWorktrees(repo);
  await git(repo, ['worktree', 'add', '--detach', '-q', path, ref]);
}

/**
 * Remove a worktree and its directory, leaving every branch alone (unlike `removeWorktree`).
 * Missing pieces are ignored; the directory goes even when git no longer knows it as a worktree.
 */
export async function dropWorktree(repo: string, path: string): Promise<void> {
  await gitOk(repo, ['worktree', 'remove', '--force', path]);
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Left for the next start's cleanup.
  }
  await pruneWorktrees(repo);
}

/** Forget worktrees whose directory is gone. Never fails. */
export async function pruneWorktrees(repo: string): Promise<void> {
  await gitOk(repo, ['worktree', 'prune']);
}

/** Remove a Run's worktree and branch. Missing pieces are ignored. */
export async function removeWorktree(repo: string, path: string, branch: string): Promise<void> {
  await gitOk(repo, ['worktree', 'remove', '--force', path]);
  await gitOk(repo, ['worktree', 'prune']);
  await gitOk(repo, ['branch', '-D', branch]);
}

/**
 * A path the Master keeps out of commits (a repo's secret file, relative to the root) as a
 * pathspec: read as is, whatever characters it has, from the root, and in any case, since
 * macOS's file systems take `.ENV` for `.env`. It also covers what is under it, were it a
 * directory.
 */
function keptOutPathspec(path: string, exclude = false): string {
  return `:(top,${exclude ? 'exclude,' : ''}literal,icase)${path}`;
}

/**
 * Whether git takes the worktree's file system to tell no case apart (`core.ignorecase`, which
 * git sets when it makes the repo by trying the file system: on macOS and Windows, as a rule).
 */
async function ignoresCase(cwd: string): Promise<boolean> {
  return (await gitOutput(cwd, ['config', '--bool', '--get', 'core.ignorecase'])).trim() === 'true';
}

/**
 * The committed files that the paths a repo keeps out of commits (`keptOutPathspec`, in any case)
 * would wrongly take in where git tells case apart: those whose names, or the names of their
 * directories, differ from one of `paths` only in case, such as a tracked `.ENV` beside a secret
 * file `.env`. There they are other files, the repo's own, which change and are committed like
 * any other. None where git tells no case apart (`ignoresCase`): there such a file is the secret
 * file itself, as far as the file system goes, and is kept out to be safe. Committed at HEAD or,
 * during a merge, at the commit being merged; a file only staged (an agent's `git add .ENV`) is
 * kept out.
 */
async function committedCaseVariants(cwd: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0 || (await ignoresCase(cwd))) return [];
  const commits = (await isMerging(cwd)) ? ['HEAD', 'MERGE_HEAD'] : ['HEAD'];
  const variants = new Set<string>();
  for (const commit of commits) {
    // ls-tree takes no icase pathspec. ls-files does, and with --with-tree it lists the files of
    // the commit too, those removed from the index included; none without a HEAD yet.
    const listed = await gitRaw(cwd, [
      'ls-files',
      '-z',
      '--full-name',
      `--with-tree=${commit}`,
      '--',
      ...paths.map((path) => keptOutPathspec(path)),
    ]).catch(() => '');
    const others = listed
      .split('\0')
      .filter((e) => e !== '' && !paths.some((path) => e === path || e.startsWith(`${path}/`)));
    if (others.length === 0) continue;
    // Of those, the ones the commit has: the others are the index's only.
    const committed = await gitRaw(cwd, [
      'ls-tree',
      '-z',
      '--name-only',
      '--full-tree',
      commit,
      '--',
      ...[...new Set(others)].map((e) => `:(literal)${e}`),
    ]).catch(() => '');
    for (const e of committed.split('\0')) if (e !== '') variants.add(e);
  }
  return [...variants];
}

/**
 * Whether the worktree has uncommitted changes, staged, unstaged or untracked, leaving out the
 * paths of `exclude` (a repo's secret files, which the Master writes there and never commits),
 * in any case, but for the committed files that are other files than theirs
 * (`committedCaseVariants`).
 */
export async function hasChanges(cwd: string, exclude: readonly string[] = []): Promise<boolean> {
  // Older git wants something to exclude from: `:/`, the whole worktree.
  const pathspec =
    exclude.length > 0 ? ['--', ':/', ...exclude.map((path) => keptOutPathspec(path, true))] : [];
  if ((await git(cwd, ['status', '--porcelain', ...pathspec])).length > 0) return true;
  // An exclude pathspec cannot take some of what another excludes back in: asked on their own.
  const variants = await committedCaseVariants(cwd, exclude);
  if (variants.length === 0) return false;
  const own = variants.map((e) => `:(top,literal)${e}`);
  return (await git(cwd, ['status', '--porcelain', '--', ...own])).length > 0;
}

/**
 * Take the paths of a repo's secret files out of the index, in any case, staged by anyone (an
 * agent's own `git add`), leaving the files in the worktree: back to what HEAD has, which is
 * nothing for a path it lacks (and with no HEAD yet). A merge would refuse to start with them
 * staged. The committed files that are other files than theirs (`committedCaseVariants`) stay
 * as they are staged.
 */
export async function unstageRepoFiles(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const variants = await committedCaseVariants(cwd, paths);
  // A pathspec that matches nothing is no error for reset.
  await git(cwd, [
    'reset',
    '-q',
    '--',
    ...paths.map((path) => keptOutPathspec(path)),
    ...variants.map((e) => `:(top,exclude,literal)${e}`),
  ]);
}

/**
 * Commit everything in the worktree but the paths of `exclude` (a repo's secret files): they are
 * taken out of the index after `git add -A`, staged by it or by anyone before (an agent's own
 * `git add`), so that no commit the Master makes has them. Uses the repo's identity when
 * configured, otherwise falls back to an ares1 identity. Returns null when there is nothing to
 * commit. During a merge (`startMerge`) it always commits, the merge commit, even when the result
 * is the same as HEAD (every conflict resolved our way): without it the other branch would not
 * count as merged and the next merge would conflict again.
 */
export async function commitAll(
  cwd: string,
  message: string,
  exclude: readonly string[] = [],
): Promise<string | null> {
  await git(cwd, ['add', '-A']);
  await unstageRepoFiles(cwd, exclude);
  if (!(await isMerging(cwd)) && (await gitOk(cwd, ['diff', '--cached', '--quiet']))) return null;
  const identity = await identityArgs(cwd);
  await git(cwd, [...identity, 'commit', '--no-verify', '-q', '-m', message]);
  return revParse(cwd, 'HEAD');
}

/** Drop every uncommitted change and move HEAD to `ref` (ignored files such as node_modules stay). */
export async function resetHard(cwd: string, ref: string): Promise<void> {
  await gitOk(cwd, ['merge', '--abort']);
  await git(cwd, ['reset', '-q', '--hard', ref]);
  await git(cwd, ['clean', '-fdq']);
}

/**
 * Put a worktree back on `branch` at `commit`, whatever was done there meanwhile: when another
 * branch or a detached HEAD (a rebase, say, which is given up) is checked out, `branch` is checked
 * out again, recreated if it was deleted; then `resetHard`, which also drops the commits the
 * branch got past `commit`.
 */
export async function restoreTo(cwd: string, branch: string, commit: string): Promise<void> {
  if ((await currentBranch(cwd).catch(() => null)) !== branch) {
    await gitOk(cwd, ['rebase', '--quit']);
    await git(cwd, ['checkout', '-f', '-q', '-B', branch, commit]);
  }
  await resetHard(cwd, commit);
}

/** How a path is already taken at a commit (`committedPathConflict`). */
export type CommittedPathConflict =
  /** The path is committed as a file (a symlink or a submodule too). */
  | { kind: 'file' }
  /** The path is a directory there. */
  | { kind: 'directory' }
  /** `parent`, a directory the path would be in, is committed as a file (or symlink, submodule). */
  | { kind: 'parent'; parent: string };

/**
 * How the commit `ref` already has `path` (relative to the repo's root, `/` between its parts):
 * a file there, a directory there, or a file where one of its parent directories would be; null
 * when the path is free, its file is no commit's to overwrite. Read from the commit only. Exact
 * names, as git compares them. Throws when `ref` is unknown.
 */
export async function committedPathConflict(
  repo: string,
  ref: string,
  path: string,
): Promise<CommittedPathConflict | null> {
  const commit = await revParse(repo, ref);
  const parts = path.split('/');
  const chain = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  // ls-tree takes paths as they are (no wildcards) and shows the entry of each it finds, going
  // down the directories on the way: a parent that is a file shows up as itself, the path as a
  // file or a directory. Parents that are directories show their own entries too.
  const out = await gitRaw(repo, [
    'ls-tree',
    '-z',
    '--full-tree',
    commit,
    '--',
    ...chain.map((p) => `:(literal)${p}`),
  ]);
  const types = new Map<string, string>();
  for (const record of out.split('\0')) {
    // "<mode> <type> <object>\t<path>"
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const type = record.slice(0, tab).split(' ')[1];
    if (type !== undefined) types.set(record.slice(tab + 1), type);
  }
  for (const parent of chain.slice(0, -1)) {
    const type = types.get(parent);
    if (type !== undefined && type !== 'tree') return { kind: 'parent', parent };
  }
  const type = types.get(path);
  if (type === undefined) return null;
  return type === 'tree' ? { kind: 'directory' } : { kind: 'file' };
}

/** Index entries that are `paths` or under them, in any case (macOS's file systems tell none). */
async function trackedInAnyCase(cwd: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const out = await gitRaw(cwd, [
    'ls-files',
    '-z',
    '--full-name',
    '--',
    ...paths.map((path) => keptOutPathspec(path)),
  ]);
  return out.split('\0').filter(Boolean);
}

/** `a` and `b` name the same file on a file system that tells no case apart. */
function sameIgnoringCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Where in `workdir` a repo's secret file at `path` goes, its parent directories made, or why it
 * cannot go there: its path is not valid, or something on the way is a symlink, a file or
 * outside the worktree. Nothing is followed out of the worktree.
 */
function secretFileTarget(
  workdir: string,
  path: string,
  makeParents: boolean,
): { target: string } | { problem: string } | { missing: true } {
  const pathProblem = repoFilePathProblem(path);
  if (pathProblem) return { problem: pathProblem };
  const parts = path.split('/');
  let dir = workdir;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = join(dir, parts[i] as string);
    const parent = parts.slice(0, i + 1).join('/');
    const stat = lstatOrNull(dir);
    if (stat === null) {
      if (!makeParents) return { missing: true };
      mkdirSync(dir);
      continue;
    }
    if (stat.isSymbolicLink()) {
      return {
        problem: t({
          zh: `${path} 的上级目录 ${parent} 是符号链接，不顺着它写`,
          en: `${parent}, a parent directory of ${path}, is a symlink, which is not followed`,
        }),
      };
    }
    if (!stat.isDirectory()) {
      return {
        problem: t({
          zh: `${path} 的上级 ${parent} 是一个文件`,
          en: `${parent}, which ${path} would be in, is a file`,
        }),
      };
    }
  }
  // No symlink on the way, but the worktree's own path may have some: compare resolved paths.
  const root = realpathSync(workdir);
  const parent = realpathSync(dir);
  if (parent !== root && !parent.startsWith(root + sep)) {
    return {
      problem: t({
        zh: `${path} 会落在工作目录之外`,
        en: `${path} would be outside the worktree`,
      }),
    };
  }
  return { target: join(parent, parts[parts.length - 1] as string) };
}

/**
 * Write a repo's secret files (path relative to the root → content) into a worktree, the one
 * place that does: parent directories are made, each file is written over whatever it had, with
 * mode 0600. A file goes nowhere when that could overwrite what the repo has or leave the
 * worktree, which is warned about, with its path only: its path is committed at HEAD (as a file,
 * a directory, or with a file for a parent), the index has it (a merge in progress brought it in),
 * or in another case (the same file on macOS), a symlink or file is in the way of its
 * directories, a directory is where it goes, or its path is not valid. A symlink where the file
 * goes is removed, not followed. A file that cannot be written is warned about too; the others
 * are written all the same. Returns the paths written.
 */
export async function writeRepoFiles(
  workdir: string,
  files: Readonly<Record<string, string>>,
  warn: (message: string) => void,
): Promise<string[]> {
  const skip = (path: string, why: string) =>
    warn(
      t({
        zh: `[仓库私密文件] 没有把 ${path} 写进工作目录 ${workdir}：${why}`,
        en: `[repo files] ${path} was not written into the worktree ${workdir}: ${why}`,
      }),
    );
  const valid: [string, string][] = [];
  for (const [path, content] of Object.entries(files)) {
    // Before any git call: git refuses a path out of the worktree for them all.
    const problem = repoFilePathProblem(path);
    if (problem) skip(path, problem);
    else valid.push([path, content]);
  }
  if (valid.length === 0) return [];
  let tracked: string[];
  try {
    tracked = await trackedInAnyCase(
      workdir,
      valid.map(([path]) => path),
    );
  } catch (err) {
    for (const [path] of valid) skip(path, errorMessage(err));
    return [];
  }
  const written: string[] = [];
  for (const [path, content] of valid) {
    try {
      const conflict = await committedPathConflict(workdir, 'HEAD', path);
      if (conflict) {
        skip(path, committedConflictText(path, conflict));
        continue;
      }
      // Not committed, but in the index: a merge in progress brought it in, whose file it is
      // then, or somebody staged it. Left to git either way.
      if (tracked.includes(path)) {
        skip(
          path,
          t({
            zh: `git 的暂存区里有 ${path}（比如进行中的合并带来了它）`,
            en: `git's index has ${path} (a merge in progress brought it in, say)`,
          }),
        );
        continue;
      }
      const place = secretFileTarget(workdir, path, true);
      if ('problem' in place) {
        skip(path, place.problem);
        continue;
      }
      if ('missing' in place) continue;
      const { target } = place;
      const stat = lstatOrNull(target);
      if (stat?.isDirectory()) {
        skip(path, t({ zh: '那里是一个目录', en: 'a directory is there' }));
        continue;
      }
      // What is there may be a tracked file by another name, which a file system that ignores
      // case takes for this one.
      if (stat && tracked.some((e) => e !== path && sameIgnoringCase(e, path))) {
        skip(
          path,
          t({
            zh: '仓库跟踪着一个只有大小写不同的文件，在不分大小写的文件系统上就是它',
            en: 'the repo tracks a file whose name differs only in case, the same file on a file system that ignores case',
          }),
        );
        continue;
      }
      if (stat?.isSymbolicLink()) unlinkSync(target);
      // O_NOFOLLOW: a symlink put there meanwhile is not followed either.
      const fd = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        // The mode of open only applies to a new file.
        fchmodSync(fd, 0o600);
        writeFileSync(fd, content);
      } finally {
        closeSync(fd);
      }
      written.push(path);
    } catch (err) {
      skip(path, errorMessage(err));
    }
  }
  return written;
}

/** Why a secret file at `path` would overwrite what a commit has (`committedPathConflict`). */
export function committedConflictText(path: string, conflict: CommittedPathConflict): string {
  switch (conflict.kind) {
    case 'file':
      return t({ zh: `${path} 是已经提交的文件`, en: `${path} is a committed file` });
    case 'directory':
      return t({ zh: `${path} 是已经提交的目录`, en: `${path} is a committed directory` });
    case 'parent':
      return t({
        zh: `${path} 的上级 ${conflict.parent} 是已经提交的文件`,
        en: `${conflict.parent}, which ${path} would be in, is a committed file`,
      });
  }
}

/**
 * Remove from a worktree the files at `paths` (a repo's secret files) that git does not track,
 * e.g. before merging a branch that may have committed a file there, which git would refuse to
 * overwrite. A path the index has, in any case, stays; directories stay, and nothing is removed
 * through a symlink on the way. Returns the paths removed.
 */
export async function removeUntrackedRepoFiles(
  workdir: string,
  paths: readonly string[],
): Promise<string[]> {
  const valid = paths.filter((path) => repoFilePathProblem(path) === null);
  if (valid.length === 0) return [];
  const tracked = await trackedInAnyCase(workdir, valid);
  const removed: string[] = [];
  for (const path of valid) {
    if (tracked.some((e) => sameIgnoringCase(e, path))) continue;
    const place = secretFileTarget(workdir, path, false);
    if (!('target' in place)) continue;
    const stat = lstatOrNull(place.target);
    if (!stat || stat.isDirectory()) continue;
    // A symlink is removed itself, never what it points to.
    unlinkSync(place.target);
    removed.push(path);
  }
  return removed;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Commits reachable from `to` but not from `from` (`git rev-list from..to`), newest first. */
export async function commitsBetween(cwd: string, from: string, to: string): Promise<string[]> {
  const out = await git(cwd, ['rev-list', `${from}..${to}`]);
  return out.split('\n').filter(Boolean);
}

export function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  return gitOk(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

export function diffStat(cwd: string, base: string): Promise<string> {
  return git(cwd, ['diff', '--stat', `${base}...HEAD`]);
}

export function mergeBase(repo: string, a: string, b: string): Promise<string> {
  return git(repo, ['merge-base', a, b]);
}

/** Patch and stat between two commits, for the dashboard. */
export async function diffRange(
  repo: string,
  base: string,
  head: string,
): Promise<{ stat: string; patch: string }> {
  const [stat, patch] = await Promise.all([
    git(repo, ['diff', '--stat', base, head]),
    git(repo, ['diff', '--no-color', '--no-ext-diff', base, head]),
  ]);
  return { stat, patch };
}

/** A file as committed: its name and its content. */
export interface CommittedFile {
  /** The file name, without the directory. */
  file: string;
  source: string;
}

/**
 * The YAML files (*.yaml, *.yml) right inside `dir` (relative to the repo's root, e.g.
 * ".ares1/workflows") as committed at `ref`, sorted by file name. Read from the commit only:
 * uncommitted changes and untracked files of any worktree play no part. Subdirectories and
 * symlinks are skipped; a `dir` the commit lacks has no files. Throws when `ref` is unknown.
 */
export async function committedYamlFiles(
  repo: string,
  ref: string,
  dir: string,
): Promise<CommittedFile[]> {
  const commit = await revParse(repo, ref);
  // --full-tree: `dir` is from the root wherever `repo` is; the trailing slash lists its content.
  const out = await gitRaw(repo, ['ls-tree', '-z', '--full-tree', commit, '--', `${dir}/`]);
  const blobs: { file: string; object: string }[] = [];
  for (const record of out.split('\0')) {
    // "<mode> <type> <object>\t<path>"
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, object] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    const file = path.slice(path.lastIndexOf('/') + 1);
    if (type !== 'blob' || mode === '120000' || !object) continue;
    if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
    blobs.push({ file, object });
  }
  // Names in one directory are unique.
  blobs.sort((a, b) => (a.file < b.file ? -1 : 1));
  const files: CommittedFile[] = [];
  for (const { file, object } of blobs) {
    files.push({ file, source: await gitRaw(repo, ['cat-file', 'blob', object]) });
  }
  return files;
}

/** The files at a commit's root: the commit, every file's name, the content of some. */
export interface CommittedRoot {
  commit: string;
  /** Names of the files right at the root, sorted; directories and submodules left out. */
  files: string[];
  /** Content of the files of `read` that the root has as regular files, by name. */
  contents: Record<string, string>;
}

/**
 * The files right at the repo's root as committed at `ref`, reading the content of those named in
 * `read`. Read from the commit only: uncommitted changes and untracked files of any worktree play
 * no part. A symlink is listed but not read. Throws when `ref` is unknown.
 */
export async function committedRootFiles(
  repo: string,
  ref: string,
  read: readonly string[],
): Promise<CommittedRoot> {
  const commit = await revParse(repo, ref);
  const out = await gitRaw(repo, ['ls-tree', '-z', '--full-tree', commit]);
  const files: string[] = [];
  const blobs = new Map<string, string>();
  for (const record of out.split('\0')) {
    // "<mode> <type> <object>\t<name>"
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, object] = record.slice(0, tab).split(' ');
    const name = record.slice(tab + 1);
    if (type !== 'blob' || !object) continue;
    files.push(name);
    if (mode !== '120000' && read.includes(name)) blobs.set(name, object);
  }
  files.sort();
  const contents: Record<string, string> = {};
  for (const [name, object] of blobs) {
    contents[name] = await gitRaw(repo, ['cat-file', 'blob', object]);
  }
  return { commit, files, contents };
}

/**
 * The content of the files of `paths` (from the repo's root, subdirectories allowed, e.g.
 * ".devcontainer/devcontainer.json") as committed at `ref`, by path: only those the commit has as
 * regular files. A symlink is not read, since it may point anywhere, nor a path through one; a
 * directory, a submodule or a path the commit lacks has no content either. Read from the commit
 * only: uncommitted changes and untracked files of any worktree play no part. Throws when `ref`
 * is unknown.
 */
export async function committedFileContents(
  repo: string,
  ref: string,
  paths: readonly string[],
): Promise<Record<string, string>> {
  const commit = await revParse(repo, ref);
  const contents: Record<string, string> = {};
  if (paths.length === 0) return contents;
  // ls-tree takes its paths literally (no wildcards) and finds a file in a subdirectory without
  // -r; --full-tree: from the root wherever `repo` is.
  const out = await gitRaw(repo, ['ls-tree', '-z', '--full-tree', commit, '--', ...paths]);
  const wanted = new Set(paths);
  const blobs = new Map<string, string>();
  for (const record of out.split('\0')) {
    // "<mode> <type> <object>\t<path>"
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, object] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (type !== 'blob' || mode === '120000' || !object || !wanted.has(path)) continue;
    blobs.set(path, object);
  }
  for (const [path, object] of blobs) {
    contents[path] = await gitRaw(repo, ['cat-file', 'blob', object]);
  }
  return contents;
}

/**
 * Whether anything under `path` (relative to the repo's root) differs between commits `a` and
 * `b`. Throws when either is unknown.
 */
export async function pathDiffers(
  repo: string,
  a: string,
  b: string,
  path: string,
): Promise<boolean> {
  try {
    await git(repo, ['diff', '--quiet', '--no-ext-diff', a, b, '--', `:(top)${path}`]);
    return false;
  } catch (err) {
    // --quiet exits 1 when there are differences, 128 on errors.
    if (err instanceof GitError && err.exitCode === 1) return true;
    throw err;
  }
}

export type MergeOutcome =
  | { ok: true }
  /**
   * `files`: those that conflicted, empty when the merge failed for another reason, which
   * `error` tells.
   */
  | { ok: false; files: string[]; error: string };

/**
 * Merge `ref` into the current branch. On conflicts the merge is aborted (the worktree is left as
 * it was) and the conflicted files are returned.
 */
export async function mergeOrAbort(
  cwd: string,
  ref: string,
  message: string,
): Promise<MergeOutcome> {
  const identity = await identityArgs(cwd);
  try {
    await git(cwd, [...identity, 'merge', '--no-ff', '--no-verify', '-m', message, ref]);
    return { ok: true };
  } catch (err) {
    const files = await conflictedFiles(cwd).catch(() => []);
    await gitOk(cwd, ['merge', '--abort']);
    return { ok: false, files, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Start merging `ref` into the current branch without committing it: conflicts stay in the files,
 * with their markers, for someone to resolve. MERGE_HEAD stays as well, so the next commit
 * (`commitAll`) is the merge commit; `resetHard` gives up the merge. Returns the conflicted files,
 * empty when everything merged cleanly. Throws when the merge cannot start (e.g. local changes in
 * the way).
 */
export async function startMerge(cwd: string, ref: string): Promise<string[]> {
  const identity = await identityArgs(cwd);
  try {
    await git(cwd, [...identity, 'merge', '--no-commit', '--no-ff', '-q', ref]);
    return [];
  } catch (err) {
    if (!(await isMerging(cwd))) throw err;
    return conflictedFiles(cwd);
  }
}

/** Whether a merge is in progress (MERGE_HEAD exists). */
export function isMerging(cwd: string): Promise<boolean> {
  return gitOk(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
}

/** Files with unresolved conflicts in the index, during a merge. */
export async function conflictedFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['diff', '--name-only', '-z', '--diff-filter=U']);
  return [...new Set(out.split('\0').filter(Boolean))];
}

/**
 * Of `files`, those that still have conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) on lines
 * added since HEAD, as `git diff --check` finds them; markers HEAD already had are no conflict.
 */
export async function filesWithConflictMarkers(cwd: string, files: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const file of files) {
    // One file at a time: the report quotes unusual file names, which then need no parsing.
    const out = await gitOutput(cwd, ['diff', '--check', 'HEAD', '--', `:(literal)${file}`]);
    if (out.split('\n').some((line) => line.endsWith(': leftover conflict marker'))) {
      left.push(file);
    }
  }
  return left;
}

/** Path of the worktree that has `branch` checked out, if any. */
export async function worktreeForBranch(repo: string, branch: string): Promise<string | undefined> {
  const out = await git(repo, ['worktree', 'list', '--porcelain']);
  let path: string | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/**
 * Uncommitted changes to tracked files in a worktree (`git status --porcelain`); '' = none.
 * The worktree is a human's checkout of the target branch, looked at again and again while a Run
 * waits for it: without optional locks, status does not take index.lock to refresh the index, so
 * a git command the human runs there meanwhile never fails on the Master's lock.
 */
function trackedChanges(worktree: string): Promise<string> {
  return git(worktree, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']);
}

/**
 * Where `target` is checked out with uncommitted changes, which keep `fastForwardBranch` from
 * moving it; undefined when it is clean or not checked out anywhere. Used to see when a human
 * has cleared them.
 */
export async function targetCheckoutDirty(
  repo: string,
  target: string,
): Promise<{ worktree: string; status: string } | undefined> {
  const worktree = await worktreeForBranch(repo, target);
  if (worktree === undefined) return undefined;
  const status = await trackedChanges(worktree);
  return status.length > 0 ? { worktree, status } : undefined;
}

/**
 * Move `target` forward to `newHead` (which must descend from it) without disturbing anyone:
 * - target not checked out anywhere: compare-and-swap the ref;
 * - checked out and clean: fast-forward that worktree;
 * - checked out with uncommitted changes: refuse.
 */
export async function fastForwardBranch(
  repo: string,
  target: string,
  newHead: string,
): Promise<
  | { ok: true }
  | { ok: false; reason: 'diverged'; detail: string }
  // worktree: where target is checked out; status: its changes, as `git status --porcelain`
  | { ok: false; reason: 'dirty'; detail: string; worktree: string; status: string }
> {
  const oldHead = await revParse(repo, target);
  if (!(await isAncestor(repo, oldHead, newHead))) {
    return {
      ok: false,
      reason: 'diverged',
      detail: t({
        zh: `${target} 已经前进，不能快进`,
        en: `${target} has moved on and cannot be fast-forwarded`,
      }),
    };
  }
  const wt = await worktreeForBranch(repo, target);
  if (wt === undefined) {
    await git(repo, ['update-ref', `refs/heads/${target}`, newHead, oldHead]);
    return { ok: true };
  }
  const status = await trackedChanges(wt);
  if (status.length > 0) {
    return {
      ok: false,
      reason: 'dirty',
      worktree: wt,
      status,
      detail: t({
        zh: `${target} 分支在 ${wt} 中检出，且有未提交的改动：\n${status}`,
        en: `Branch ${target} is checked out in ${wt} with uncommitted changes:\n${status}`,
      }),
    };
  }
  await git(wt, ['merge', '--ff-only', '-q', newHead]);
  return { ok: true };
}
