import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setLang } from '../src/i18n.js';
import {
  addWorktree,
  type CloneOutcome,
  cloneError,
  cloneRepo,
  cloneUrlAllowed,
  commitAll,
  commitTime,
  committedFileContents,
  committedPathConflict,
  committedYamlFiles,
  conflictedFiles,
  currentBranch,
  fastForwardBranch,
  fetchRemoteBranch,
  filesWithConflictMarkers,
  GitError,
  hasChanges,
  INITIAL_COMMIT_MESSAGE,
  initEmptyRepo,
  isMerging,
  mergeOrAbort,
  pathDiffers,
  pushRemoteBranch,
  remoteUrlShown,
  removeUntrackedRepoFiles,
  removeWorktree,
  resetHard,
  revParse,
  setRemoteTracking,
  startMerge,
  targetCheckoutDirty,
  unstageRepoFiles,
  validBranchName,
  withoutUrlCredentials,
  writeRepoFiles,
} from '../src/workspace/git.js';
import { git, hangingSsh, initRepo, tmpDir, writeFile } from './helpers.js';

async function branchWithCommit(repo: string) {
  const wt = join(tmpDir('ares1-wt-'), 'wt');
  const base = await revParse(repo, 'main');
  await addWorktree(repo, wt, 'feature', base);
  writeFile(join(wt, 'a.txt'), 'a\n');
  const sha = await commitAll(wt, 'add a');
  return { wt, sha: sha as string, base };
}

describe('git workspace', () => {
  it('commits everything and returns null when there is nothing to commit', async () => {
    const repo = initRepo();
    const { wt, sha } = await branchWithCommit(repo);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await commitAll(wt, 'empty')).toBeNull();
  });

  it("reads a branch's commit time from the committer date, and fails on an unknown ref", async () => {
    const repo = initRepo();
    execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], {
      cwd: repo,
      env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z' },
    });
    expect(await commitTime(repo, 'main')).toBe(Date.parse('2026-01-02T03:04:05Z'));
    await expect(commitTime(repo, 'nope')).rejects.toThrow();
  });

  it('resetHard drops tracked and untracked changes', async () => {
    const repo = initRepo();
    const { wt, base } = await branchWithCommit(repo);
    writeFile(join(wt, 'b.txt'), 'b\n');
    expect(await hasChanges(wt)).toBe(true);
    await resetHard(wt, base);
    expect(await hasChanges(wt)).toBe(false);
    expect(await revParse(wt, 'HEAD')).toBe(base);
  });

  it('fast-forwards a target branch that is not checked out by moving the ref', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-q', '-b', 'other');
    const { sha } = await branchWithCommit(repo);
    expect(await fastForwardBranch(repo, 'main', sha)).toEqual({ ok: true });
    expect(await revParse(repo, 'main')).toBe(sha);
  });

  it('fast-forwards a clean checked-out target and updates its files', async () => {
    const repo = initRepo();
    const { sha } = await branchWithCommit(repo);
    expect(await fastForwardBranch(repo, 'main', sha)).toEqual({ ok: true });
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'show', 'HEAD:a.txt')).toBe('a');
  });

  it('refuses when the checked-out target has uncommitted changes, or diverged', async () => {
    const repo = initRepo();
    const { sha } = await branchWithCommit(repo);
    writeFile(join(repo, 'README.md'), 'dirty\n');
    const dirty = await fastForwardBranch(repo, 'main', sha);
    expect(dirty).toMatchObject({ ok: false, reason: 'dirty' });

    git(repo, 'commit', '-qam', 'diverge');
    const diverged = await fastForwardBranch(repo, 'main', sha);
    expect(diverged).toMatchObject({ ok: false, reason: 'diverged' });
  });

  it('targetCheckoutDirty finds uncommitted changes where the target is checked out', async () => {
    const repo = initRepo();
    expect(await targetCheckoutDirty(repo, 'main')).toBeUndefined();
    // Untracked files do not count, as for the fast-forward.
    writeFile(join(repo, 'new.txt'), 'new\n');
    expect(await targetCheckoutDirty(repo, 'main')).toBeUndefined();
    writeFile(join(repo, 'README.md'), 'dirty\n');
    expect(await targetCheckoutDirty(repo, 'main')).toEqual({
      worktree: realpathSync(repo),
      status: ' M README.md',
    });
    // Not checked out anywhere: nothing to disturb.
    git(repo, 'checkout', '-q', '-b', 'other');
    expect(await targetCheckoutDirty(repo, 'main')).toBeUndefined();
  });

  it("targetCheckoutDirty leaves the checkout's index alone, taking no lock on it", async () => {
    const repo = initRepo();
    // The file's stat no longer matches the index: a status with optional locks would take
    // index.lock to refresh the index and write it back, failing a human's git command meanwhile.
    const readme = join(repo, 'README.md');
    const later = new Date(Date.now() + 60_000);
    utimesSync(readme, later, later);
    const index = join(repo, '.git', 'index');
    const before = { bytes: readFileSync(index), mtime: statSync(index).mtimeMs };
    expect(await targetCheckoutDirty(repo, 'main')).toBeUndefined();
    expect(readFileSync(index).equals(before.bytes)).toBe(true);
    expect(statSync(index).mtimeMs).toBe(before.mtime);
    expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false);
  });

  it('reads the YAML files of a directory as committed, untouched by the worktree', async () => {
    const repo = initRepo();
    const dir = '.ares1/workflows';
    // No such directory: no files, no error.
    expect(await committedYamlFiles(repo, 'main', dir)).toEqual([]);

    writeFile(join(repo, dir, 'b.yml'), 'id: b\n');
    writeFile(join(repo, dir, 'a.yaml'), 'id: a\n\n');
    writeFile(join(repo, dir, 'notes.md'), 'not a template\n');
    writeFile(join(repo, dir, 'nested', 'c.yaml'), 'id: c\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'templates');
    const committed = [
      // Sorted by name, content as committed (the trailing blank line included).
      { file: 'a.yaml', source: 'id: a\n\n' },
      { file: 'b.yml', source: 'id: b\n' },
    ];
    expect(await committedYamlFiles(repo, 'main', dir)).toEqual(committed);

    // Uncommitted changes, new and deleted files of the checkout play no part.
    writeFile(join(repo, dir, 'a.yaml'), 'id: changed\n');
    writeFile(join(repo, dir, 'new.yaml'), 'id: new\n');
    rmSync(join(repo, dir, 'b.yml'));
    expect(await committedYamlFiles(repo, 'main', dir)).toEqual(committed);
    // Nor does staging them.
    git(repo, 'add', '-A');
    expect(await committedYamlFiles(repo, 'main', dir)).toEqual(committed);
    // Any commit can be read, and the directory is from the repo's root wherever git runs.
    const before = await revParse(repo, 'main');
    git(repo, 'commit', '-q', '-m', 'change');
    expect(await committedYamlFiles(repo, before, dir)).toEqual(committed);
    expect(await committedYamlFiles(join(repo, dir), before, dir)).toEqual(committed);
    expect(await committedYamlFiles(repo, 'main', dir)).toEqual([
      { file: 'a.yaml', source: 'id: changed\n' },
      { file: 'new.yaml', source: 'id: new\n' },
    ]);
    await expect(committedYamlFiles(repo, 'nope', dir)).rejects.toThrow();
  });

  it('reads files by path as committed, in subdirectories too, never through a symlink', async () => {
    const repo = initRepo();
    writeFile(join(repo, '.devcontainer', 'devcontainer.json'), '{ "image": "node:20" }\n');
    writeFile(join(repo, '.nvmrc'), 'v20.11.0\n');
    writeFile(join(repo, 'config', 'python-version'), '3.12\n');
    symlinkSync('config/python-version', join(repo, '.python-version'));
    symlinkSync('config', join(repo, 'linked'));
    writeFile(join(repo, 'dir', 'file'), 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'files');
    const committed = {
      '.devcontainer/devcontainer.json': '{ "image": "node:20" }\n',
      '.nvmrc': 'v20.11.0\n',
    };
    const paths = [
      '.devcontainer/devcontainer.json',
      '.nvmrc',
      // A symlink, a path through a symlinked directory, a directory, a path the commit lacks,
      // and one that would match others as a wildcard: none has content.
      '.python-version',
      'linked/python-version',
      'dir',
      'missing.json',
      '*.json',
      '.devcontainer/*',
    ];
    expect(await committedFileContents(repo, 'main', paths)).toEqual(committed);
    expect(await committedFileContents(repo, 'main', [])).toEqual({});

    // Uncommitted changes and untracked files play no part, and paths are from the root
    // wherever git runs.
    writeFile(join(repo, '.nvmrc'), '22\n');
    writeFile(join(repo, '.devcontainer.json'), '{}\n');
    const before = await revParse(repo, 'main');
    expect(await committedFileContents(repo, 'main', [...paths, '.devcontainer.json'])).toEqual(
      committed,
    );
    expect(await committedFileContents(join(repo, '.devcontainer'), 'main', paths)).toEqual(
      committed,
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'change');
    expect(await committedFileContents(repo, before, paths)).toEqual(committed);
    expect(await committedFileContents(repo, 'main', ['.nvmrc', '.devcontainer.json'])).toEqual({
      '.nvmrc': '22\n',
      '.devcontainer.json': '{}\n',
    });
    await expect(committedFileContents(repo, 'nope', paths)).rejects.toThrow();
  });

  it('tells whether a directory differs between two commits', async () => {
    const repo = initRepo();
    const dir = '.ares1/workflows';
    const init = await revParse(repo, 'main');
    writeFile(join(repo, 'other.txt'), 'other\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'other');
    const other = await revParse(repo, 'main');
    expect(await pathDiffers(repo, init, other, dir)).toBe(false);

    writeFile(join(repo, dir, 'a.yaml'), 'id: a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'template');
    const added = await revParse(repo, 'main');
    expect(await pathDiffers(repo, other, added, dir)).toBe(true);
    expect(await pathDiffers(repo, added, other, dir)).toBe(true);
    // Uncommitted changes are not compared.
    writeFile(join(repo, dir, 'a.yaml'), 'id: changed\n');
    expect(await pathDiffers(repo, added, 'main', dir)).toBe(false);
    await expect(pathDiffers(repo, added, 'nope', dir)).rejects.toThrow();
  });

  it('removeWorktree removes the worktree and branch and tolerates missing ones', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    await removeWorktree(repo, wt, 'feature');
    expect(git(repo, 'branch', '--list', 'feature')).toBe('');
    await removeWorktree(repo, wt, 'feature');
  });
});

describe('git merges', () => {
  /**
   * A worktree on branch feature whose a.txt conflicts with main's, plus a file only main
   * changes; `legit.md` has a line that looks like a conflict marker on both sides.
   */
  async function conflicting() {
    const repo = initRepo();
    writeFile(join(repo, 'legit.md'), '<<<<<<< not a conflict\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'legit');
    const { wt } = await branchWithCommit(repo);
    const head = await revParse(wt, 'HEAD');
    writeFile(join(repo, 'a.txt'), 'main\n');
    writeFile(join(repo, 'b.txt'), 'b\n');
    writeFile(join(repo, 'legit.md'), '<<<<<<< not a conflict\nmore\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main');
    return { repo, wt, head, main: await revParse(repo, 'main') };
  }

  it('mergeOrAbort names the conflicted files and leaves the worktree as it was', async () => {
    const { wt, head, main } = await conflicting();
    const outcome = await mergeOrAbort(wt, main, 'merge main');
    expect(outcome).toMatchObject({ ok: false, files: ['a.txt'] });
    expect(await isMerging(wt)).toBe(false);
    expect(await hasChanges(wt)).toBe(false);
    expect(await revParse(wt, 'HEAD')).toBe(head);
  });

  it('startMerge leaves the conflicts in the files and the next commit is the merge', async () => {
    const { wt, head, main } = await conflicting();
    expect(await startMerge(wt, main)).toEqual(['a.txt']);
    expect(await isMerging(wt)).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    expect(await conflictedFiles(wt)).toEqual(['a.txt']);
    // Markers HEAD already had are no conflict.
    expect(await filesWithConflictMarkers(wt, ['a.txt', 'legit.md'])).toEqual(['a.txt']);

    writeFile(join(wt, 'a.txt'), 'a\nmain\n');
    expect(await filesWithConflictMarkers(wt, ['a.txt', 'legit.md'])).toEqual([]);
    const sha = await commitAll(wt, 'resolved');
    expect(await isMerging(wt)).toBe(false);
    expect(git(wt, 'rev-parse', `${sha}^1`, `${sha}^2`).split('\n')).toEqual([head, main]);
    expect(git(wt, 'show', `${sha}:b.txt`)).toBe('b');
  });

  it('commits the merge even when every conflict is resolved to our side', async () => {
    const { wt, head, main } = await conflicting();
    await startMerge(wt, main);
    // Our side for everything: the result is HEAD's tree.
    git(wt, 'checkout', 'HEAD', '--', '.');
    rmSync(join(wt, 'b.txt'));
    const sha = await commitAll(wt, 'ours');
    expect(sha).not.toBeNull();
    expect(git(wt, 'rev-parse', `${sha}^2`)).toBe(main);
    expect(git(wt, 'rev-parse', `${sha}^{tree}`)).toBe(git(wt, 'rev-parse', `${head}^{tree}`));
  });

  it('startMerge returns no files for a clean merge, and resetHard gives a merge up', async () => {
    const repo = initRepo();
    const { wt, base } = await branchWithCommit(repo);
    writeFile(join(repo, 'b.txt'), 'b\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main');
    expect(await startMerge(wt, await revParse(repo, 'main'))).toEqual([]);
    expect(await isMerging(wt)).toBe(true);
    await resetHard(wt, base);
    expect(await isMerging(wt)).toBe(false);
    expect(await hasChanges(wt)).toBe(false);
    expect(await revParse(wt, 'HEAD')).toBe(base);
  });

  it('startMerge throws when the merge cannot start', async () => {
    const { wt, main } = await conflicting();
    writeFile(join(wt, 'b.txt'), 'in the way\n');
    await expect(startMerge(wt, main)).rejects.toThrow();
    expect(await isMerging(wt)).toBe(false);
  });

  it('a merge commit leaves out the paths kept out of commits', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    const head = await revParse(wt, 'HEAD');
    writeFile(join(repo, 'b.txt'), 'b\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main');
    const main = await revParse(repo, 'main');
    expect(await startMerge(wt, main)).toEqual([]);
    writeFile(join(wt, '.env'), 'TOKEN=secret-value\n');
    git(wt, 'add', '.env');
    const sha = await commitAll(wt, 'merge main', ['.env']);
    expect(git(wt, 'rev-parse', `${sha}^1`, `${sha}^2`).split('\n')).toEqual([head, main]);
    expect(git(wt, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual([
      'README.md',
      'a.txt',
      'b.txt',
    ]);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=secret-value\n');
  });
});

describe("a repo's secret files in a worktree", () => {
  /** Names of the files a commit has. */
  function committedFiles(cwd: string, ref: string): string[] {
    return git(cwd, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
  }

  it('commitAll leaves out the excluded paths, even ones an agent staged itself', async () => {
    const repo = initRepo();
    const { wt, sha: before } = await branchWithCommit(repo);
    writeFile(join(wt, '.env'), 'TOKEN=secret-value\n');
    writeFile(join(wt, 'config/local.json'), '{"key":"secret-value"}\n');
    // What an agent may do: stage them by hand, before the Master's own `git add -A`.
    git(wt, 'add', '.env', 'config/local.json');
    const exclude = ['.env', 'config/local.json', 'not/there.txt'];
    expect(await commitAll(wt, 'nothing else', exclude)).toBeNull();
    expect(await revParse(wt, 'HEAD')).toBe(before);
    expect(git(wt, 'ls-files', '--', '.env', 'config')).toBe('');
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=secret-value\n');

    writeFile(join(wt, 'b.txt'), 'b\n');
    git(wt, 'add', '-A');
    const sha = await commitAll(wt, 'b', exclude);
    expect(sha).not.toBeNull();
    expect(committedFiles(wt, 'HEAD')).toEqual(['README.md', 'a.txt', 'b.txt']);
    expect(git(wt, 'show', '--name-only', '--format=', 'HEAD')).toBe('b.txt');
    // The files stay in the worktree, untracked, and count as no change.
    expect(existsSync(join(wt, 'config/local.json'))).toBe(true);
    expect(await hasChanges(wt, exclude)).toBe(false);
    expect(await hasChanges(wt)).toBe(true);
  });

  it('commitAll leaves them out of a first commit too, with no HEAD yet', async () => {
    const dir = tmpDir('ares1-repo-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    writeFile(join(dir, 'a.txt'), 'a\n');
    writeFile(join(dir, '.env'), 'TOKEN=secret-value\n');
    git(dir, 'add', '-A');
    const sha = await commitAll(dir, 'first', ['.env', 'nothing/here']);
    expect(sha).not.toBeNull();
    expect(committedFiles(dir, 'HEAD')).toEqual(['a.txt']);
  });

  it('commitAll leaves out a file under a path kept out, and the path in another case', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    // git adds what it finds under the name it is given, whatever the file system.
    writeFile(join(wt, '.ENV'), 'TOKEN=secret-value\n');
    writeFile(join(wt, 'secret.d/key'), 'secret-value\n');
    git(wt, 'add', '-A');
    expect(await commitAll(wt, 'nothing else', ['.env', 'secret.d'])).toBeNull();
  });

  it('commits the files committed under another case where git tells case apart', async () => {
    const repo = initRepo();
    writeFile(join(repo, '.ENV'), 'COMMITTED=1\n');
    writeFile(join(repo, 'Config/Local.json'), '{}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'files of the repo');
    const { wt } = await branchWithCommit(repo);
    // As git sets it on Linux, whatever the file system the test runs on.
    git(wt, 'config', 'core.ignorecase', 'false');
    const kept = ['.env', 'config/local.json', 'secret.json'];

    // The repo's .ENV is another file than the secret .env there: its changes are the work.
    writeFile(join(wt, '.ENV'), 'COMMITTED=2\n');
    expect(await hasChanges(wt, kept)).toBe(true);
    const changed = await commitAll(wt, 'change .ENV', kept);
    expect(changed).not.toBeNull();
    expect(git(wt, 'show', 'HEAD:.ENV')).toBe('COMMITTED=2');
    expect(await hasChanges(wt, kept)).toBe(false);

    // Deleting one is the work too.
    rmSync(join(wt, 'Config/Local.json'));
    expect(await hasChanges(wt, kept)).toBe(true);
    expect(await commitAll(wt, 'delete Config/Local.json', kept)).not.toBeNull();
    expect(committedFiles(wt, 'HEAD')).not.toContain('Config/Local.json');

    // A variant only staged, never committed, stays out all the same.
    writeFile(join(wt, 'SECRET.JSON'), 'secret-value\n');
    git(wt, 'add', 'SECRET.JSON');
    expect(await hasChanges(wt, kept)).toBe(false);
    expect(await commitAll(wt, 'nothing', kept)).toBeNull();
    expect(committedFiles(wt, 'HEAD')).not.toContain('SECRET.JSON');
  });

  it('keeps the files committed under another case out where git tells no case apart', async () => {
    const repo = initRepo();
    writeFile(join(repo, '.ENV'), 'COMMITTED=1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'files of the repo');
    const { wt } = await branchWithCommit(repo);
    // As on macOS: .ENV may be the secret file .env itself.
    git(wt, 'config', 'core.ignorecase', 'true');
    writeFile(join(wt, '.ENV'), 'TOKEN=secret-value\n');
    expect(await hasChanges(wt, ['.env'])).toBe(false);
    expect(await commitAll(wt, 'nothing', ['.env'])).toBeNull();
    expect(git(wt, 'show', 'HEAD:.ENV')).toBe('COMMITTED=1');
  });

  it('hasChanges leaves out the excluded paths and sees every other change', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    const exclude = ['.env', 'config/local.json'];
    writeFile(join(wt, '.env'), 'TOKEN=secret-value\n');
    // Alone in a directory git does not track: git would show the directory.
    writeFile(join(wt, 'config/local.json'), '{}\n');
    expect(await hasChanges(wt, exclude)).toBe(false);
    git(wt, 'add', '.env');
    expect(await hasChanges(wt, exclude)).toBe(false);
    expect(await hasChanges(wt)).toBe(true);

    writeFile(join(wt, 'config/other.json'), '{}\n');
    expect(await hasChanges(wt, exclude)).toBe(true);
    rmSync(join(wt, 'config/other.json'));
    writeFile(join(wt, 'a.txt'), 'changed\n');
    expect(await hasChanges(wt, exclude)).toBe(true);
    git(wt, 'checkout', '--', 'a.txt');
    rmSync(join(wt, 'README.md'));
    expect(await hasChanges(wt, exclude)).toBe(true);
  });

  it('writeRepoFiles makes the directories and writes each file with mode 0600 over the old one', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    writeFile(join(wt, '.env'), 'OLD=old-value-here\n');
    chmodSync(join(wt, '.env'), 0o644);
    const warnings: string[] = [];
    const written = await writeRepoFiles(
      wt,
      { '.env': 'TOKEN=secret-value\n', 'config/deep/er/local.json': '{"key":"secret-value"}' },
      (message) => warnings.push(message),
    );
    expect(warnings).toEqual([]);
    expect(written).toEqual(['.env', 'config/deep/er/local.json']);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=secret-value\n');
    expect(readFileSync(join(wt, 'config/deep/er/local.json'), 'utf8')).toBe(
      '{"key":"secret-value"}',
    );
    expect(statSync(join(wt, '.env')).mode & 0o777).toBe(0o600);
    expect(statSync(join(wt, 'config/deep/er/local.json')).mode & 0o777).toBe(0o600);
    expect(await writeRepoFiles(wt, {}, (message) => warnings.push(message))).toEqual([]);
  });

  it('writeRepoFiles never overwrites what HEAD has, and warns with the path only', async () => {
    const repo = initRepo();
    writeFile(join(repo, 'dir/kept.txt'), 'kept\n');
    writeFile(join(repo, '.ENV'), 'COMMITTED=1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'more');
    const { wt } = await branchWithCommit(repo);
    const warnings: string[] = [];
    const secret = 'secret-value-never-shown';
    const written = await writeRepoFiles(
      wt,
      {
        'README.md': secret,
        dir: secret,
        'a.txt/inside': secret,
        // The same file as .ENV where case is ignored (macOS): left alone either way.
        '.env': secret,
        'dir/new.json': secret,
      },
      (message) => warnings.push(message),
    );
    expect(written).toContain('dir/new.json');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# test\n');
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(wt, '.ENV'), 'utf8')).toBe('COMMITTED=1\n');
    expect(readFileSync(join(wt, 'dir/kept.txt'), 'utf8')).toBe('kept\n');
    expect(lstatSync(join(wt, 'dir')).isDirectory()).toBe(true);
    for (const path of ['README.md', 'dir', 'a.txt/inside']) {
      expect(written).not.toContain(path);
      expect(warnings.some((w) => w.includes(path))).toBe(true);
    }
    expect(warnings.join('\n')).not.toContain(secret);
    // Written where the file system tells .env from .ENV, skipped where it does not.
    expect(warnings.length).toBe(written.includes('.env') ? 3 : 4);
  });

  it('writeRepoFiles follows no symlink out of the worktree', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    const outside = tmpDir('ares1-outside-');
    writeFile(join(outside, 'target.txt'), 'outside\n');
    symlinkSync(join(outside, 'target.txt'), join(wt, '.env'));
    symlinkSync(outside, join(wt, 'linked'));
    mkdirSync(join(wt, 'taken/local.json'), { recursive: true });
    writeFile(join(wt, 'plain'), 'a file\n');
    const warnings: string[] = [];
    const written = await writeRepoFiles(
      wt,
      {
        '.env': 'TOKEN=secret-value\n',
        'linked/x.json': 'secret-value',
        'taken/local.json': 'secret-value',
        'plain/x.json': 'secret-value',
        '../escape.txt': 'secret-value',
      },
      (message) => warnings.push(message),
    );
    expect(written).toEqual(['.env']);
    // The symlink is replaced by the file; what it pointed to is untouched.
    expect(lstatSync(join(wt, '.env')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=secret-value\n');
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('outside\n');
    expect(existsSync(join(outside, 'x.json'))).toBe(false);
    expect(existsSync(join(wt, '..', 'escape.txt'))).toBe(false);
    expect(lstatSync(join(wt, 'taken/local.json')).isDirectory()).toBe(true);
    expect(warnings).toHaveLength(4);
    for (const path of ['linked/x.json', 'taken/local.json', 'plain/x.json', '../escape.txt']) {
      expect(warnings.some((w) => w.includes(path))).toBe(true);
    }
    expect(warnings.join('\n')).not.toContain('secret-value');
  });

  it('removeUntrackedRepoFiles removes only untracked files, through no symlink', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    const outside = tmpDir('ares1-outside-');
    writeFile(join(outside, 'x.json'), 'outside\n');
    symlinkSync(outside, join(wt, 'linked'));
    await writeRepoFiles(wt, { '.env': 'A=1', 'config/local.json': '{}' }, () => {});
    mkdirSync(join(wt, 'adir'));
    const removed = await removeUntrackedRepoFiles(wt, [
      '.env',
      'config/local.json',
      'README.md',
      'linked/x.json',
      'adir',
      'missing/file',
      '../README.md',
    ]);
    expect(removed).toEqual(['.env', 'config/local.json']);
    expect(existsSync(join(wt, '.env'))).toBe(false);
    expect(existsSync(join(wt, 'config/local.json'))).toBe(false);
    expect(existsSync(join(wt, 'README.md'))).toBe(true);
    expect(existsSync(join(outside, 'x.json'))).toBe(true);
    expect(existsSync(join(wt, 'adir'))).toBe(true);
    expect(await removeUntrackedRepoFiles(wt, [])).toEqual([]);
  });

  it('unstageRepoFiles takes staged secret files out of the index, so that a merge can start', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    writeFile(join(repo, 'main.txt'), 'main\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main');
    await writeRepoFiles(wt, { '.env': 'TOKEN=secret-value\n' }, () => {});
    git(wt, 'add', '.env');
    await unstageRepoFiles(wt, ['.env']);
    expect(git(wt, 'status', '--porcelain')).toBe('?? .env');
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=secret-value\n');
    await unstageRepoFiles(wt, []);
    expect((await mergeOrAbort(wt, 'main', 'merge main')).ok).toBe(true);
  });

  it('writeRepoFiles leaves a file a merge in progress brings in', async () => {
    const repo = initRepo();
    const { wt } = await branchWithCommit(repo);
    writeFile(join(repo, '.env'), 'TOKEN=committed\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'commit .env');
    expect(await startMerge(wt, 'main')).toEqual([]);
    const warnings: string[] = [];
    const written = await writeRepoFiles(
      wt,
      { '.env': 'TOKEN=secret-value\n', 'config/local.json': '{}' },
      (message) => warnings.push(message),
    );
    expect(written).toEqual(['config/local.json']);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=committed\n');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('.env');
    expect(warnings[0]).not.toContain('secret-value');
  });

  it('committedPathConflict tells a committed file, a directory and a file for a parent', async () => {
    const repo = initRepo();
    writeFile(join(repo, 'dir/sub/file.txt'), 'f\n');
    symlinkSync('README.md', join(repo, 'link'));
    git(repo, 'add', '-A');
    // A submodule: a commit in the tree, which this repo does not have.
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},module`);
    git(repo, 'commit', '-q', '-m', 'more');

    expect(await committedPathConflict(repo, 'main', 'README.md')).toEqual({ kind: 'file' });
    expect(await committedPathConflict(repo, 'main', 'link')).toEqual({ kind: 'file' });
    expect(await committedPathConflict(repo, 'main', 'module')).toEqual({ kind: 'file' });
    expect(await committedPathConflict(repo, 'main', 'dir')).toEqual({ kind: 'directory' });
    expect(await committedPathConflict(repo, 'main', 'dir/sub')).toEqual({ kind: 'directory' });
    expect(await committedPathConflict(repo, 'main', 'README.md/x')).toEqual({
      kind: 'parent',
      parent: 'README.md',
    });
    expect(await committedPathConflict(repo, 'main', 'dir/sub/file.txt/a/b')).toEqual({
      kind: 'parent',
      parent: 'dir/sub/file.txt',
    });
    expect(await committedPathConflict(repo, 'main', 'link/x')).toEqual({
      kind: 'parent',
      parent: 'link',
    });
    expect(await committedPathConflict(repo, 'main', 'module/x')).toEqual({
      kind: 'parent',
      parent: 'module',
    });
    expect(await committedPathConflict(repo, 'main', '.env')).toBeNull();
    expect(await committedPathConflict(repo, 'main', 'dir/sub/new.json')).toBeNull();
    expect(await committedPathConflict(repo, 'main', 'new/deep/file')).toBeNull();
    // Paths are taken as they are: no wildcards, no pathspec magic.
    expect(await committedPathConflict(repo, 'main', 'READ*')).toBeNull();
    expect(await committedPathConflict(repo, 'main', ':(glob)*')).toBeNull();
    // The commit's, not the worktree's: an untracked file is no conflict, nor a later commit.
    writeFile(join(repo, '.env'), 'A=1\n');
    expect(await committedPathConflict(repo, 'main', '.env')).toBeNull();
    expect(await committedPathConflict(repo, 'main~1', 'dir')).toBeNull();
    await expect(committedPathConflict(repo, 'nope', 'README.md')).rejects.toThrow();
  });
});

describe('repos the Master clones or makes', () => {
  it('clones only from https://, ssh://, user@host:path and absolute local paths', () => {
    for (const url of [
      'https://github.com/me/repo.git',
      'HTTPS://example.com:8443/group/sub/repo',
      'https://me:token@example.com/repo.git',
      'ssh://git@example.com:2222/me/repo.git',
      'ssh://[::1]/repo',
      'git@github.com:me/repo.git',
      'me@host.example:repos/x',
      '/srv/git/repo.git',
      '/Users/me/my repo',
    ]) {
      expect(cloneUrlAllowed(url), url).toBe(true);
    }
    for (const url of [
      '',
      'ext::sh -c touch% /tmp/pwned',
      'fd::17',
      'file:///srv/git/repo.git',
      'git://example.com/repo.git',
      'http://example.com/repo.git',
      'ftp://example.com/repo.git',
      'relative/path',
      './repo',
      'host:path',
      '--upload-pack=touch /tmp/x',
      '-x',
      'https://-oProxyCommand=x/repo',
      'ssh://-oProxyCommand=x/repo',
      'ssh://git@-oProxyCommand=x/repo',
      'ssh://host:-p/repo',
      'https:///repo',
      'https://exa mple.com/repo',
      '-git@host:repo',
      'git@-oProxyCommand=x:repo',
      'git@host:',
      'git@host/x:repo',
      '/srv/repo\n--upload-pack=x',
      'https://example.com/repo\u0000',
    ]) {
      expect(cloneUrlAllowed(url), JSON.stringify(url)).toBe(false);
    }
  });

  it('keeps credentials of URLs out of the text it shows', () => {
    expect(
      withoutUrlCredentials(
        "fatal: repository 'https://me:ghp_secret@github.com/me/repo.git/' not found",
      ),
    ).toBe("fatal: repository 'https://github.com/me/repo.git/' not found");
    expect(withoutUrlCredentials('ssh://git@host/x and https://token@host/y')).toBe(
      'ssh://host/x and https://host/y',
    );
    expect(withoutUrlCredentials('git@github.com:me/repo.git')).toBe('git@github.com:me/repo.git');
  });

  it("shows a remote's URL without the user name, password or token in it", () => {
    expect(remoteUrlShown('https://me:ghp_secret@github.com/me/repo.git')).toBe(
      'https://github.com/me/repo.git',
    );
    expect(remoteUrlShown('https://oauth2:token@gitlab.example.com/g/r.git')).toBe(
      'https://gitlab.example.com/g/r.git',
    );
    expect(remoteUrlShown('ssh://git@host:2222/x.git')).toBe('ssh://host:2222/x.git');
    // The scp-like form loses its user as well.
    expect(remoteUrlShown('git@github.com:me/repo.git')).toBe('github.com:me/repo.git');
    expect(remoteUrlShown('me:pw@host:x.git')).toBe('host:x.git');
    // Without a user, and paths, as they are.
    for (const url of [
      'https://github.com/me/repo.git',
      'github.com:me/repo.git',
      '/srv/git/a@b:c.git',
      '../mirror',
      '',
    ]) {
      expect(remoteUrlShown(url), url).toBe(url);
    }
  });

  it('accepts branch names git accepts, never one that looks like an option', async () => {
    expect(await validBranchName('main')).toBe(true);
    expect(await validBranchName('feature/x')).toBe(true);
    expect(await validBranchName('-x')).toBe(false);
    expect(await validBranchName('a..b')).toBe(false);
    expect(await validBranchName('has space')).toBe(false);
  });

  it('clones a branch or the default one, and fails with the end of git output', async () => {
    const src = initRepo();
    git(src, 'checkout', '-q', '-b', 'trunk');
    const dest = join(tmpDir(), 'clone');
    await cloneRepo(src, dest, { timeoutMs: 60_000 });
    expect(await currentBranch(dest)).toBe('trunk');
    const other = join(tmpDir(), 'clone');
    await cloneRepo(src, other, { branch: 'main', timeoutMs: 60_000 });
    expect(await currentBranch(other)).toBe('main');
    const missing = join(tmpDir(), 'missing');
    const err = await cloneRepo(missing, join(tmpDir(), 'clone'), { timeoutMs: 60_000 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GitError);
    // Then git's own output, in whatever language git speaks here.
    const [first, ...output] = (err as GitError).message.split('\n');
    expect(first).toBe(`克隆 ${missing} 失败：`);
    expect(output.join('\n')).toContain(missing);
    await expect(
      cloneRepo('ext::sh -c true', join(tmpDir(), 'x'), { timeoutMs: 1000 }),
    ).rejects.toThrow('不支持的仓库地址');
  });

  it.skipIf(process.platform === 'win32')(
    'stops the programs git started with it when the clone runs out of time',
    async () => {
      const ssh = hangingSsh();
      try {
        const started = Date.now();
        const cloning = cloneRepo('ssh://example.invalid/repo.git', join(tmpDir(), 'clone'), {
          timeoutMs: 1500,
          graceMs: 200,
        }).catch((e: unknown) => e);
        await ssh.started();
        const err = await cloning;
        expect(Date.now() - started).toBeGreaterThanOrEqual(1450);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toMatch(
          /^克隆 ssh:\/\/example\.invalid\/repo\.git 超过 [\d.]+ 分钟，已停止：\n/,
        );
        expect((err as GitError).exitCode).toBeNull();
        // Settled only once git's whole group was gone: nothing writes any more.
        await ssh.expectGone();
      } finally {
        ssh.cleanup();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops the programs git started with it when the Master stops',
    async () => {
      const ssh = hangingSsh();
      try {
        const stopping = new AbortController();
        const cloning = cloneRepo('ssh://example.invalid/repo.git', join(tmpDir(), 'clone'), {
          timeoutMs: 60_000,
          graceMs: 200,
          signal: stopping.signal,
        }).catch((e: unknown) => e);
        await ssh.started();
        stopping.abort();
        const err = await cloning;
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toMatch(
          /^Master 正在停止，没有克隆完 ssh:\/\/example\.invalid\/repo\.git：\n/,
        );
        expect((err as GitError).exitCode).toBeNull();
        await ssh.expectGone();
      } finally {
        ssh.cleanup();
      }
      // Once it is stopping, no clone starts.
      const dir = join(tmpDir(), 'clone');
      await expect(
        cloneRepo('https://example.invalid/repo.git', dir, {
          timeoutMs: 60_000,
          signal: AbortSignal.abort(),
        }),
      ).rejects.toThrow('Master 正在停止，没有克隆 https://example.invalid/repo.git');
      expect(existsSync(dir)).toBe(false);
    },
  );

  it('tells a clone that ran out of time or was stopped from one that failed, whatever git did', () => {
    const exited = (code: number | null, signal: NodeJS.Signals | null = null): CloneOutcome => ({
      kind: 'exited',
      code,
      signal,
    });
    const url = 'https://example.com/repo.git';
    // Stopped by the timeout or the Master stopping: git died of the signal or exited on its
    // own after it.
    for (const outcome of [exited(null, 'SIGTERM'), exited(null, 'SIGKILL'), exited(128)]) {
      const err = cloneError(url, 'Receiving objects: 10%', outcome, 'timeout', 90_000);
      expect(err.message).toBe(`克隆 ${url} 超过 1.5 分钟，已停止：\nReceiving objects: 10%`);
      expect(err.exitCode).toBeNull();
      const stopped = cloneError(url, 'Receiving objects: 10%', outcome, 'abort', 90_000);
      expect(stopped.message).toBe(`Master 正在停止，没有克隆完 ${url}：\nReceiving objects: 10%`);
      expect(stopped.exitCode).toBeNull();
    }
    // git failed by itself: however long its output, only the last lines, and its exit code.
    const long = Array.from({ length: 50_000 }, (_, i) => `remote: line ${i}`).join('\n');
    const failed = cloneError(url, `${long}\nfatal: early EOF`, exited(128), null, 90_000);
    expect(failed.message).toBe(
      `克隆 ${url} 失败：\nremote: line 49996\nremote: line 49997\nremote: line 49998\nremote: line 49999\nfatal: early EOF`,
    );
    expect(failed.exitCode).toBe(128);
    // No output: why git ended, or why it did not start.
    expect(cloneError(url, '', exited(null, 'SIGKILL'), null, 90_000).message).toBe(
      `克隆 ${url} 失败：\ngit 被信号 SIGKILL 结束`,
    );
    expect(cloneError(url, '', exited(1), null, 90_000).message).toBe(
      `克隆 ${url} 失败：\ngit 退出码 1`,
    );
    const missing = cloneError(url, '', { kind: 'error', message: 'spawn git ENOENT' }, null, 1);
    expect(missing.message).toBe(`克隆 ${url} 失败：\nspawn git ENOENT`);
    expect(missing.exitCode).toBeNull();

    setLang('en');
    try {
      expect(cloneError(url, '', exited(null, 'SIGTERM'), 'timeout', 60_000).message).toBe(
        `Cloning ${url} took over 1 minute and was stopped:\ngit was ended by SIGTERM`,
      );
      expect(cloneError(url, 'x', exited(null, 'SIGTERM'), 'timeout', 90_000).message).toBe(
        `Cloning ${url} took over 1.5 minutes and was stopped:\nx`,
      );
      expect(cloneError(url, 'x', exited(null, 'SIGTERM'), 'abort', 90_000).message).toBe(
        `The Master is stopping; cloning ${url} was not finished:\nx`,
      );
      expect(cloneError(url, '', exited(2), null, 60_000).message).toBe(
        `Cloning ${url} failed:\ngit exit code 2`,
      );
    } finally {
      setLang('zh');
    }
  });

  it('makes a new repo with an empty first commit on the branch', async () => {
    const dir = tmpDir();
    await initEmptyRepo(dir, 'trunk');
    expect(await currentBranch(dir)).toBe('trunk');
    expect(git(dir, 'log', '--format=%B', 'trunk')).toBe(INITIAL_COMMIT_MESSAGE);
    expect(git(dir, 'ls-tree', '-r', '--name-only', 'trunk')).toBe('');
  });
});

/** A clone (main checked out, one commit) with an empty bare repo as its remote `origin`. */
function cloneWithRemote(): { clone: string; remote: string } {
  const clone = initRepo();
  const remote = tmpDir('ares1-remote-');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(clone, 'remote', 'add', 'origin', remote);
  return { clone, remote };
}

/** A second clone of `remote` commits `file` on `branch` and pushes it; returns the commit. */
function pushFromElsewhere(remote: string, file: string, branch = 'main'): string {
  const other = tmpDir('ares1-other-');
  git(other, 'init', '-q', '-b', branch);
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'user.name', 'Other');
  git(other, 'remote', 'add', 'origin', remote);
  if (git(other, 'ls-remote', 'origin', `refs/heads/${branch}`) !== '') {
    git(other, 'pull', '-q', 'origin', branch);
  }
  writeFile(join(other, file), `${file}\n`);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', file);
  git(other, 'push', '-q', 'origin', branch);
  return git(other, 'rev-parse', 'HEAD');
}

/** Commit `file` on the clone's checked-out branch; returns the commit. */
function commitFile(clone: string, file: string): string {
  writeFile(join(clone, file), `${file}\n`);
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', file);
  return git(clone, 'rev-parse', 'HEAD');
}

/**
 * Makes git's ssh one that records its arguments and the variables that keep git from asking
 * anything, then fails as ssh does when no key is accepted; `GIT_SSH_COMMAND` is set to it until
 * `restore`, unless `via.config` is a repo, whose core.sshCommand it becomes instead (with no
 * GIT_SSH_COMMAND), with an option of its own, or `via.gitSsh` is set, and it becomes `GIT_SSH`
 * (with no GIT_SSH_COMMAND).
 */
function recordingSsh(via: { config?: string; gitSsh?: boolean } = {}) {
  const dir = tmpDir('ares1-ssh-');
  const ssh = join(dir, 'ssh');
  writeFile(
    ssh,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "${dir}/args"`,
      `echo "GIT_TERMINAL_PROMPT=$GIT_TERMINAL_PROMPT GCM_INTERACTIVE=$GCM_INTERACTIVE" > "${dir}/env"`,
      "echo 'git@example.invalid: Permission denied (publickey).' >&2",
      "echo 'see https://me:s3cret@example.invalid/help' >&2",
      'exit 255',
      '',
    ].join('\n'),
  );
  chmodSync(ssh, 0o755);
  const saved = { command: process.env.GIT_SSH_COMMAND, program: process.env.GIT_SSH };
  if (via.config) {
    delete process.env.GIT_SSH_COMMAND;
    git(via.config, 'config', 'core.sshCommand', `${ssh} -o Marker=yes`);
  } else if (via.gitSsh) {
    delete process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH = ssh;
  } else {
    process.env.GIT_SSH_COMMAND = ssh;
  }
  return {
    args: () => readFileSync(join(dir, 'args'), 'utf8').trimEnd().split('\n'),
    env: () => readFileSync(join(dir, 'env'), 'utf8').trim(),
    restore() {
      if (saved.command === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved.command;
      if (saved.program === undefined) delete process.env.GIT_SSH;
      else process.env.GIT_SSH = saved.program;
    },
  };
}

describe('fetching from and pushing to a git remote', () => {
  it('fetches the branch into FETCH_HEAD only, and returns null when the remote has none', async () => {
    const { clone, remote } = cloneWithRemote();
    expect(await fetchRemoteBranch(clone, 'origin', 'main')).toBeNull();

    git(clone, 'push', '-q', 'origin', 'main');
    const local = git(clone, 'rev-parse', 'main');
    const theirs = pushFromElsewhere(remote, 'b.txt');
    expect(await fetchRemoteBranch(clone, 'origin', 'main')).toBe(theirs);
    // The commit is there, and no ref moved: neither the branch nor its remote-tracking one.
    expect(git(clone, 'cat-file', '-t', theirs)).toBe('commit');
    expect(git(clone, 'rev-parse', 'main')).toBe(local);
    expect(git(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(local);
    expect(git(clone, 'tag')).toBe('');

    // Only the branch itself counts, not one whose name merely ends the same.
    pushFromElsewhere(remote, 'c.txt', 'x/refs/heads/trunk');
    expect(await fetchRemoteBranch(clone, 'origin', 'trunk')).toBeNull();
  });

  it('pushes the branch, creating it on the remote and then fast-forwarding it, never forced', async () => {
    const { clone, remote } = cloneWithRemote();
    await pushRemoteBranch(clone, 'origin', 'main');
    expect(git(remote, 'rev-parse', 'main')).toBe(git(clone, 'rev-parse', 'main'));
    const next = commitFile(clone, 'b.txt');
    await pushRemoteBranch(clone, 'origin', 'main');
    expect(git(remote, 'rev-parse', 'main')).toBe(next);

    // The remote moved on: refused, and the remote keeps its commit.
    const theirs = pushFromElsewhere(remote, 'c.txt');
    commitFile(clone, 'd.txt');
    const err = await pushRemoteBranch(clone, 'origin', 'main').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/^推送 main 到远端 origin 失败：\S/);
    expect((err as GitError).exitCode).not.toBeNull();
    expect(git(remote, 'rev-parse', 'main')).toBe(theirs);
  });

  it('sets the remote-tracking branch', async () => {
    const { clone } = cloneWithRemote();
    const head = git(clone, 'rev-parse', 'main');
    await setRemoteTracking(clone, 'origin', 'main', head);
    expect(git(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
    await expect(setRemoteTracking(clone, '-x', 'main', head)).rejects.toThrow(GitError);
  });

  it('fails on a remote that is missing, no remote of the clone, or no valid name', async () => {
    const { clone } = cloneWithRemote();
    // A directory of the clone named like the remote is not taken for it.
    const lookalike = join(clone, 'upstream');
    git(clone, 'init', '-q', '--bare', '-b', 'main', lookalike);
    git(clone, 'push', '-q', lookalike, 'main');
    await expect(fetchRemoteBranch(clone, 'upstream', 'main')).rejects.toThrow(
      '从远端 upstream 拉取 main 失败：仓库没有名为 upstream 的远端',
    );
    await expect(pushRemoteBranch(clone, 'upstream', 'main')).rejects.toThrow(
      '推送 main 到远端 upstream 失败：仓库没有名为 upstream 的远端',
    );
    for (const name of ['-o', 'a/b', '']) {
      await expect(fetchRemoteBranch(clone, name, 'main')).rejects.toThrow(
        `从远端 ${name} 拉取 main 失败：远端名`,
      );
      await expect(pushRemoteBranch(clone, name, 'main')).rejects.toThrow(
        `推送 main 到远端 ${name} 失败：远端名`,
      );
    }

    // Its address leads nowhere: git's own words, in whatever language it speaks here.
    const gone = join(tmpDir(), 'gone.git');
    git(clone, 'remote', 'add', 'gone', gone);
    const fetched = await fetchRemoteBranch(clone, 'gone', 'main').catch((e: unknown) => e);
    expect(fetched).toBeInstanceOf(GitError);
    expect((fetched as GitError).message).toMatch(/^从远端 gone 拉取 main 失败：\S/);
    expect((fetched as GitError).message).toContain(gone);
    expect((fetched as GitError).exitCode).not.toBeNull();
    const pushed = await pushRemoteBranch(clone, 'gone', 'main').catch((e: unknown) => e);
    expect(pushed).toBeInstanceOf(GitError);
    expect((pushed as GitError).message).toMatch(/^推送 main 到远端 gone 失败：\S/);

    setLang('en');
    try {
      await expect(fetchRemoteBranch(clone, 'upstream', 'main')).rejects.toThrow(
        'Fetching main from the remote upstream failed: the repo has no remote named upstream',
      );
      const err = await pushRemoteBranch(clone, 'upstream', 'main').catch((e: unknown) => e);
      expect((err as GitError).message).toBe(
        'Pushing main to the remote upstream failed: the repo has no remote named upstream',
      );
    } finally {
      setLang('zh');
    }
  });

  it.skipIf(process.platform === 'win32')(
    'never waits for a password: ssh in batch mode, no prompt on the terminal',
    async () => {
      const { clone } = cloneWithRemote();
      git(clone, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/repo.git');
      const ssh = recordingSsh();
      try {
        const started = Date.now();
        const err = await fetchRemoteBranch(clone, 'origin', 'main').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toMatch(/^从远端 origin 拉取 main 失败：/);
        expect((err as GitError).message).toContain('Permission denied');
        // What git wrote is shown without the credentials of the addresses in it.
        expect((err as GitError).message).toContain('see https://example.invalid/help');
        expect((err as GitError).message).not.toContain('s3cret');
        expect((err as GitError).stderr).not.toContain('s3cret');
        expect(Date.now() - started).toBeLessThan(10_000);
        const args = ssh.args();
        expect(args[args.indexOf('BatchMode=yes') - 1]).toBe('-o');
        expect(args).toContain('git@example.invalid');
        expect(ssh.env()).toBe('GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never');

        await expect(pushRemoteBranch(clone, 'origin', 'main')).rejects.toThrow(
          /^推送 main 到远端 origin 失败：[\s\S]*Permission denied/,
        );
        expect(ssh.args()).toContain('BatchMode=yes');
      } finally {
        ssh.restore();
      }

      // The repo's own ssh command keeps its options, batch mode after them.
      const configured = recordingSsh({ config: clone });
      try {
        await expect(pushRemoteBranch(clone, 'origin', 'main')).rejects.toThrow(GitError);
        const args = configured.args();
        expect(args.indexOf('Marker=yes')).toBeGreaterThanOrEqual(0);
        expect(args.indexOf('BatchMode=yes')).toBeGreaterThan(args.indexOf('Marker=yes'));
        expect(configured.env()).toBe('GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never');
      } finally {
        configured.restore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    "runs a GIT_SSH program as it is, without ssh's batch mode option it may not take",
    async () => {
      const { clone } = cloneWithRemote();
      git(clone, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/repo.git');
      // A blank GIT_SSH_COMMAND must not win over GIT_SSH either.
      const ssh = recordingSsh({ gitSsh: true });
      process.env.GIT_SSH_COMMAND = ' ';
      try {
        const err = await fetchRemoteBranch(clone, 'origin', 'main').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toContain('Permission denied');
        const args = ssh.args();
        expect(args).toContain('git@example.invalid');
        expect(args).not.toContain('BatchMode=yes');
        // Nothing prompts on the terminal or in a window all the same.
        expect(ssh.env()).toBe('GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never');

        await expect(pushRemoteBranch(clone, 'origin', 'main')).rejects.toThrow(GitError);
        expect(ssh.args()).not.toContain('BatchMode=yes');
      } finally {
        ssh.restore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops git with the programs it started when the remote does not answer in time',
    async () => {
      const { clone } = cloneWithRemote();
      git(clone, 'remote', 'set-url', 'origin', 'ssh://example.invalid/repo.git');
      const ssh = hangingSsh();
      try {
        const started = Date.now();
        // Room enough for git to start the fake ssh before its time is up, even on a machine
        // busy with the rest of the tests: stopped before, there would be no ssh to see reaped.
        const fetching = fetchRemoteBranch(clone, 'origin', 'main', {
          timeoutMs: 2500,
          graceMs: 200,
        }).catch((e: unknown) => e);
        await ssh.started();
        const err = await fetching;
        expect(Date.now() - started).toBeGreaterThanOrEqual(2450);
        expect(err).toBeInstanceOf(GitError);
        expect((err as GitError).message).toBe('从远端 origin 拉取 main 失败：超时（2.5 秒）');
        expect((err as GitError).exitCode).toBeNull();
        await ssh.expectGone();
      } finally {
        ssh.cleanup();
      }

      setLang('en');
      const again = hangingSsh();
      try {
        const pushing = pushRemoteBranch(clone, 'origin', 'main', {
          timeoutMs: 3000,
          graceMs: 200,
        }).catch((e: unknown) => e);
        await again.started();
        const err = await pushing;
        expect((err as GitError).message).toBe(
          'Pushing main to the remote origin failed: timed out after 3 seconds',
        );
        expect((err as GitError).message).not.toMatch(/[一-鿿]/);
        await again.expectGone();
      } finally {
        again.cleanup();
        setLang('zh');
      }
    },
  );
});
