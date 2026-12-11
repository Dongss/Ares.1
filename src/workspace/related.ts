/**
 * Read-only snapshots of a repo's related repos, for the agents of its Runs to read their code:
 * the committed files of a related repo's target branch at one commit, exported into the Run's
 * own directory of snapshots under the data directory (`relatedSnapshotsDir`), apart from every
 * worktree, so nothing of a snapshot ever goes into a commit. Here they are exported, reused
 * while the commit stays, replaced once it moves, and removed; which Runs' directories are left
 * over is `leftoverRelatedSnapshots` (`config/flow.ts`), and how a snapshot is named
 * `relatedSnapshotName`.
 *
 * A snapshot holds what is committed and nothing else: no uncommitted or untracked file of the
 * related repo, none of its secret files, none of its environment. Submodules are not expanded
 * (their directories are empty), Git LFS files stay pointers (`GIT_LFS_SKIP_SMUDGE`), and files
 * the repo marks `export-ignore` in its .gitattributes are left out, as `git archive` does.
 * Every file and directory is made read-only; symlinks are kept as they are.
 *
 * No shell: git and tar are started with their arguments, and git's output is piped into tar.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { relatedSnapshotName } from '../config/flow.js';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';
import { withoutUrlCredentials } from './git.js';

/** A commit id as `exportSnapshot` takes it: hex digits, never read as an option of git. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/**
 * How the directory an export is made in is named, beside its snapshot, before the snapshot's
 * name and a random word: never a snapshot's name, so a sync removes one an export left behind.
 */
const PARTIAL_PREFIX = '.partial-';

/** How much of the end of git's and tar's stderr an error keeps. */
const STDERR_KEEP = 2000;

/** The write bits of a mode, which a snapshot's files and directories have none of. */
const WRITE_BITS = 0o222;

/**
 * Export the committed files of `commit` in the git repo at `repoPath` into `dest`, a new
 * directory, made read-only. `git archive <commit>` is piped into `tar -x` in a directory beside
 * `dest`, whose files and directories are then made read-only, and which is renamed to `dest`
 * only once whole: a `dest` that exists is a complete snapshot, never one an export stopped
 * halfway through. Should `dest` exist by then, made by another export meanwhile, that one is
 * kept.
 *
 * Throws when the export fails or `signal` aborts, having removed what it made; the message has
 * the end of git's or tar's output, with no credentials in it.
 */
export async function exportSnapshot(opts: {
  repoPath: string;
  commit: string;
  dest: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { repoPath, commit, signal } = opts;
  const dest = resolve(opts.dest);
  if (!COMMIT_ID.test(commit)) {
    throw new Error(
      t({ zh: `不是有效的提交号：${commit}`, en: `Not a valid commit id: ${commit}` }),
    );
  }
  // stat, not lstat: a repo may be registered at a symlink to its directory.
  if (
    !(await stat(repoPath).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  ) {
    throw new Error(
      t({
        zh: `仓库目录不存在：${repoPath}`,
        en: `The repo's directory does not exist: ${repoPath}`,
      }),
    );
  }
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const partial = join(
    parent,
    `${PARTIAL_PREFIX}${basename(dest)}-${randomBytes(4).toString('hex')}`,
  );
  await mkdir(partial);
  try {
    await extract(repoPath, commit, partial, signal);
    await makeReadOnly(partial);
    if (signal?.aborted) throw stoppedError(commit);
    try {
      await rename(partial, dest);
    } catch (err) {
      // Another export of the same snapshot got there first: its result is as good.
      if (!(await isDirectory(dest))) throw err;
      await removeSnapshotDir(partial);
      return;
    }
  } catch (err) {
    await removeSnapshotDir(partial).catch(() => {});
    throw err;
  }
  // The directory itself last, once renamed: renaming a directory may need it writable.
  try {
    await readOnly(dest);
  } catch (err) {
    await removeSnapshotDir(dest).catch(() => {});
    throw err;
  }
}

/**
 * Remove the snapshot or directory of snapshots `dir`, whole: the write permission its owner
 * lost on its directories is given back first, which is what removing what is in them takes.
 * Nothing there is not an error.
 */
export async function removeSnapshotDir(dir: string): Promise<void> {
  let isDir: boolean;
  try {
    isDir = (await lstat(dir)).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (isDir) await makeWritable(dir);
  await rm(dir, { recursive: true, force: true });
}

/** A related repo whose snapshot a Run's round wants: its target branch's commit now. */
export interface WantedSnapshot {
  repoId: string;
  /** The repo's name, which its snapshot is named after (`relatedSnapshotName`). */
  name: string;
  /** Where the repo is registered: the git repo the commit is exported from. */
  repoPath: string;
  commit: string;
}

/**
 * The snapshot of a wanted repo after a sync: where it is (an absolute path) and whether it was
 * already there; or why it could not be exported, with no path, as there is no snapshot of it.
 */
export type SyncedSnapshot =
  | {
      repoId: string;
      name: string;
      commit: string;
      path: string;
      reused: boolean;
      error?: undefined;
    }
  | { repoId: string; name: string; commit: string; error: string };

/**
 * Make the Run's directory of snapshots `runDir` hold the snapshots of `wanted` and nothing else.
 * A wanted snapshot already there (same repo, same commit: `relatedSnapshotName`) is reused, any
 * other is exported (`exportSnapshot`), one repo after another. Then every other entry goes: the
 * snapshots of commits a target branch moved on from, those of repos no longer related, and what
 * an export left behind. An entry that cannot be removed now stays, for the next sync or the end
 * of the Run to remove.
 *
 * Gives the wanted repos in their order. One that could not be exported comes with its error and
 * has no snapshot; the others are not held up by it. Throws when `signal` aborts.
 */
export async function syncRelatedSnapshots(
  runDir: string,
  wanted: readonly WantedSnapshot[],
  opts: { signal?: AbortSignal } = {},
): Promise<SyncedSnapshot[]> {
  const root = resolve(runDir);
  await mkdir(root, { recursive: true });
  const synced: SyncedSnapshot[] = [];
  const keep = new Set<string>();
  for (const repo of wanted) {
    const entry = relatedSnapshotName(repo.name, repo.commit);
    const path = join(root, entry);
    const of = { repoId: repo.repoId, name: repo.name, commit: repo.commit };
    if (await isDirectory(path)) {
      keep.add(entry);
      synced.push({ ...of, path, reused: true });
      continue;
    }
    try {
      await exportSnapshot({
        repoPath: repo.repoPath,
        commit: repo.commit,
        dest: path,
        signal: opts.signal,
      });
      keep.add(entry);
      synced.push({ ...of, path, reused: false });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      synced.push({ ...of, error: errorMessage(err) });
    }
  }
  for (const entry of await readdir(root)) {
    if (keep.has(entry)) continue;
    await removeSnapshotDir(join(root, entry)).catch(() => {});
  }
  return synced;
}

/** A README's name: README.md, or the same in another case or with another extension or none. */
const README_NAME = /^readme(\..+)?$/i;

/**
 * The README at the root of the snapshot `dir`, an absolute path when `dir` is one, for the scout
 * to read the related repo's goals in: README.md if there is one, else another case or extension
 * of it (readme.md, README, README.rst, ...), the first by name; null without any, or when `dir`
 * cannot be read. Only a regular file: a symlink in a snapshot may lead outside it.
 */
export async function snapshotReadme(dir: string): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const rank = (name: string) =>
    name === 'README.md' ? 0 : name.toLowerCase() === 'readme.md' ? 1 : 2;
  const [first] = entries
    .filter((e) => e.isFile() && README_NAME.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  return first === undefined ? null : join(dir, first);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

function stoppedError(commit: string): Error {
  return new Error(
    t({
      zh: `导出提交 ${commit.slice(0, 12)} 的快照时被中止`,
      en: `The snapshot of commit ${commit.slice(0, 12)} was stopped while being exported`,
    }),
  );
}

/** How one of the programs of an export ended: its exit, or why it could not start. */
type Ended =
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'error'; message: string };

/** Resolves once `child` ended or could not start, whichever it does first. */
function ended(child: ChildProcess): Promise<Ended> {
  return new Promise((done) => {
    child.once('error', (err) => done({ kind: 'error', message: err.message }));
    child.once('close', (code, signal) => done({ kind: 'exited', code, signal }));
  });
}

/** The end of a program's stderr, kept as it comes. */
function stderrTail(child: ChildProcess): () => string {
  let text = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    text = (text + chunk).slice(-STDERR_KEEP);
  });
  return () => text;
}

/**
 * Pipe `git archive <commit>` run in `repoPath` into `tar -x` in `into`. Settles once both have
 * ended, so nothing writes into `into` any more; rejects when either failed or `signal` aborted
 * (both are then stopped).
 */
async function extract(
  repoPath: string,
  commit: string,
  into: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) throw stoppedError(commit);
  const archive = spawn('git', ['archive', '--format=tar', commit], {
    cwd: repoPath,
    // The Master's own git, so never a prompt; LFS's filter, which git archive runs, keeps the
    // pointers instead of fetching the files.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tar = spawn('tar', ['-x', '-f', '-', '-C', into], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const gitErr = stderrTail(archive);
  const tarErr = stderrTail(tar);
  // tar may stop reading before git stops writing (it failed, or the archive's padding is left):
  // what it can no longer take is dropped, and the failure is told by how the two exited.
  tar.stdin?.on('error', () => {});
  if (archive.stdout && tar.stdin) archive.stdout.pipe(tar.stdin);
  const stopBoth = () => {
    archive.kill('SIGTERM');
    tar.kill('SIGTERM');
  };
  signal?.addEventListener('abort', stopBoth, { once: true });
  const gitEnded = ended(archive).then((end) => {
    // tar would otherwise wait for input that never comes.
    if (end.kind === 'error') tar.stdin?.destroy();
    return end;
  });
  const tarEnded = ended(tar).then((end) => {
    // git would otherwise wait for its output to be read: what is left of it is dropped, and
    // when tar failed none of it is of use, so git is stopped too.
    archive.stdout?.unpipe();
    archive.stdout?.resume();
    if (!(end.kind === 'exited' && end.code === 0)) archive.kill('SIGTERM');
    return end;
  });
  const [gitEnd, tarEnd] = await Promise.all([gitEnded, tarEnded]);
  signal?.removeEventListener('abort', stopBoth);
  if (signal?.aborted) throw stoppedError(commit);
  const gitFailed = failure('git archive', gitEnd, gitErr());
  const tarFailed = failure('tar', tarEnd, tarErr());
  // git ended by a signal once tar failed (stopped, or its output no longer read) says nothing.
  const gitStopped = gitEnd.kind === 'exited' && gitEnd.signal !== null && tarFailed !== null;
  const failed = gitStopped ? tarFailed : (gitFailed ?? tarFailed);
  if (failed === null) return;
  throw new Error(
    t({
      zh: `导出提交 ${commit.slice(0, 12)} 的快照失败：${failed}`,
      en: `Exporting the snapshot of commit ${commit.slice(0, 12)} failed: ${failed}`,
    }),
  );
}

/** Why the program `name` failed, by how it ended and the end of its stderr; null if it did not. */
function failure(name: string, end: Ended, stderr: string): string | null {
  if (end.kind === 'exited' && end.code === 0) return null;
  const output = withoutUrlCredentials(stderr).trim();
  if (output) return `${name}: ${output}`;
  if (end.kind === 'error') return `${name}: ${end.message}`;
  if (end.signal !== null) {
    return t({ zh: `${name} 被信号 ${end.signal} 结束`, en: `${name} was ended by ${end.signal}` });
  }
  return t({ zh: `${name} 退出码 ${end.code}`, en: `${name} exit code ${end.code}` });
}

/** Take the write bits off `path` (not a symlink), keeping the rest of its mode. */
async function readOnly(path: string): Promise<void> {
  const { mode } = await lstat(path);
  await chmod(path, mode & 0o7777 & ~WRITE_BITS);
}

/**
 * Make everything under `dir` read-only, not `dir` itself. Symlinks are passed by: chmod would
 * follow them, maybe out of the snapshot.
 */
async function makeReadOnly(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.isSymbolicLink()) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await makeReadOnly(path);
      await readOnly(path);
    }),
  );
}

/**
 * Give the owner of `dir` and of every directory under it full access back, so that what is in
 * them can be removed; files need none for that. What cannot be given back is left for `rm` to
 * report.
 */
async function makeWritable(dir: string): Promise<void> {
  try {
    const { mode } = await lstat(dir);
    await chmod(dir, (mode & 0o7777) | 0o700);
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(
      entries.filter((e) => e.isDirectory()).map((e) => makeWritable(join(dir, e.name))),
    );
  } catch {
    // rm says what is wrong, if anything is.
  }
}
