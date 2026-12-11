import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake.js';
import type { StartInput } from '../src/adapters/types.js';
import { tmpDir } from './helpers.js';

/** A start of the fake, logging into a directory of its own. */
function input(extra: Partial<StartInput> = {}): StartInput {
  return {
    workdir: tmpDir('ares1-fake-work-'),
    prompt: 'do it',
    model: 'fake-model',
    permission: 'full',
    timeoutMs: 1000,
    extraArgs: [],
    env: {},
    logPath: join(tmpDir('ares1-fake-logs-'), 'a.jsonl'),
    ...extra,
  };
}

/** The start line of a fake run's log. */
function startLine(logPath: string): Record<string, unknown> {
  const [first] = readFileSync(logPath, 'utf8').trim().split('\n');
  return JSON.parse(first ?? '{}');
}

describe('FakeAdapter', () => {
  it('records the directories outside the workdir in its start line, and hands them to the script', async () => {
    const addDirs = ['/data/related/r1/api-0123456789ab', '/data/related/r1/lib-ba9876543210'];
    let seen: readonly string[] | undefined;
    const fake = new FakeAdapter(({ input }) => {
      seen = input.addDirs;
      return {};
    });
    const start = input({ addDirs });
    await fake.start(start).result;
    expect(startLine(start.logPath)).toMatchObject({ type: 'start', prompt: 'do it', addDirs });
    expect(seen).toEqual(addDirs);
    expect(fake.calls[0]?.addDirs).toEqual(addDirs);
  });

  it('writes the start line as before without them', async () => {
    const fake = new FakeAdapter(() => ({}));
    for (const addDirs of [undefined, []]) {
      const start = input({ addDirs });
      await fake.start(start).result;
      const line = startLine(start.logPath);
      expect(Object.keys(line).sort()).toEqual(['prompt', 'sessionId', 'type']);
    }
  });
});
