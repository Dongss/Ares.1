// vitest's global setup: each test run gets a temporary directory of its own, which TMPDIR points
// at for the run, and which is removed, whatever is in it, once the run is over (failed tests
// too). The workers start after the setup and inherit TMPDIR, and so do the processes the tests
// start (git, the CLI's Master, agents' and commands' scripts), so whatever they leave in the
// temporary directory goes with it instead of piling up in the system's.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The temporary directory of this test run, TMPDIR of its workers and their processes. */
    runTmpDir: string;
  }
}

/** The start of the name of a test run's temporary directory. */
export const RUN_TMP_PREFIX = 'ares1-test-run-';

/** A test run's temporary directory, and what puts things back as they were and removes it. */
export interface RunTmpDir {
  dir: string;
  teardown: () => void;
}

/**
 * Makes a test run's temporary directory in `root` (the system's temporary directory by
 * default) and points TMPDIR at it. Kept short, as a unix socket's path may be only so long
 * (104 bytes on macOS) and processes put theirs in the temporary directory.
 */
export function makeRunTmpDir(root: string = tmpdir()): RunTmpDir {
  const dir = mkdtempSync(join(root, RUN_TMP_PREFIX));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  return { dir, teardown: () => removeRunTmpDir(dir, previous) };
}

/**
 * Points TMPDIR back at `previous` (unsets it when it was not set) and removes `dir` with all it
 * holds. A process a test started may still be writing into it as it goes, hence the retries.
 */
export function removeRunTmpDir(dir: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previous;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export default function setup(project: TestProject): () => void {
  const { dir, teardown } = makeRunTmpDir();
  project.provide('runTmpDir', dir);
  return teardown;
}
