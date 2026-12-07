import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { makeRunTmpDir, RUN_TMP_PREFIX, removeRunTmpDir } from './global-setup.js';
import { tmpDir } from './helpers.js';

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep);
}

describe('the test run temporary directory', () => {
  it('is TMPDIR of the workers, of tmpDir() and of the processes the tests start', () => {
    const dir = inject('runTmpDir');
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(dir.split(sep).pop()?.startsWith(RUN_TMP_PREFIX)).toBe(true);
    expect(within(tmpdir(), dir), tmpdir()).toBe(true);
    const made = tmpDir();
    expect(within(made, dir), made).toBe(true);
    const child = execFileSync('/bin/sh', ['-c', 'printf %s "$TMPDIR"'], { encoding: 'utf8' });
    expect(within(child, dir), child).toBe(true);
  });
});

describe('makeRunTmpDir', () => {
  const saved = process.env.TMPDIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });

  it('makes the directory in the root and points TMPDIR at it; teardown puts TMPDIR back and removes it', () => {
    const root = tmpDir();
    process.env.TMPDIR = '/somewhere/else';
    const { dir, teardown } = makeRunTmpDir(root);
    expect(dirname(dir)).toBe(root);
    expect(dir.slice(root.length + 1).startsWith(RUN_TMP_PREFIX)).toBe(true);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(process.env.TMPDIR).toBe(dir);
    expect(tmpdir()).toBe(dir);
    // What the tests leave in it goes with it.
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'b', 'file'), 'x');
    teardown();
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(process.env.TMPDIR).toBe('/somewhere/else');
  });

  it('unsets TMPDIR again when it was not set', () => {
    const root = tmpDir();
    delete process.env.TMPDIR;
    const { dir, teardown } = makeRunTmpDir(root);
    expect(process.env.TMPDIR).toBe(dir);
    teardown();
    expect(existsSync(dir)).toBe(false);
    expect('TMPDIR' in process.env).toBe(false);
  });

  it('does not mind a directory already gone', () => {
    const root = tmpDir();
    removeRunTmpDir(join(root, `${RUN_TMP_PREFIX}gone`), root);
    expect(process.env.TMPDIR).toBe(root);
    expect(readdirSync(root)).toEqual([]);
  });
});
