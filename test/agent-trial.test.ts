import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAdapter, type FakeOutcome, type FakeScript } from '../src/adapters/fake.js';
import { AGENT_GH_TOKEN, AGENT_GITLAB_TOKEN } from '../src/adapters/process.js';
import {
  AGENT_TRIAL_DIR_PREFIX,
  AGENT_TRIAL_MESSAGE_MAX,
  AgentTrials,
} from '../src/adapters/trial.js';
import type { AgentAdapter, StartInput } from '../src/adapters/types.js';
import type { AgentTrialResult, CliInfo } from '../src/api/types.js';
import { AGENT_TRIAL_TIMEOUT_MS } from '../src/config/flow.js';
import { homePaths, initHome, loadConfig } from '../src/config/load.js';
import { writeRepoEnv } from '../src/config/repo-env.js';
import { SECRET_MASK } from '../src/github/redact.js';
import { setLang } from '../src/i18n.js';
import { ConflictError, NotFoundError, Store } from '../src/store/store.js';
import { tmpDir, waitFor, writeFile } from './helpers.js';

const AGENTS_YAML = `
agents:
  coder:
    cli: fake
    model: coder
    effort: high
    permission: full
    timeout_minutes: 60
    args: ['--verbose']
  priced:
    cli: fake
    model: priced
    price: { input: 3, output: 15 }
  other:
    cli: fake2
    model: other
  plain:
    cli: plain
    model: plain
  off:
    cli: fake
    model: off
    enabled: false
  broken:
    cli: nope
    model: broken
`;

let stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
  setLang('zh');
  vi.unstubAllEnvs();
});

/** A manual release for a fake script that waits. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * Trials over a temporary home with the agents of AGENTS_YAML: `fake` and `fake2` FakeAdapters
 * (read-only) running `scripts` by model, `plain` one that cannot run read-only. Their temporary
 * directories go under `tmpRoot`.
 */
function setup(opts: { clis?: CliInfo[]; scripts?: Record<string, FakeScript> } = {}) {
  const home = tmpDir('ares1-agent-trial-home-');
  const paths = homePaths(home);
  writeFile(paths.agentsFile, AGENTS_YAML);
  initHome(paths);
  const config = loadConfig(paths, ['fake', 'fake2', 'plain'], ['fake', 'fake2']);
  const store = new Store(paths.dbFile);
  stores.push(store);
  const scripts: Record<string, FakeScript> = opts.scripts ?? {};
  const dispatch: FakeScript = (ctx) => {
    const script = scripts[ctx.input.model];
    return script ? script(ctx) : { finalMessage: '{"ok": true}', structured: { ok: true } };
  };
  const fake = new FakeAdapter(dispatch);
  const fake2 = new FakeAdapter(dispatch, 'fake2');
  const plainCalls: StartInput[] = [];
  const plain: AgentAdapter = {
    cli: 'plain',
    start: (input) => {
      plainCalls.push(input);
      return fake.start(input);
    },
  };
  let clock = 1_000;
  const tmpRoot = tmpDir('ares1-agent-trial-root-');
  const trials = new AgentTrials({
    store,
    paths,
    config: () => config,
    adapters: new Map<string, AgentAdapter>([
      ['fake', fake],
      ['fake2', fake2],
      ['plain', plain],
    ]),
    clis: () => opts.clis ?? [],
    now: () => clock,
    tmpRoot,
  });
  return {
    home,
    paths,
    store,
    fake,
    fake2,
    plainCalls,
    scripts,
    tmpRoot,
    trials,
    /** Moves the trials' clock on by `ms`. */
    tick: (ms: number) => {
      clock += ms;
    },
    /** The data of the `agent.trialed` events, oldest first. */
    events: (): Record<string, unknown>[] =>
      store
        .listEventsOfType('agent.trialed', '1970-01-01T00:00:00.000Z')
        .map((e) => ({ runId: e.runId, ...(e.data as Record<string, unknown>) })),
  };
}

/** Trials agent `agentId` once with its script returning `outcome`. */
async function tryWith(
  outcome: FakeOutcome,
  agentId = 'coder',
): Promise<{ result: AgentTrialResult; t: ReturnType<typeof setup> }> {
  const t = setup();
  t.scripts[agentId === 'priced' ? 'priced' : 'coder'] = () => outcome;
  const result = await t.trials.run(agentId);
  return { result, t };
}

const missingCli = (over: Partial<CliInfo> = {}): CliInfo => ({
  cli: 'fake',
  readOnly: true,
  bin: 'fake-cli-bin',
  found: false,
  path: null,
  version: null,
  problem: 'not_found',
  checkedAt: '2026-12-07T00:00:00.000Z',
  checking: false,
  ...over,
});

describe('AgentTrials.run', () => {
  it('succeeds with the time, the cost the CLI reported and the model it said it used', async () => {
    const t = setup();
    t.scripts.coder = (ctx) => {
      ctx.input.onEvent?.({ type: 'model', model: 'coder-full-id' });
      t.tick(2_500);
      return { finalMessage: '{"ok": true}', structured: { ok: true }, costUsd: 0.12 };
    };
    const result = await t.trials.run('coder');
    expect(result).toEqual({ ok: true, durationMs: 2_500, costUsd: 0.12, model: 'coder-full-id' });
    expect(t.events()).toEqual([
      { runId: null, agent: 'coder', ok: true, kind: null, costUsd: 0.12, durationMs: 2_500 },
    ]);
  });

  it('estimates the cost from the price when the CLI reports none, and keeps the model', async () => {
    const { result, t } = await tryWith(
      { structured: { ok: true }, usage: { inputTokens: 1_000, outputTokens: 2_000 } },
      'priced',
    );
    expect(result.ok).toBe(true);
    expect(result.costUsd).toBeCloseTo((1_000 * 3 + 2_000 * 15) / 1_000_000);
    expect(result.model).toBe('priced');
    expect(t.events()[0]?.costUsd).toBeCloseTo(0.033);
  });

  it('leaves the cost out when neither the CLI nor a price tells it', async () => {
    const { result, t } = await tryWith({
      structured: { ok: true },
      usage: { inputTokens: 1_000, outputTokens: 2_000 },
    });
    expect(result.ok).toBe(true);
    expect('costUsd' in result).toBe(false);
    expect(t.events()[0]).toMatchObject({ agent: 'coder', ok: true, costUsd: null });
  });

  it('passes the tiny task to the adapter: read-only, safe, the trial timeout, the agent settings', async () => {
    const t = setup();
    await t.trials.run('coder');
    const input = t.fake.calls[0];
    expect(input).toBeDefined();
    if (!input) return;
    expect(input.timeoutMs).toBe(AGENT_TRIAL_TIMEOUT_MS);
    // Not the agent's `permission: full` nor its `timeout_minutes`.
    expect(input.permission).toBe('safe');
    expect(input.readOnly).toBe(true);
    expect(input.model).toBe('coder');
    expect(input.effort).toBe('high');
    expect(input.extraArgs).toEqual(['--verbose']);
    expect(input.resumeSessionId).toBeUndefined();
    expect(input.outputSchema).toEqual({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    });
    expect(input.prompt).toContain('{"ok": true}');
    expect(input.prompt).toContain('不要读写任何文件');
  });

  it('runs a CLI that cannot be read-only with safe permission only', async () => {
    const t = setup();
    const result = await t.trials.run('plain');
    expect(result.ok).toBe(true);
    expect(t.plainCalls).toHaveLength(1);
    expect(t.plainCalls[0]?.readOnly).toBeUndefined();
    expect(t.plainCalls[0]?.permission).toBe('safe');
  });

  it('asks in English when the Master speaks English', async () => {
    setLang('en');
    const t = setup();
    t.scripts.coder = () => ({ status: 'failed', error: '' });
    const result = await t.trials.run('coder');
    const prompt = t.fake.calls[0]?.prompt ?? '';
    expect(prompt).toContain('{"ok": true}');
    expect(prompt).toContain('Do not read or write any files');
    expect(prompt).not.toMatch(/[一-鿿]/);
    expect(result.message).toBeDefined();
    expect(result.message).not.toMatch(/[一-鿿]/);
  });

  it('gives the CLI no code host credentials and no repo variables, nor a bin dir', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_real_token_of_the_master');
    vi.stubEnv('GH_TOKEN', 'gho_real_token_of_the_master');
    vi.stubEnv('GITLAB_TOKEN', 'glpat-real-token-of-the-master');
    const t = setup();
    const repo = t.store.createRepo({
      name: 'demo',
      path: '/tmp/demo',
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    writeRepoEnv(t.paths, repo.id, { DEMO_SECRET: 'demo-secret-value-1234' });
    await t.trials.run('coder');
    const env = t.fake.calls[0]?.env ?? {};
    expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GITLAB_TOKEN).toBe(AGENT_GITLAB_TOKEN);
    expect(env.GH_CONFIG_DIR).toBe(t.paths.agentGhConfigDir);
    expect(env.DEMO_SECRET).toBeUndefined();
    expect(Object.values(env)).not.toContain('demo-secret-value-1234');
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('runs in an empty directory under the temporary root, deleted once it is over', async () => {
    const t = setup();
    const seen: { workdir: string; logPath: string; files: string[] }[] = [];
    t.scripts.coder = (ctx) => {
      seen.push({
        workdir: ctx.input.workdir,
        logPath: ctx.input.logPath,
        files: readdirSync(ctx.input.workdir),
      });
      return { structured: { ok: true } };
    };
    await t.trials.run('coder');
    const [one] = seen;
    expect(one).toBeDefined();
    if (!one) return;
    expect(one.files).toEqual([]);
    const dir = dirname(one.workdir);
    expect(dirname(dir)).toBe(t.tmpRoot);
    expect(relative(t.tmpRoot, dir).startsWith(AGENT_TRIAL_DIR_PREFIX)).toBe(true);
    // The raw output is beside the workdir, not in it.
    expect(dirname(one.logPath)).toBe(dir);
    expect(existsSync(one.workdir)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(t.tmpRoot)).toEqual([]);
  });

  it("gives the CLI a TMPDIR of its own beside the workdir, deleted with the trial's directory", async () => {
    const t = setup();
    let tmp = '';
    let left = '';
    t.scripts.coder = (ctx) => {
      tmp = ctx.input.env?.TMPDIR ?? '';
      // What a CLI leaves in its temporary directory.
      left = join(tmp, 'cli-scratch.json');
      writeFile(left, '{}');
      return { structured: { ok: true } };
    };
    await t.trials.run('coder');
    const workdir = t.fake.calls[0]?.workdir ?? '';
    expect(tmp).not.toBe('');
    expect(tmp).not.toBe(workdir);
    expect(dirname(tmp)).toBe(dirname(workdir));
    expect(existsSync(left)).toBe(false);
    expect(existsSync(tmp)).toBe(false);
    expect(readdirSync(t.tmpRoot)).toEqual([]);
  });

  it('deletes the directory when the trial fails too', async () => {
    const t = setup();
    let workdir = '';
    t.scripts.coder = (ctx) => {
      workdir = ctx.input.workdir;
      throw new Error('the adapter broke');
    };
    const result = await t.trials.run('coder');
    expect(result).toMatchObject({ ok: false, kind: 'failed', message: 'the adapter broke' });
    expect(workdir).not.toBe('');
    expect(existsSync(dirname(workdir))).toBe(false);
    expect(readdirSync(t.tmpRoot)).toEqual([]);
    expect(t.events()).toHaveLength(1);
  });
});

describe('AgentTrials.run: what a failure was', () => {
  it('auth: the CLI says it is not logged in', async () => {
    const { result, t } = await tryWith({
      status: 'failed',
      error: 'Invalid API key · Please run /login',
    });
    expect(result).toMatchObject({
      ok: false,
      kind: 'auth',
      message: 'Invalid API key · Please run /login',
      model: 'coder',
    });
    expect(t.events()[0]).toMatchObject({ agent: 'coder', ok: false, kind: 'auth' });
  });

  it('rate_limited and unreachable: as the adapter reports them', async () => {
    const limited = await tryWith({
      status: 'failed',
      error: 'You have hit your limit',
      errorKind: 'rate_limited',
    });
    expect(limited.result).toMatchObject({ ok: false, kind: 'rate_limited' });
    const unreachable = await tryWith({
      status: 'failed',
      error: 'Request blocked before it reached the API (HTTP 403)',
      errorKind: 'unreachable',
    });
    expect(unreachable.result).toMatchObject({ ok: false, kind: 'unreachable' });
    expect(unreachable.t.events()[0]).toMatchObject({ kind: 'unreachable' });
  });

  it('timeout: no answer within the trial time', async () => {
    const { result, t } = await tryWith({ status: 'timeout' });
    expect(result).toMatchObject({ ok: false, kind: 'timeout' });
    expect(result.message).toContain(String(AGENT_TRIAL_TIMEOUT_MS / 60_000));
    expect(t.events()[0]).toMatchObject({ kind: 'timeout' });
  });

  it('failed: anything else, with the final message when there is no error', async () => {
    const plain = await tryWith({ status: 'failed', error: 'something else broke' });
    expect(plain.result).toMatchObject({
      ok: false,
      kind: 'failed',
      message: 'something else broke',
    });
    const said = await tryWith({ status: 'failed', finalMessage: 'I cannot do that' });
    expect(said.result).toMatchObject({ kind: 'failed', message: 'I cannot do that' });
    const silent = await tryWith({ status: 'failed', exitCode: 7 });
    expect(silent.result.kind).toBe('failed');
    expect(silent.result.message).toContain('7');
  });

  it('not_installed: the CLI could not be started for lack of its executable', async () => {
    const { result, t } = await tryWith({
      status: 'failed',
      error: 'Cannot start claude: spawn claude ENOENT',
      notInstalled: true,
    });
    // Nothing was started: no model, at no cost, as when the check found it missing.
    expect(result).toEqual({
      ok: false,
      durationMs: 0,
      costUsd: 0,
      kind: 'not_installed',
      message: 'Cannot start claude: spawn claude ENOENT',
    });
    expect(t.events()[0]).toMatchObject({ kind: 'not_installed', costUsd: 0 });
    // A priced agent likewise: the cost is not estimated, nothing ran.
    const priced = await tryWith(
      { status: 'failed', error: 'spawn priced ENOENT', notInstalled: true },
      'priced',
    );
    expect(priced.result).toMatchObject({ kind: 'not_installed', costUsd: 0 });
    expect('model' in priced.result).toBe(false);
  });

  it('not_installed: the check found no executable, so nothing is started nor made', async () => {
    const t = setup({ clis: [missingCli()] });
    const result = await t.trials.run('coder');
    expect(result).toEqual({
      ok: false,
      durationMs: 0,
      costUsd: 0,
      kind: 'not_installed',
      message: expect.stringContaining('fake-cli-bin'),
    });
    expect(t.fake.calls).toHaveLength(0);
    expect(readdirSync(t.tmpRoot)).toEqual([]);
    expect(t.events()).toEqual([
      {
        runId: null,
        agent: 'coder',
        ok: false,
        kind: 'not_installed',
        costUsd: 0,
        durationMs: 0,
      },
    ]);
  });

  it('not_installed: the check found the executable but it cannot be executed', async () => {
    const t = setup({
      clis: [missingCli({ problem: 'not_executable', path: '~/bin/fake-cli-bin' })],
    });
    const result = await t.trials.run('coder');
    expect(result.kind).toBe('not_installed');
    expect(result.message).toContain('~/bin/fake-cli-bin');
    expect(t.fake.calls).toHaveLength(0);
  });

  it('starts the CLI when the check found it, or has not checked yet', async () => {
    for (const found of [true, null]) {
      const t = setup({ clis: [missingCli({ found, problem: null })] });
      const result = await t.trials.run('coder');
      expect(result.ok).toBe(true);
      expect(t.fake.calls).toHaveLength(1);
    }
  });

  it('masks secrets and the home directory in the message before cutting it short', async () => {
    const t = setup();
    const repo = t.store.createRepo({
      name: 'demo',
      path: '/tmp/demo',
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    writeRepoEnv(t.paths, repo.id, { DEMO_SECRET: 'demo-secret-value-1234' });
    t.scripts.coder = () => ({
      status: 'failed',
      error: `failed reading ${join(homedir(), '.config', 'x')} with demo-secret-value-1234\n${'x'.repeat(2_000)}`,
    });
    const result = await t.trials.run('coder');
    const message = result.message ?? '';
    expect(message.startsWith(`failed reading ~/.config/x with ${SECRET_MASK}`)).toBe(true);
    expect(message).not.toContain(homedir());
    expect(message).not.toContain('demo-secret-value-1234');
    expect(message.length).toBe(AGENT_TRIAL_MESSAGE_MAX + 1);
    expect(message.endsWith('…')).toBe(true);
  });

  it('masks a secret the cut would have split', async () => {
    const t = setup();
    const repo = t.store.createRepo({
      name: 'demo',
      path: '/tmp/demo',
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    const secret = 'demo-secret-value-1234';
    writeRepoEnv(t.paths, repo.id, { DEMO_SECRET: secret });
    // The secret straddles the cut: masked first, nothing of it is left.
    t.scripts.coder = () => ({
      status: 'failed',
      error: `${'y'.repeat(AGENT_TRIAL_MESSAGE_MAX - 5)}${secret}${'z'.repeat(100)}`,
    });
    const result = await t.trials.run('coder');
    expect(result.message).not.toContain('demo-');
    expect(result.message).toContain(SECRET_MASK);
  });
});

describe('AgentTrials.run: which agents, and one trial at a time', () => {
  it('refuses an agent agents.yaml does not have, a disabled one and an invalid one', async () => {
    const t = setup();
    await expect(t.trials.run('nobody')).rejects.toBeInstanceOf(NotFoundError);
    await expect(t.trials.run('off')).rejects.toBeInstanceOf(ConflictError);
    await expect(t.trials.run('broken')).rejects.toBeInstanceOf(ConflictError);
    expect(t.fake.calls).toHaveLength(0);
    expect(t.events()).toEqual([]);
  });

  it('refuses a second trial of the same agent while the first runs, not of another agent', async () => {
    const t = setup();
    const release = gate();
    t.scripts.coder = async () => {
      await release.opened;
      return { structured: { ok: true } };
    };
    const first = t.trials.run('coder');
    await waitFor(() => t.fake.calls.length === 1, 'the first trial to start');
    await expect(t.trials.run('coder')).rejects.toBeInstanceOf(ConflictError);
    // Another agent, through another adapter, tries meanwhile.
    const other = await t.trials.run('other');
    expect(other.ok).toBe(true);
    expect(t.fake2.calls).toHaveLength(1);
    release.open();
    expect((await first).ok).toBe(true);
    // Once over, the agent can be tried again.
    t.scripts.coder = () => ({ structured: { ok: true } });
    expect((await t.trials.run('coder')).ok).toBe(true);
    expect(t.fake.calls).toHaveLength(2);
    expect(t.events().map((e) => e.agent)).toEqual(['other', 'coder', 'coder']);
  });

  it('refuses two requests at once before either has started', async () => {
    const t = setup();
    const both = [t.trials.run('coder'), t.trials.run('coder')];
    const settled = await Promise.allSettled(both);
    expect(settled[0]?.status).toBe('fulfilled');
    expect(settled[1]?.status).toBe('rejected');
    if (settled[1]?.status === 'rejected') {
      expect(settled[1].reason).toBeInstanceOf(ConflictError);
    }
    expect(t.fake.calls).toHaveLength(1);
  });
});

describe('AgentTrials.stop', () => {
  it('stops the trials under way, deletes their directories and refuses new ones', async () => {
    const t = setup();
    // Never answers: only stopping ends it.
    const hang: FakeScript = () => new Promise<FakeOutcome>(() => undefined);
    t.scripts.coder = hang;
    t.scripts.other = hang;
    const coder = t.trials.run('coder');
    const other = t.trials.run('other');
    await waitFor(
      () => t.fake.calls.length === 1 && t.fake2.calls.length === 1,
      'both trials to start',
    );
    const dirs = [t.fake.calls[0], t.fake2.calls[0]].map((input) => dirname(input?.workdir ?? ''));
    for (const dir of dirs) expect(existsSync(dir)).toBe(true);
    await t.trials.stop();
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
    expect(readdirSync(t.tmpRoot)).toEqual([]);
    for (const result of [await coder, await other]) {
      expect(result).toMatchObject({ ok: false, kind: 'failed' });
      expect(result.message).toContain('Master');
    }
    expect(t.events().map((e) => e.kind)).toEqual(['failed', 'failed']);
    await expect(t.trials.run('coder')).rejects.toBeInstanceOf(ConflictError);
  });

  it('returns at once with nothing under way', async () => {
    const t = setup();
    await t.trials.stop();
    await expect(t.trials.run('coder')).rejects.toBeInstanceOf(ConflictError);
    expect(t.events()).toEqual([]);
  });
});
