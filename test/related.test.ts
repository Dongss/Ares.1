import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { relatedSnapshotName } from '../src/config/flow.js';
import { setLang } from '../src/i18n.js';
import {
  exportSnapshot,
  removeSnapshotDir,
  type SyncedSnapshot,
  snapshotReadme,
  syncRelatedSnapshots,
} from '../src/workspace/related.js';
import { git, initRepo, tmpDir, writeFile } from './helpers.js';

/** A repo on main with a committed file in a subdirectory, an uncommitted change and an untracked file. */
function relatedRepo(): { path: string; commit: string } {
  const path = initRepo();
  writeFile(join(path, 'api', 'routes.ts'), 'export const routes = ["/users"];\n');
  writeFile(join(path, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n');
  git(path, 'add', '-A');
  git(path, 'update-index', '--chmod=+x', 'bin/run.sh');
  git(path, 'commit', '-q', '-m', 'api');
  // Neither of these is committed, so neither is in a snapshot.
  writeFileSync(join(path, 'README.md'), '# changed, not committed\n');
  writeFileSync(join(path, '.env'), 'SECRET=hunter2\n');
  return { path, commit: git(path, 'rev-parse', 'HEAD') };
}

/** Every path under `dir` (files and directories), relative to it, sorted. */
function listTree(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((p) => p.split('\\').join('/'))
    .sort();
}

function writable(path: string): boolean {
  return (statSync(path).mode & 0o222) !== 0;
}

function snapshotOf(synced: SyncedSnapshot[], repoId: string) {
  const found = synced.find((s) => s.repoId === repoId);
  if (!found || found.error !== undefined) throw new Error(`no snapshot of ${repoId}`);
  return found;
}

/** The Run directories of snapshots the test made, removed after it: read-only, rm would fail. */
let runDirs: string[] = [];

/** A Run's directory of snapshots, not made yet, removed after the test. */
function newRunDir(): string {
  const dir = join(tmpDir(), 'run-x');
  runDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setLang('zh');
  for (const dir of runDirs) await removeSnapshotDir(dir);
  runDirs = [];
});

describe('exportSnapshot', () => {
  it('exports the committed files only, read-only', async () => {
    const repo = relatedRepo();
    const dest = join(newRunDir(), 'a-snap');
    await exportSnapshot({ repoPath: repo.path, commit: repo.commit, dest });
    expect(listTree(dest)).toEqual(['README.md', 'api', 'api/routes.ts', 'bin', 'bin/run.sh']);
    // The committed content, not the uncommitted change; the untracked file is not there.
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toBe('# test\n');
    expect(readFileSync(join(dest, 'api', 'routes.ts'), 'utf8')).toContain('/users');
    expect(existsSync(join(dest, '.env'))).toBe(false);
    // Nothing can be written: no file, no directory, the snapshot itself neither.
    for (const p of [
      dest,
      join(dest, 'api'),
      join(dest, 'api', 'routes.ts'),
      join(dest, 'README.md'),
    ]) {
      expect(writable(p)).toBe(false);
    }
    expect(() => writeFileSync(join(dest, 'api', 'routes.ts'), 'changed')).toThrow();
    expect(() => writeFileSync(join(dest, 'new.txt'), 'new')).toThrow();
    // An executable stays executable.
    expect(statSync(join(dest, 'bin', 'run.sh')).mode & 0o100).not.toBe(0);
    // Nothing of the export is left beside it.
    expect(readdirSync(join(dest, '..'))).toEqual(['a-snap']);
    await removeSnapshotDir(dest);
  });

  it('fails on a bad commit, leaving nothing behind', async () => {
    const repo = relatedRepo();
    const runDir = newRunDir();
    const missing = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    await expect(
      exportSnapshot({ repoPath: repo.path, commit: missing, dest: join(runDir, 'a-deadbeef') }),
    ).rejects.toThrow(/deadbeefdead/);
    expect(readdirSync(runDir)).toEqual([]);
    // Not a commit id at all: refused before git sees it as an option.
    await expect(
      exportSnapshot({ repoPath: repo.path, commit: '--help', dest: join(runDir, 'a-help') }),
    ).rejects.toThrow();
    expect(readdirSync(runDir)).toEqual([]);
  });

  it('says why in English', async () => {
    setLang('en');
    const repo = relatedRepo();
    const runDir = newRunDir();
    const missing = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const err = await exportSnapshot({
      repoPath: repo.path,
      commit: missing,
      dest: join(runDir, 'a-deadbeef'),
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toMatch(/^Exporting the snapshot of commit deadbeefdead failed: git archive: /);
    // git's own words follow the machine's locale; the Master's are in English.
    expect(message.split('git archive:')[0]).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('stops when the signal aborts, leaving nothing behind', async () => {
    const repo = relatedRepo();
    const runDir = newRunDir();
    const controller = new AbortController();
    controller.abort();
    await expect(
      exportSnapshot({
        repoPath: repo.path,
        commit: repo.commit,
        dest: join(runDir, 'a-snap'),
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(readdirSync(runDir)).toEqual([]);
  });
});

describe('removeSnapshotDir', () => {
  it('removes a read-only snapshot, and nothing there is fine', async () => {
    const repo = relatedRepo();
    const runDir = newRunDir();
    await exportSnapshot({ repoPath: repo.path, commit: repo.commit, dest: join(runDir, 'a') });
    await exportSnapshot({ repoPath: repo.path, commit: repo.commit, dest: join(runDir, 'b') });
    await removeSnapshotDir(join(runDir, 'a'));
    expect(readdirSync(runDir)).toEqual(['b']);
    // The whole directory of a Run's snapshots goes too.
    await removeSnapshotDir(runDir);
    expect(existsSync(runDir)).toBe(false);
    await removeSnapshotDir(runDir);
    await removeSnapshotDir(join(tmpDir(), 'never-made'));
  });
});

describe('syncRelatedSnapshots', () => {
  it('reuses a snapshot while the commit stays and replaces it once the commit moves', async () => {
    const repo = relatedRepo();
    const runDir = newRunDir();
    const wanted = (commit: string) => [
      { repoId: 'repo-a', name: 'a', repoPath: repo.path, commit },
    ];

    const first = await syncRelatedSnapshots(runDir, wanted(repo.commit));
    const snap = snapshotOf(first, 'repo-a');
    expect(snap).toEqual({
      repoId: 'repo-a',
      name: 'a',
      commit: repo.commit,
      path: join(runDir, relatedSnapshotName('a', repo.commit)),
      reused: false,
    });
    expect(readFileSync(join(snap.path, 'api', 'routes.ts'), 'utf8')).toContain('/users');
    const before = statSync(join(snap.path, 'api', 'routes.ts'));

    // The same commit: the same snapshot, not written again.
    const second = await syncRelatedSnapshots(runDir, wanted(repo.commit));
    const again = snapshotOf(second, 'repo-a');
    expect(again).toMatchObject({ path: snap.path, reused: true });
    const after = statSync(join(again.path, 'api', 'routes.ts'));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    // The target branch moved on: a new snapshot, and the old one is gone.
    git(repo.path, 'checkout', '-q', '--', 'README.md');
    writeFile(join(repo.path, 'api', 'routes.ts'), 'export const routes = ["/users", "/teams"];\n');
    git(repo.path, 'commit', '-q', '-am', 'teams');
    const moved = git(repo.path, 'rev-parse', 'HEAD');
    const third = await syncRelatedSnapshots(runDir, wanted(moved));
    const fresh = snapshotOf(third, 'repo-a');
    expect(fresh).toMatchObject({ commit: moved, reused: false });
    expect(fresh.path).not.toBe(snap.path);
    expect(readFileSync(join(fresh.path, 'api', 'routes.ts'), 'utf8')).toContain('/teams');
    expect(readdirSync(runDir)).toEqual([relatedSnapshotName('a', moved)]);
  });

  it('removes the snapshots of repos no longer wanted and what exports left behind', async () => {
    const a = relatedRepo();
    const b = relatedRepo();
    const runDir = newRunDir();
    const both = [
      { repoId: 'repo-a', name: 'a', repoPath: a.path, commit: a.commit },
      { repoId: 'repo-b', name: 'b', repoPath: b.path, commit: b.commit },
    ];
    const synced = await syncRelatedSnapshots(runDir, both);
    expect(synced.map((s) => s.repoId)).toEqual(['repo-a', 'repo-b']);
    expect(readdirSync(runDir).sort()).toEqual(
      [relatedSnapshotName('a', a.commit), relatedSnapshotName('b', b.commit)].sort(),
    );
    // An export a Master stopped in the middle of.
    mkdirSync(join(runDir, `.partial-${relatedSnapshotName('a', a.commit)}-0badf00d`, 'api'), {
      recursive: true,
    });

    const onlyA = await syncRelatedSnapshots(runDir, both.slice(0, 1));
    expect(snapshotOf(onlyA, 'repo-a').reused).toBe(true);
    expect(readdirSync(runDir)).toEqual([relatedSnapshotName('a', a.commit)]);

    // None wanted: nothing left in the directory.
    expect(await syncRelatedSnapshots(runDir, [])).toEqual([]);
    expect(readdirSync(runDir)).toEqual([]);
  });

  it('gives the error of a repo that could not be exported and goes on with the others', async () => {
    const a = relatedRepo();
    const b = relatedRepo();
    const runDir = newRunDir();
    const synced = await syncRelatedSnapshots(runDir, [
      { repoId: 'repo-a', name: 'a', repoPath: a.path, commit: 'deadbeefdeadbeefdeadbeef' },
      { repoId: 'repo-b', name: 'b', repoPath: b.path, commit: b.commit },
    ]);
    const [failed, ok] = synced;
    expect(failed).toMatchObject({ repoId: 'repo-a', name: 'a' });
    expect(failed?.error).toMatch(/deadbeefdead/);
    expect(failed && 'path' in failed).toBe(false);
    expect(ok).toMatchObject({ repoId: 'repo-b', reused: false });
    expect(ok?.error).toBeUndefined();
    expect(readdirSync(runDir)).toEqual([relatedSnapshotName('b', b.commit)]);
  });
});

describe('snapshotReadme', () => {
  /** A directory with these files at its root. */
  const dirWith = (...names: string[]) => {
    const dir = tmpDir();
    for (const name of names) writeFile(join(dir, name), '# x\n');
    return dir;
  };

  it('finds README.md first, then another case or extension, the first by name', async () => {
    let dir = dirWith('README.rst', 'README.md', 'readme.txt');
    expect(await snapshotReadme(dir)).toBe(join(dir, 'README.md'));
    // A file system may not tell README.md from readme.md: one directory each.
    dir = dirWith('README.rst', 'Readme.md');
    expect(await snapshotReadme(dir)).toBe(join(dir, 'Readme.md'));
    dir = dirWith('README.rst', 'README');
    expect(await snapshotReadme(dir)).toBe(join(dir, 'README'));
    dir = dirWith('readme.zh-CN.md');
    expect(await snapshotReadme(dir)).toBe(join(dir, 'readme.zh-CN.md'));
  });

  it('finds none without a README file at the root', async () => {
    // Not a README by name, nor in a subdirectory.
    const dir = dirWith('READMEFIRST.txt', 'readme-old.md', join('docs', 'README.md'));
    expect(await snapshotReadme(dir)).toBeNull();
    // A directory of that name, and a symlink, which may lead outside the snapshot.
    mkdirSync(join(dir, 'README'));
    symlinkSync(join(dir, 'docs', 'README.md'), join(dir, 'README.md'));
    expect(await snapshotReadme(dir)).toBeNull();
    expect(await snapshotReadme(join(dir, 'never-made'))).toBeNull();
  });

  it('reads a read-only snapshot', async () => {
    const repo = relatedRepo();
    const dest = join(newRunDir(), 'a-snap');
    await exportSnapshot({ repoPath: repo.path, commit: repo.commit, dest });
    expect(await snapshotReadme(dest)).toBe(join(dest, 'README.md'));
  });
});
