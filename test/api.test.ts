import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { FakeAdapter, type FakeContext, type FakeOutcome } from '../src/adapters/fake.js';
import { AGENT_GH_TOKEN, AGENT_GITLAB_TOKEN } from '../src/adapters/process.js';
import { apiTokenFile, ensureApiToken, readApiToken } from '../src/api/auth.js';
import { isLoopbackHostHeader, isLoopbackOrigin, isSameOrigin } from '../src/api/server.js';
import { stageServices } from '../src/api/services.js';
import { statsSince } from '../src/api/stats.js';
import type {
  AcceptanceResultView,
  AccessView,
  AgentEventRecord,
  AgentInUse,
  AgentOutageView,
  AgentRejected,
  AgentSaved,
  AgentSummary,
  AgentTrialKind,
  AgentTrialResult,
  AvailabilityView,
  BacklogRepoStatus,
  BacklogStatus,
  CliInfo,
  ConfigView,
  ConflictWait,
  GitHubStatus,
  HealthView,
  IterationView,
  KeptWorkspace,
  LiveAgentEvent,
  LiveNotice,
  NotifyTestResult,
  ProposalAccepted,
  ProposalRestarted,
  ProposalView,
  ProposalWritten,
  RawLogMissing,
  RepoDetection,
  RepoEnvRejected,
  RepoGitRemote,
  RepoSourceRejected,
  RepoTrial,
  RepoTrialService,
  RepoView,
  RunSummary,
  SessionView,
  StageServiceView,
  StatsView,
  TargetWait,
  TokenRotated,
} from '../src/api/types.js';
import {
  AGENT_TRIAL_TIMEOUT_MS,
  MAX_CONTAINER_IMAGE_LENGTH,
  repoEnvNameProblem,
  repoEnvValueProblem,
  SCOUT_FAILURE_NOTIFY_AFTER,
  SCOUT_GOAL_MAX,
  type TargetCi,
  type TargetHealth,
  type TargetRepairState,
  trialServiceContainerName,
} from '../src/config/flow.js';
import {
  backlogConfigKey,
  findTemplate,
  githubConfigKey,
  gitlabConfigKey,
  homePaths,
} from '../src/config/load.js';
import {
  readRepoEnv,
  readRepoFiles,
  repoEnvFile,
  repoFilesFile,
  saveRepoFiles,
  writeRepoEnv,
} from '../src/config/repo-env.js';
import { TemplateSchema } from '../src/config/schema.js';
import { InvalidInputError, InvalidStateError } from '../src/engine/engine.js';
import { storedRunTimes } from '../src/engine/times.js';
import { redactForGitHub } from '../src/github/redact.js';
import { setLang } from '../src/i18n.js';
import { builtinAdapters } from '../src/master.js';
import { type ExecFile, noticeScript } from '../src/notify/system.js';
import { testNoticeText } from '../src/notify/test-notice.js';
import type { Fetch } from '../src/notify/webhook.js';
import type { Store } from '../src/store/store.js';
import type {
  Attempt,
  EventRow,
  Iteration,
  IterationChild,
  Proposal,
  Run,
  RunStatus,
  Scout,
  StageRun,
} from '../src/store/types.js';
import { serviceContainerLabels } from '../src/verify/serve.js';
import {
  envAddRow,
  envFormChanged,
  envFormInit,
  envRequest,
  envRowProblems,
  envSetRow,
  missingProgramNote,
  secretFileFormProblems,
  secretFileRequest,
  trialEnvironmentProblem,
  trialRowNote,
  trialRows,
  trialServiceView,
  trialWhere,
} from '../web/src/lib/repos.js';
import {
  ASSESS_AGENTS_YAML,
  ASSESS_WORKFLOW_YAML,
  acceptance,
  assessment,
  blockOnAgentError,
  blockOverBudget,
  done,
  FAKE_DOCKER_MISSING_IMAGE,
  type FakeDocker,
  FakeGitea,
  FakeGitHub,
  FakeGitLab,
  fakeDiskProbe,
  fakeDocker,
  fakeKeepAwake,
  GiB,
  git,
  type Harness,
  hangingSsh,
  harness,
  initRepo,
  readEnvFile,
  review,
  TEST_AGENTS_YAML,
  TEST_WORKFLOW_YAML,
  tmpDir,
  waitFor,
  writeFile,
} from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  setLang('zh');
  await h?.close();
  h = undefined;
});

async function call(method: string, path: string, body?: unknown) {
  const res = await (h as Harness).master.app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const isJson = res.headers.get('content-type')?.includes('application/json');
  return { status: res.status, json: isJson && text ? JSON.parse(text) : null, text };
}

describe('HTTP API', () => {
  it('registers repos with validation', async () => {
    h = await harness();
    const dir = initRepo();
    expect((await call('POST', '/api/repos', { name: 'x', path: '/nope' })).status).toBe(400);
    expect((await call('POST', '/api/repos', { name: 'bad name', path: dir })).status).toBe(400);
    expect(
      (await call('POST', '/api/repos', { name: 'x', path: dir, targetBranch: 'nope' })).status,
    ).toBe(400);
    const ok = await call('POST', '/api/repos', { name: 'x', path: dir, verifyCommands: ['true'] });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ name: 'x', targetBranch: 'main', verifyCommands: ['true'] });
    expect((await call('POST', '/api/repos', { name: 'x', path: dir })).status).toBe(409);
    expect((await call('DELETE', `/api/repos/${ok.json.id}`)).status).toBe(204);
  });

  it('registers a repo it clones, on the default branch of the source or the one given', async () => {
    h = await harness();
    const src = initRepo();
    git(src, 'checkout', '-q', '-b', 'trunk');
    writeFile(join(src, 'trunk.txt'), 'trunk\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-q', '-m', 'trunk');
    // Neither the directory nor its parent is there yet.
    const path = join(tmpDir(), 'projects', 'cloned');
    const cloned = await call('POST', '/api/repos', {
      name: 'cloned',
      path,
      verifyCommands: ['true'],
      source: { kind: 'clone', url: src },
    });
    expect(cloned.status).toBe(201);
    expect(cloned.json).toMatchObject({
      name: 'cloned',
      path,
      targetBranch: 'trunk',
      verifyCommands: ['true'],
    });
    expect(existsSync(join(path, 'trunk.txt'))).toBe(true);
    expect(git(path, 'rev-parse', 'HEAD')).toBe(git(src, 'rev-parse', 'trunk'));
    expect(h.master.store.findRepo('cloned')?.path).toBe(path);

    // A branch other than the remote's default one becomes a local branch to merge into.
    const emptyDir = tmpDir();
    const onMain = await call('POST', '/api/repos', {
      name: 'on-main',
      path: emptyDir,
      targetBranch: 'main',
      source: { kind: 'clone', url: `  ${src}  ` },
    });
    expect(onMain.status).toBe(201);
    expect(onMain.json).toMatchObject({ path: emptyDir, targetBranch: 'main' });
    expect(git(emptyDir, 'rev-parse', 'HEAD')).toBe(git(src, 'rev-parse', 'main'));
    expect(existsSync(join(emptyDir, 'trunk.txt'))).toBe(false);
  });

  it('registers a new repo with an empty first commit on its target branch', async () => {
    h = await harness();
    const path = join(tmpDir(), 'fresh');
    const made = await call('POST', '/api/repos', {
      name: 'fresh',
      path,
      source: { kind: 'init' },
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ name: 'fresh', path, targetBranch: 'main' });
    expect(git(path, 'rev-list', '--count', 'main')).toBe('1');
    expect(git(path, 'log', '-1', '--format=%B', 'main')).toBe('初始提交\nInitial commit');

    const dir = tmpDir();
    const trunk = await call('POST', '/api/repos', {
      name: 'fresh-trunk',
      path: dir,
      targetBranch: 'trunk',
      source: { kind: 'init' },
    });
    expect(trunk.status).toBe(201);
    expect(trunk.json).toMatchObject({ path: dir, targetBranch: 'trunk' });
    expect(git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
    expect(git(dir, 'rev-list', '--count', 'trunk')).toBe('1');
  });

  it('refuses to clone or make a repo where something is, or from an unsupported address', async () => {
    h = await harness();
    const src = initRepo();
    const repos = async () => ((await call('GET', '/api/repos')).json as { name: string }[]).length;
    const before = await repos();

    // A directory that is not empty stays as it was, whether the source is a clone or a new repo.
    const full = tmpDir();
    writeFile(join(full, 'mine.txt'), 'keep\n');
    for (const source of [{ kind: 'clone', url: src }, { kind: 'init' }]) {
      const res = await call('POST', '/api/repos', { name: 'x', path: full, source });
      expect(res.status).toBe(400);
      expect(res.json.error).toContain('不是空目录');
      expect(readdirSync(full)).toEqual(['mine.txt']);
    }
    const file = join(tmpDir(), 'a-file');
    writeFile(file, 'x\n');
    expect(
      (await call('POST', '/api/repos', { name: 'x', path: file, source: { kind: 'init' } }))
        .status,
    ).toBe(400);

    // Addresses other than https://, ssh://, user@host:path and absolute paths: nothing is made.
    const parent = tmpDir();
    const path = join(parent, 'repo');
    for (const url of [
      'ext::sh -c touch% /tmp/ares1-pwned',
      'fd::7',
      `file://${src}`,
      'git://example.com/repo.git',
      'http://example.com/repo.git',
      '--upload-pack=touch /tmp/ares1-pwned',
      'relative/repo',
      '',
    ]) {
      const res = await call('POST', '/api/repos', {
        name: 'x',
        path,
        source: { kind: 'clone', url },
      });
      expect(res.status, url).toBe(400);
      expect(res.json.error, url).toContain('source.url');
    }
    expect(existsSync(path)).toBe(false);
    for (const source of [{ kind: 'other' }, { kind: 'init', url: src }, { kind: 'clone' }]) {
      const res = await call('POST', '/api/repos', { name: 'x', path, source });
      expect(res.status, JSON.stringify(source)).toBe(400);
    }
    // Still an absolute path.
    expect(
      (await call('POST', '/api/repos', { name: 'x', path: 'rel', source: { kind: 'init' } }))
        .status,
    ).toBe(400);
    // A branch name git would not take, or one that looks like an option.
    for (const targetBranch of ['-x', 'a..b']) {
      const res = await call('POST', '/api/repos', {
        name: 'x',
        path,
        targetBranch,
        source: { kind: 'init' },
      });
      expect(res.status, targetBranch).toBe(400);
    }
    // A name already taken is refused before anything is cloned.
    const taken = await call('POST', '/api/repos', {
      name: 'demo',
      path,
      source: { kind: 'clone', url: src },
    });
    expect(taken.status).toBe(409);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
    expect(await repos()).toBe(before);
  });

  it('removes what a failed clone left and tells the end of git output', async () => {
    h = await harness();
    const src = initRepo();
    const parent = tmpDir();
    const path = join(parent, 'nested', 'repo');
    const missing = join(tmpDir(), 'no-such-repo');
    const failed = await call('POST', '/api/repos', {
      name: 'x',
      path,
      source: { kind: 'clone', url: missing },
    });
    expect(failed.status).toBe(400);
    // Then the end of git's own output, in whatever language git speaks here.
    const [first, ...output] = (failed.json.error as string).split('\n');
    expect(first).toBe(`克隆 ${missing} 失败：`);
    expect(output.join('\n')).toContain(missing);
    // The missing parent made for it goes too.
    expect(readdirSync(parent)).toEqual([]);

    // A branch the remote does not have: the clone fails, the empty directory given stays empty.
    const empty = tmpDir();
    const noBranch = await call('POST', '/api/repos', {
      name: 'x',
      path: empty,
      targetBranch: 'nope',
      source: { kind: 'clone', url: src },
    });
    expect(noBranch.status).toBe(400);
    expect(existsSync(empty)).toBe(true);
    expect(readdirSync(empty)).toEqual([]);

    // A remote without commits clones, but has no branch to merge into: nothing stays either.
    const bare = tmpDir();
    git(bare, 'init', '-q', '--bare', '-b', 'main');
    const noCommits = await call('POST', '/api/repos', {
      name: 'x',
      path,
      source: { kind: 'clone', url: bare },
    });
    expect(noCommits.status).toBe(400);
    expect(noCommits.json.error).toMatch(/分支 \S+ 不存在/);
    expect(readdirSync(parent)).toEqual([]);
    expect(h.master.store.findRepo('x')).toBeUndefined();
  });

  it('tells why it cannot clone or make a repo in English too', async () => {
    h = await harness();
    setLang('en');
    const full = tmpDir();
    writeFile(join(full, 'mine.txt'), 'keep\n');
    const taken = await call('POST', '/api/repos', {
      name: 'x',
      path: full,
      source: { kind: 'init' },
    });
    expect(taken.json.error).toContain('is not an empty directory');
    const bad = await call('POST', '/api/repos', {
      name: 'x',
      path: join(tmpDir(), 'r'),
      source: { kind: 'clone', url: 'ext::sh' },
    });
    expect(bad.json.error).toContain('only https://');
    const missing = join(tmpDir(), 'no-such-repo');
    const failed = await call('POST', '/api/repos', {
      name: 'x',
      path: join(tmpDir(), 'r'),
      source: { kind: 'clone', url: missing },
    });
    // git's own output after it is in git's language, not the Master's.
    expect((failed.json.error as string).split('\n')[0]).toBe(`Cloning ${missing} failed:`);
    for (const error of [taken.json.error, bad.json.error]) {
      expect(error).not.toMatch(/[一-鿿]/);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'stops a clone under way when the Master stops, and removes what it cloned',
    async () => {
      h = await harness();
      // Ends on SIGTERM: the Master's grace before SIGKILL is not this test's to wait out.
      const ssh = hangingSsh({ ignoreTerm: false });
      try {
        const parent = join(tmpDir(), 'projects');
        const registering = call('POST', '/api/repos', {
          name: 'cloned',
          path: join(parent, 'cloned'),
          source: { kind: 'clone', url: 'ssh://example.invalid/repo.git' },
        });
        await ssh.started();
        expect(existsSync(parent)).toBe(true);
        await h.master.close();
        // Closed only once git and what it started are gone, and the directories made with them.
        expect(existsSync(parent)).toBe(false);
        await ssh.expectGone();
        const res = await registering;
        expect(res.status).toBe(409);
        expect(res.json.error).toMatch(
          /^Master 正在停止，没有克隆完 ssh:\/\/example\.invalid\/repo\.git：/,
        );
      } finally {
        ssh.cleanup();
      }
    },
  );

  it('updates repo settings', async () => {
    h = await harness();
    const updated = await call('PATCH', '/api/repos/demo', {
      verifyCommands: ['true'],
      setupCommands: ['echo hi'],
    });
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({
      name: 'demo',
      targetBranch: 'main',
      verifyCommands: ['true'],
      setupCommands: ['echo hi'],
    });
    expect((await call('PATCH', '/api/repos/demo', { targetBranch: 'nope' })).status).toBe(400);
    expect((await call('PATCH', '/api/repos/demo', { path: '/elsewhere' })).status).toBe(400);
    expect((await call('PATCH', '/api/repos/nope', {})).status).toBe(404);
  });

  it("sets, keeps and removes a repo's service, and rejects one that is wrong", async () => {
    h = await harness();
    expect(h.master.store.getRepo('demo').serve).toBeNull();
    expect((await call('GET', '/api/repos')).json[0]).toMatchObject({ name: 'demo', serve: null });

    // What is left out takes the defaults; the command is trimmed.
    const set = await call('PATCH', '/api/repos/demo', { serve: { command: ' node app.js ' } });
    expect(set.status).toBe(200);
    expect(set.json.serve).toEqual({
      command: 'node app.js',
      readyPath: '/',
      readyTimeoutSeconds: 120,
    });
    const serve = { command: 'npm start', readyPath: '/health', readyTimeoutSeconds: 3600 };
    expect((await call('PATCH', '/api/repos/demo', { serve })).json.serve).toEqual(serve);

    // Other changes leave it as it is.
    const other = await call('PATCH', '/api/repos/demo', { verifyCommands: ['true'] });
    expect(other.json).toMatchObject({ verifyCommands: ['true'], serve });
    expect(h.master.store.getRepo('demo').serve).toEqual(serve);

    const rejected = async (value: unknown) => {
      const res = await call('PATCH', '/api/repos/demo', { serve: value });
      expect(res.status, JSON.stringify(value)).toBe(400);
      return res.json.error as string;
    };
    expect(await rejected({ command: '  ' })).toContain('启动命令不能为空');
    expect(await rejected({ command: 'x', readyPath: 'health' })).toContain(
      '就绪路径必须以 / 开头',
    );
    for (const readyTimeoutSeconds of [0, 3601, 1.5, '60', -1]) {
      expect(await rejected({ command: 'x', readyTimeoutSeconds })).toContain(
        '就绪超时必须是 1 到 3600 之间的整数（秒）',
      );
    }
    await rejected({});
    await rejected({ command: 'x', port: 3000 });
    await rejected('npm start');
    // None of them changed it.
    expect(h.master.store.getRepo('demo').serve).toEqual(serve);

    setLang('en');
    try {
      expect(await rejected({ command: 'x', readyPath: 'health' })).toContain(
        'the ready path must start with /',
      );
      expect(await rejected({ command: 'x', readyTimeoutSeconds: 0 })).toContain(
        'the ready timeout must be a whole number of seconds from 1 to 3600',
      );
      expect(await rejected({ command: '' })).toContain('the start command is empty');
    } finally {
      setLang('zh');
    }

    // Removed with null.
    const removed = await call('PATCH', '/api/repos/demo', { serve: null });
    expect(removed.status).toBe(200);
    expect(removed.json.serve).toBeNull();
    expect(h.master.store.getRepo('demo').serve).toBeNull();
  });

  it('registers a repo with a service, or without one', async () => {
    h = await harness();
    const created = await call('POST', '/api/repos', {
      name: 'served',
      path: initRepo(),
      serve: { command: 'node app.js', readyPath: '/ready' },
    });
    expect(created.status).toBe(201);
    expect(created.json.serve).toEqual({
      command: 'node app.js',
      readyPath: '/ready',
      readyTimeoutSeconds: 120,
    });
    expect(h.master.store.getRepo('served').serve).toEqual(created.json.serve);
    const plain = await call('POST', '/api/repos', { name: 'plain', path: initRepo() });
    expect(plain.json.serve).toBeNull();
    expect(
      (
        await call('POST', '/api/repos', {
          name: 'bad',
          path: initRepo(),
          serve: { command: 'x', readyTimeoutSeconds: 0 },
        })
      ).status,
    ).toBe(400);
    expect(h.master.store.findRepo('bad')).toBeUndefined();
  });

  describe("a repo's container image", () => {
    it('sets, keeps and clears it with PATCH, and lists it', async () => {
      h = await harness();
      expect(h.master.store.getRepo('demo').container).toBeNull();
      expect((await call('GET', '/api/repos')).json[0]).toMatchObject({
        name: 'demo',
        container: null,
      });

      // Trimmed like the other fields people type.
      const set = await call('PATCH', '/api/repos/demo', { container: { image: ' node:24 ' } });
      expect(set.status).toBe(200);
      expect(set.json.container).toEqual({ image: 'node:24' });
      expect(h.master.store.getRepo('demo').container).toEqual({ image: 'node:24' });
      const listed = (await call('GET', '/api/repos')).json[0];
      expect(listed).toMatchObject({ name: 'demo', container: { image: 'node:24' } });

      // Left out: as it is, whatever else changes.
      const other = await call('PATCH', '/api/repos/demo', {
        verifyCommands: ['true'],
        serve: { command: 'npm start' },
      });
      expect(other.status).toBe(200);
      expect(other.json).toMatchObject({
        verifyCommands: ['true'],
        container: { image: 'node:24' },
      });
      const image = 'ghcr.io/org/tool@sha256:0123abcd';
      expect((await call('PATCH', '/api/repos/demo', { container: { image } })).json).toMatchObject(
        { container: { image }, serve: { command: 'npm start' } },
      );

      // null clears it and leaves the rest.
      const cleared = await call('PATCH', '/api/repos/demo', { container: null });
      expect(cleared.status).toBe(200);
      expect(cleared.json).toMatchObject({
        container: null,
        verifyCommands: ['true'],
        serve: { command: 'npm start' },
      });
      expect(h.master.store.getRepo('demo').container).toBeNull();
    });

    it('registers a repo with an image, or without one', async () => {
      h = await harness();
      const created = await call('POST', '/api/repos', {
        name: 'boxed',
        path: initRepo(),
        container: { image: 'python:3.13-slim' },
      });
      expect(created.status).toBe(201);
      expect(created.json.container).toEqual({ image: 'python:3.13-slim' });
      expect(h.master.store.getRepo('boxed').container).toEqual({ image: 'python:3.13-slim' });

      const plain = await call('POST', '/api/repos', { name: 'plain', path: initRepo() });
      expect(plain.json.container).toBeNull();
      const nulled = await call('POST', '/api/repos', {
        name: 'nulled',
        path: initRepo(),
        container: null,
      });
      expect(nulled.status).toBe(201);
      expect(nulled.json.container).toBeNull();

      const bad = await call('POST', '/api/repos', {
        name: 'bad',
        path: initRepo(),
        container: { image: '--privileged' },
      });
      expect(bad.status).toBe(400);
      expect(h.master.store.findRepo('bad')).toBeUndefined();
    });

    it('rejects an image name that is wrong, saying why, in either language', async () => {
      h = await harness();
      await call('PATCH', '/api/repos/demo', { container: { image: 'node:24' } });
      const rejected = async (value: unknown) => {
        const res = await call('PATCH', '/api/repos/demo', { container: value });
        expect(res.status, JSON.stringify(value)).toBe(400);
        return res.json.error as string;
      };
      expect(await rejected({ image: '' })).toContain('镜像名不能为空');
      expect(await rejected({ image: '   ' })).toContain('镜像名不能为空');
      expect(await rejected({ image: 'node 24' })).toContain('不能包含空白或控制字符');
      expect(await rejected({ image: 'node:24\nrm' })).toContain('不能包含空白或控制字符');
      expect(await rejected({ image: 'node\u0000' })).toContain('不能包含空白或控制字符');
      expect(await rejected({ image: '-v/:/host' })).toContain('不能以 - 开头');
      expect(await rejected({ image: 'a'.repeat(MAX_CONTAINER_IMAGE_LENGTH + 1) })).toContain(
        `最多 ${MAX_CONTAINER_IMAGE_LENGTH} 个字符`,
      );
      await rejected({});
      await rejected({ image: 24 });
      await rejected({ image: 'node:24', pull: true });
      await rejected('node:24');
      // None of them changed it.
      expect(h.master.store.getRepo('demo').container).toEqual({ image: 'node:24' });

      setLang('en');
      try {
        const english = [
          [{ image: '' }, 'The image name is empty'],
          [{ image: 'node 24' }, 'may not contain whitespace or control characters'],
          [{ image: '--privileged' }, 'may not start with -'],
          [{ image: 'a'.repeat(600) }, `at most ${MAX_CONTAINER_IMAGE_LENGTH} characters`],
        ] as const;
        for (const [value, text] of english) {
          const error = await rejected(value);
          expect(error).toContain(text);
          expect(error).not.toMatch(/[一-鿿]/);
        }
      } finally {
        setLang('zh');
      }
      expect(h.master.store.getRepo('demo').container).toEqual({ image: 'node:24' });
    });
  });

  describe("a repo's related repos", () => {
    const register = async (name: string, related?: string[]) => {
      const res = await call('POST', '/api/repos', { name, path: initRepo(), related });
      expect(res.status, res.text).toBe(201);
      return res.json as RepoView;
    };

    it('saves them by id with PATCH, names and ids alike, in order and each once', async () => {
      h = await harness();
      expect(h.master.store.getRepo('demo').related).toEqual([]);
      expect((await call('GET', '/api/repos')).json[0]).toMatchObject({
        name: 'demo',
        related: [],
      });
      const api = await register('api');
      const lib = await register('lib');

      const set = await call('PATCH', '/api/repos/demo', {
        related: [' lib ', api.id, 'api', lib.id],
      });
      expect(set.status).toBe(200);
      expect(set.json.related).toEqual([lib.id, api.id]);
      expect(h.master.store.getRepo('demo').related).toEqual([lib.id, api.id]);
      const listed = (await call('GET', '/api/repos')).json as RepoView[];
      expect(listed.find((r) => r.name === 'demo')?.related).toEqual([lib.id, api.id]);
      expect(listed.find((r) => r.name === 'api')?.related).toEqual([]);

      // Left out: as they are, whatever else changes.
      const other = await call('PATCH', '/api/repos/demo', { verifyCommands: ['true'] });
      expect(other.json).toMatchObject({ verifyCommands: ['true'], related: [lib.id, api.id] });

      // Two repos may name each other.
      const back = await call('PATCH', '/api/repos/api', { related: ['demo'] });
      expect(back.status).toBe(200);
      expect(back.json.related).toEqual([h.repo.id]);

      // [] removes them all.
      const cleared = await call('PATCH', '/api/repos/demo', { related: [] });
      expect(cleared.status).toBe(200);
      expect(cleared.json.related).toEqual([]);
      expect(h.master.store.getRepo('demo').related).toEqual([]);
    });

    it('rejects a repo not registered or the repo itself, changing nothing', async () => {
      h = await harness();
      const api = await register('api');
      await call('PATCH', '/api/repos/demo', { related: ['api'] });
      const rejected = async (related: unknown) => {
        const res = await call('PATCH', '/api/repos/demo', { related });
        expect(res.status, JSON.stringify(related)).toBe(400);
        return res.json.error as string;
      };
      expect(await rejected(['api', 'nope', 'gone', 'nope'])).toContain(
        '相关仓库 nope、gone 没有登记',
      );
      expect(await rejected(['demo'])).toContain('仓库 demo 不能是它自己的相关仓库');
      expect(await rejected([h.repo.id, 'api'])).toContain('不能是它自己的相关仓库');
      const both = await rejected(['nope', 'demo']);
      expect(both).toContain('nope 没有登记');
      expect(both).toContain('不能是它自己的相关仓库');
      await rejected(['']);
      await rejected(['  ']);
      await rejected('api');
      await rejected([1]);
      expect(h.master.store.getRepo('demo').related).toEqual([api.id]);

      setLang('en');
      try {
        const english = [
          [['nope'], 'The related repo nope is not registered'],
          [['nope', 'gone'], 'The related repos nope, gone are not registered'],
          [['demo'], 'Repo demo cannot be its own related repo'],
          [[''], 'a related repo is empty'],
        ] as const;
        for (const [value, text] of english) {
          const error = await rejected(value);
          expect(error).toContain(text);
          expect(error).not.toMatch(/[一-鿿]/);
        }
      } finally {
        setLang('zh');
      }
      expect(h.master.store.getRepo('demo').related).toEqual([api.id]);
    });

    it('registers a repo with them, or rejects it before registering anything', async () => {
      h = await harness();
      const api = await register('api');
      const web = await register('web', ['api', h.repo.id, 'api']);
      expect(web.related).toEqual([api.id, h.repo.id]);
      expect(h.master.store.getRepo('web').related).toEqual([api.id, h.repo.id]);
      expect((await register('plain')).related).toEqual([]);

      for (const related of [['nope'], ['bad'], ['api', 'bad']]) {
        const res = await call('POST', '/api/repos', { name: 'bad', path: initRepo(), related });
        expect(res.status, JSON.stringify(related)).toBe(400);
      }
      expect(h.master.store.findRepo('bad')).toBeUndefined();

      // Nothing is cloned for a registration rejected for them.
      const source = initRepo();
      const path = join(tmpDir('ares1-clone-'), 'clone');
      const cloned = await call('POST', '/api/repos', {
        name: 'cloned',
        path,
        source: { kind: 'clone', url: source },
        related: ['nope'],
      });
      expect(cloned.status).toBe(400);
      expect(existsSync(path)).toBe(false);
      expect(h.master.store.findRepo('cloned')).toBeUndefined();
    });

    it('takes a removed repo out of the related repos that had it, recording each', async () => {
      h = await harness();
      const api = await register('api');
      const lib = await register('lib');
      const web = await register('web', ['api', 'lib']);
      await call('PATCH', '/api/repos/demo', { related: ['lib', 'api'] });
      await call('PATCH', '/api/repos/api', { related: ['lib'] });

      expect((await call('DELETE', '/api/repos/api')).status).toBe(204);
      const store = h.master.store;
      expect(store.getRepo('demo').related).toEqual([lib.id]);
      expect(store.getRepo('web').related).toEqual([lib.id]);
      expect(store.getRepo('lib').related).toEqual([]);
      expect(
        store
          .listGlobalEventsOfType('repo.related_removed')
          .map((e) => e.data)
          .sort((a, b) => String(a.repo).localeCompare(String(b.repo))),
      ).toEqual([
        { repo: 'demo', repoId: h.repo.id, removed: api.id, removedName: 'api' },
        { repo: 'web', repoId: web.id, removed: api.id, removedName: 'api' },
      ]);

      // A repo with Runs stays, and so does every reference to it.
      await call('PATCH', '/api/repos/lib', { related: ['demo'] });
      h.run('anything');
      expect((await call('DELETE', '/api/repos/demo')).status).toBe(409);
      expect(store.getRepo('lib').related).toEqual([h.repo.id]);
      expect(store.listGlobalEventsOfType('repo.related_removed')).toHaveLength(2);
    });
  });

  describe("a repo's environment variables", () => {
    const SECRET = 'bar-5ecret-7f3c9e';
    const OTHER = 'baz-0ther-a81d2b';
    const fileMode = (path: string) => statSync(path).mode & 0o777;
    const envFile = (hh: Harness) => repoEnvFile(homePaths(hh.home), hh.repo.id);

    it('keeps them in a file of their own and answers their names only', async () => {
      h = await harness();
      expect((await call('GET', '/api/repos')).json[0].env).toEqual([]);

      const set = await call('PUT', '/api/repos/demo/env', { env: { FOO: SECRET } });
      expect(set.status).toBe(200);
      expect(set.json).toMatchObject({ name: 'demo', env: [{ name: 'FOO', set: true }] });
      expect(set.text).not.toContain(SECRET);
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ FOO: SECRET });

      const repos = await call('GET', '/api/repos');
      expect(repos.json[0].env).toEqual([{ name: 'FOO', set: true }]);
      expect(repos.text).not.toContain(SECRET);
      const config = await call('GET', '/api/config');
      expect(config.status).toBe(200);
      expect(config.text).not.toContain(SECRET);

      // Readable by the owner only, outside config.yaml and the database.
      expect(fileMode(envFile(h))).toBe(0o600);
      expect(fileMode(join(h.home, 'secrets'))).toBe(0o700);
      expect(readFileSync(join(h.home, 'config.yaml'), 'utf8')).not.toContain(SECRET);
      for (const file of readdirSync(join(h.home, 'data'))) {
        if (!file.startsWith('ares1.db')) continue;
        expect(readFileSync(join(h.home, 'data', file)).includes(SECRET), file).toBe(false);
      }

      // PATCH and POST answer the names too.
      const patched = await call('PATCH', '/api/repos/demo', { verifyCommands: ['true'] });
      expect(patched.json.env).toEqual([{ name: 'FOO', set: true }]);
      expect(patched.text).not.toContain(SECRET);
      const created = await call('POST', '/api/repos', { name: 'other', path: initRepo() });
      expect(created.status).toBe(201);
      expect(created.json.env).toEqual([]);
    });

    it('sets them as a whole: null keeps a value, a name left out is deleted', async () => {
      h = await harness();
      expect((await call('PUT', '/api/repos/demo/env', { env: { FOO: SECRET } })).status).toBe(200);
      const kept = await call('PUT', `/api/repos/${h.repo.id}/env`, {
        env: { FOO: null, BAR: OTHER },
      });
      expect(kept.status).toBe(200);
      // Sorted by name.
      expect(kept.json.env).toEqual([
        { name: 'BAR', set: true },
        { name: 'FOO', set: true },
      ]);
      expect(kept.text).not.toContain(SECRET);
      expect(kept.text).not.toContain(OTHER);
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ FOO: SECRET, BAR: OTHER });

      // A new value replaces the old one; FOO left out goes.
      const replaced = await call('PUT', '/api/repos/demo/env', { env: { BAR: 'new-value' } });
      expect(replaced.json.env).toEqual([{ name: 'BAR', set: true }]);
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ BAR: 'new-value' });

      // An empty value is a value; none at all deletes the file.
      await call('PUT', '/api/repos/demo/env', { env: { BAR: null, EMPTY: '' } });
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ BAR: 'new-value', EMPTY: '' });
      const none = await call('PUT', '/api/repos/demo/env', { env: {} });
      expect(none.status).toBe(200);
      expect(none.json.env).toEqual([]);
      expect(existsSync(envFile(h))).toBe(false);

      expect((await call('PUT', '/api/repos/nope/env', { env: {} })).status).toBe(404);
    });

    it('rejects reserved and invalid names and values, changing nothing, in Chinese and English', async () => {
      h = await harness();
      await call('PUT', '/api/repos/demo/env', { env: { FOO: SECRET } });
      const file = envFile(h);
      const before = readFileSync(file, 'utf8');
      const rejected = async (env: unknown) => {
        const res = await call('PUT', '/api/repos/demo/env', { env });
        expect(res.status, JSON.stringify(env)).toBe(400);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(res.text).not.toContain(SECRET);
        return res.json.error as string;
      };

      for (const name of ['GH_TOKEN', 'GITLAB_TOKEN', 'PORT', 'GIT_CONFIG_COUNT', 'ARES1_X']) {
        // Rejected even with valid variables beside it, which are not set either.
        expect(await rejected({ FOO: null, NEW: 'x', [name]: 'value' })).toContain(
          `变量名 ${name} 是保留的`,
        );
      }
      for (const name of ['1BAD', 'BAD-NAME', 'A B', '']) {
        expect(await rejected({ [name]: 'value' })).toContain('不合法');
      }
      expect(await rejected({ FOO: 'a\0b' })).toContain('变量 FOO 的值不能包含空字符');
      expect(await rejected({ FOO: 1 })).toContain('变量 FOO 的值应为字符串，或者 null');
      expect(await rejected({ FOO: null, NEW: null })).toContain(
        '仓库 demo 没有变量 NEW，没有原值可以保留',
      );
      await rejected('FOO=bar');
      await rejected(['FOO']);
      expect(
        (await call('PUT', '/api/repos/demo/env', { env: { FOO: 'x' }, extra: 1 })).status,
      ).toBe(400);
      expect((await call('PUT', '/api/repos/demo/env', {})).status).toBe(400);
      expect(readFileSync(file, 'utf8')).toBe(before);

      setLang('en');
      const english = [
        [{ GH_TOKEN: 'x' }, 'GH_TOKEN is reserved'],
        [{ PORT: 'x' }, 'PORT is reserved'],
        [{ '1BAD': 'x' }, '"1BAD" is not a valid variable name'],
        [{ FOO: 'a\0b' }, 'The value of FOO may not contain a null character'],
        [{ FOO: 1 }, 'The value of FOO should be a string, or null to keep the one it has'],
        [{ NEW: null }, 'Repo demo has no variable NEW, so there is no value to keep'],
        [{ NEW: null, OLD: null }, 'Repo demo has no variables NEW, OLD'],
      ] as const;
      for (const [env, message] of english) {
        const error = await rejected(env);
        expect(error).toContain(message);
        expect(error).not.toMatch(/[一-鿿]/);
      }
    });

    it('says which variables are wrong, each with its problem, for a form to show on its row', async () => {
      h = await harness();
      await call('PUT', '/api/repos/demo/env', { env: { FOO: SECRET } });
      const file = envFile(h);
      const before = readFileSync(file, 'utf8');
      const rejected = async (body: unknown) => {
        const res = await call('PUT', '/api/repos/demo/env', body);
        expect(res.status).toBe(400);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(res.text).not.toContain(SECRET);
        return res.json as RepoEnvRejected;
      };

      const invalid = await rejected({
        env: { FOO: null, OK: 'fine', GH_TOKEN: 'x', '1BAD': 'x', NUL: 'a\0b' },
      });
      // In the order of the body.
      expect(invalid.variables).toEqual([
        { name: 'GH_TOKEN', problem: repoEnvNameProblem('GH_TOKEN') },
        { name: '1BAD', problem: repoEnvNameProblem('1BAD') },
        { name: 'NUL', problem: repoEnvValueProblem('NUL', 'a\0b') },
      ]);
      expect(invalid.error).toContain('变量名 GH_TOKEN 是保留的');

      const missing = await rejected({ env: { FOO: null, GONE: null } });
      expect(missing.variables).toEqual([
        { name: 'GONE', problem: expect.stringContaining('仓库 demo 没有变量 GONE') },
      ]);
      expect(missing.error).toContain('仓库 demo 没有变量 GONE，没有原值可以保留');

      // The body as a whole is wrong: no variable to name.
      const whole = await rejected({ env: ['FOO'] });
      expect(whole.variables ?? []).toEqual([]);
      expect(whole.error).toBeTruthy();
    });

    it("refuses Gitea's token variables, and the one config.yaml's gitea.token_env names", async () => {
      h = await harness({
        config: 'gitea:\n  url: https://codeberg.org\n  token_env: MY_GITEA_PAT\n',
      });
      const res = await call('PUT', '/api/repos/demo/env', {
        env: { OK: 'fine', MY_GITEA_PAT: 'x', GITEA_TOKEN: 'y', FORGEJO_TOKEN: 'z' },
      });
      expect(res.status).toBe(400);
      expect((res.json as RepoEnvRejected).variables).toEqual([
        { name: 'MY_GITEA_PAT', problem: repoEnvNameProblem('MY_GITEA_PAT', ['MY_GITEA_PAT']) },
        { name: 'GITEA_TOKEN', problem: repoEnvNameProblem('GITEA_TOKEN') },
        { name: 'FORGEJO_TOKEN', problem: repoEnvNameProblem('FORGEJO_TOKEN') },
      ]);
      expect(res.json.error).toContain(
        '变量名 MY_GITEA_PAT 不能用：Master 从这个变量读 Gitea 的 API 令牌（config.yaml 的 gitea.token_env）',
      );
      expect(existsSync(envFile(h))).toBe(false);

      setLang('en');
      const english = await call('PUT', '/api/repos/demo/env', { env: { MY_GITEA_PAT: 'x' } });
      expect(english.status).toBe(400);
      expect(english.json.error).toContain(
        'MY_GITEA_PAT cannot be used: the Master reads the Gitea API token from this variable (gitea.token_env in config.yaml)',
      );
      expect(english.json.error).not.toMatch(/[一-鿿]/);
    });

    it('lets a repo have the name of a token variable when no gitea section names it', async () => {
      h = await harness();
      const res = await call('PUT', '/api/repos/demo/env', { env: { MY_GITEA_PAT: 'x' } });
      expect(res.status).toBe(200);
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ MY_GITEA_PAT: 'x' });
    });

    it('refuses __proto__, which JavaScript would drop silently, with a problem of its own', async () => {
      h = await harness();
      // Parsed from JSON text: an object literal would set the prototype instead of a key.
      const proto = () => JSON.parse('{"env":{"__proto__":"x"}}') as unknown;
      const res = await call('PUT', '/api/repos/demo/env', proto());
      expect(res.status).toBe(400);
      expect((res.json as RepoEnvRejected).variables).toEqual([
        { name: '__proto__', problem: repoEnvNameProblem('__proto__') },
      ]);
      expect(existsSync(envFile(h))).toBe(false);
      // Nor is it read from a file written by hand.
      mkdirSync(dirname(envFile(h)), { recursive: true });
      writeFileSync(envFile(h), '{"__proto__":"x","FOO":"bar"}');
      const warnings: string[] = [];
      const read = readRepoEnv(homePaths(h.home), h.repo.id, (w) => warnings.push(w));
      expect(Object.keys(read)).toEqual(['FOO']);
      expect(warnings.join('\n')).toContain('__proto__');

      setLang('en');
      const english = await call('PUT', '/api/repos/demo/env', proto());
      expect(english.json.error).toContain('__proto__ cannot be used');
      expect(english.json.error).not.toMatch(/[一-鿿]/);
    });

    it('deletes them with the repo, and keeps them while it cannot be removed', async () => {
      h = await harness();
      await call('PUT', '/api/repos/demo/env', { env: { FOO: SECRET } });
      const file = envFile(h);
      expect(existsSync(file)).toBe(true);

      // A repo with Runs stays, and so do its variables.
      h.run('anything');
      expect((await call('DELETE', '/api/repos/demo')).status).toBe(409);
      expect(readRepoEnv(homePaths(h.home), h.repo.id)).toEqual({ FOO: SECRET });

      const created = await call('POST', '/api/repos', { name: 'gone', path: initRepo() });
      await call('PUT', '/api/repos/gone/env', { env: { BAR: OTHER } });
      const goneFile = repoEnvFile(homePaths(h.home), created.json.id);
      expect(existsSync(goneFile)).toBe(true);
      expect((await call('DELETE', '/api/repos/gone')).status).toBe(204);
      expect(existsSync(goneFile)).toBe(false);
      // Only its own.
      expect(existsSync(file)).toBe(true);
    });
  });

  describe("a repo's secret files", () => {
    const TOKEN = 'tok-5ecret-file-4e2a91';
    const ENV = `# local\nexport TOKEN="${TOKEN}"\n`;
    const JSON_KEY = 'json-5ecret-b37c0d';
    const JSON_FILE = `{"key": "${JSON_KEY}"}\n`;
    const fileMode = (path: string) => statSync(path).mode & 0o777;
    const filesFile = (hh: Harness) => repoFilesFile(homePaths(hh.home), hh.repo.id);
    const saved = (hh: Harness) => readRepoFiles(homePaths(hh.home), hh.repo.id);
    const noContent = (text: string) => {
      for (const secret of [TOKEN, JSON_KEY, 'export TOKEN', '# local']) {
        expect(text).not.toContain(secret);
      }
    };

    it('keeps them in a file of their own and answers their paths only', async () => {
      h = await harness();
      expect((await call('GET', '/api/repos')).json[0].files).toEqual([]);

      const set = await call('PUT', '/api/repos/demo/files', {
        files: { 'config/local.json': JSON_FILE, '.env': ENV },
      });
      expect(set.status).toBe(200);
      // Sorted by path, the variables left as they were.
      expect(set.json).toMatchObject({
        name: 'demo',
        env: [],
        files: [{ path: '.env' }, { path: 'config/local.json' }],
      });
      expect(Object.keys(set.json.files[0])).toEqual(['path']);
      noContent(set.text);
      expect(saved(h)).toEqual({ '.env': ENV, 'config/local.json': JSON_FILE });

      const repos = await call('GET', '/api/repos');
      expect(repos.json[0].files).toEqual([{ path: '.env' }, { path: 'config/local.json' }]);
      noContent(repos.text);
      const config = await call('GET', '/api/config');
      expect(config.status).toBe(200);
      noContent(config.text);
      const patched = await call('PATCH', '/api/repos/demo', { verifyCommands: ['true'] });
      expect(patched.json.files).toEqual([{ path: '.env' }, { path: 'config/local.json' }]);
      noContent(patched.text);
      const created = await call('POST', '/api/repos', { name: 'other', path: initRepo() });
      expect(created.status).toBe(201);
      expect(created.json.files).toEqual([]);

      // Readable by the owner only, outside config.yaml, the database and the repo.
      expect(fileMode(filesFile(h))).toBe(0o600);
      expect(fileMode(join(h.home, 'secrets'))).toBe(0o700);
      expect(readFileSync(join(h.home, 'config.yaml'), 'utf8')).not.toContain(TOKEN);
      for (const file of readdirSync(join(h.home, 'data'))) {
        if (!file.startsWith('ares1.db')) continue;
        expect(readFileSync(join(h.home, 'data', file)).includes(TOKEN), file).toBe(false);
      }
      expect(existsSync(join(h.repoDir, '.env'))).toBe(false);
    });

    it('sets and deletes the paths it is given, leaving the others as they are', async () => {
      h = await harness();
      await call('PUT', '/api/repos/demo/files', { files: { '.env': ENV } });
      const added = await call('PUT', `/api/repos/${h.repo.id}/files`, {
        files: { 'config/local.json': JSON_FILE },
      });
      expect(added.status).toBe(200);
      expect(saved(h)).toEqual({ '.env': ENV, 'config/local.json': JSON_FILE });

      // A new content replaces the old one; an empty one is a content.
      await call('PUT', '/api/repos/demo/files', { files: { '.env': 'MODE=dev\n' } });
      expect(saved(h)).toEqual({ '.env': 'MODE=dev\n', 'config/local.json': JSON_FILE });
      await call('PUT', '/api/repos/demo/files', { files: { 'config/local.json': '' } });
      expect(saved(h)).toEqual({ '.env': 'MODE=dev\n', 'config/local.json': '' });

      // Null deletes; null for a path without a file is let be.
      const deleted = await call('PUT', '/api/repos/demo/files', {
        files: { '.env': null, 'never/there': null },
      });
      expect(deleted.status).toBe(200);
      expect(deleted.json.files).toEqual([{ path: 'config/local.json' }]);
      expect(saved(h)).toEqual({ 'config/local.json': '' });
      const unchanged = await call('PUT', '/api/repos/demo/files', { files: {} });
      expect(unchanged.status).toBe(200);
      expect(saved(h)).toEqual({ 'config/local.json': '' });

      // None left: no file either.
      const none = await call('PUT', '/api/repos/demo/files', {
        files: { 'config/local.json': null },
      });
      expect(none.json.files).toEqual([]);
      expect(existsSync(filesFile(h))).toBe(false);

      expect((await call('PUT', '/api/repos/nope/files', { files: {} })).status).toBe(404);
    });

    it('refuses paths outside the worktree, into .git or taken on the target branch, saving nothing', async () => {
      h = await harness();
      // On the target branch: a file, a directory and a symlink.
      writeFile(join(h.repoDir, 'lib', 'index.js'), 'export {};\n');
      symlinkSync('README.md', join(h.repoDir, 'linked'));
      git(h.repoDir, 'add', '-A');
      git(h.repoDir, 'commit', '-q', '-m', 'files');
      // Committed on another branch only: free on the target branch.
      git(h.repoDir, 'checkout', '-q', '-b', 'side');
      writeFile(join(h.repoDir, 'side.env'), 'x\n');
      git(h.repoDir, 'add', '-A');
      git(h.repoDir, 'commit', '-q', '-m', 'side');
      git(h.repoDir, 'checkout', '-q', 'main');

      await call('PUT', '/api/repos/demo/files', { files: { '.env': ENV } });
      const file = filesFile(h);
      let before = readFileSync(file, 'utf8');
      const rejected = async (files: unknown, body: unknown = { files }) => {
        const res = await call('PUT', '/api/repos/demo/files', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(readFileSync(file, 'utf8')).toBe(before);
        noContent(res.text);
        expect(res.text).not.toContain(JSON_KEY);
        return res.json.error as string;
      };

      // Each rejected even with a valid path beside it, which is not saved either.
      expect(await rejected({ 'new.json': JSON_FILE, '../x': 'y' })).toContain('"../x"');
      expect(await rejected({ 'new.json': JSON_FILE, '.git/config': 'y' })).toContain(
        '不能落进 .git',
      );
      expect(await rejected({ 'new.json': JSON_FILE, '.GIT/hooks/pre-commit': 'y' })).toContain(
        '.GIT/hooks/pre-commit',
      );
      for (const path of ['/etc/passwd', 'a//b', 'a\\b', '']) {
        expect(await rejected({ [path]: 'y' })).not.toBe('');
      }
      const committed = await rejected({ 'new.json': JSON_FILE, 'README.md': 'y' });
      expect(committed).toContain('目标分支 main');
      expect(committed).toContain('README.md 是已经提交的文件');
      expect(committed).toContain('什么都没有改');
      expect(await rejected({ lib: 'y' })).toContain('lib 是已经提交的目录');
      expect(await rejected({ 'lib/index.js': 'y' })).toContain('lib/index.js 是已经提交的文件');
      expect(await rejected({ linked: 'y' })).toContain('linked 是已经提交的文件');
      expect(await rejected({ 'README.md/x': 'y', 'linked/y': 'z' })).toBe(
        '仓库 demo 的目标分支 main 上已经有以下路径，私密文件不能放在那里：README.md/x 的上级 README.md 是已经提交的文件；linked/y 的上级 linked 是已经提交的文件；什么都没有改',
      );
      // Two paths that cannot be in one worktree, one of them registered already.
      expect(await rejected({ 'config/local.json': JSON_FILE, config: 'x' })).toContain(
        '私密文件 config/local.json 会在 config 这个目录里',
      );
      expect(await rejected({ '.ENV': JSON_FILE })).toContain('只有大小写不同');
      // Contents.
      expect(await rejected({ '.env': 1 })).toContain('的内容应为字符串，或者 null');
      expect(await rejected({ '.env': `${JSON_KEY}\0` })).toContain('不能包含空字符');
      // Bodies.
      await rejected('.env');
      await rejected(['.env']);
      await rejected(undefined, {});
      await rejected(undefined, { files: {}, extra: 1 });

      // Deleting a path the branch has committed is no conflict; so is a path another branch has.
      const side = await call('PUT', '/api/repos/demo/files', {
        files: { 'side.env': JSON_FILE, 'README.md': null },
      });
      expect(side.status).toBe(200);
      expect(saved(h)).toEqual({ '.env': ENV, 'side.env': JSON_FILE });
      before = readFileSync(file, 'utf8');

      setLang('en');
      const english = [
        [{ '../x': 'y' }, 'The secret file path "../x" may not have . or .. as a part'],
        [{ '.git/config': 'y' }, 'may not lead into .git'],
        [
          { 'README.md': 'y' },
          'This path is taken on the target branch main of repo demo, so no secret file can go there: README.md is a committed file; nothing was changed',
        ],
        [
          { 'README.md/x': 'y', lib: 'y' },
          'These paths are taken on the target branch main of repo demo',
        ],
        [{ 'README.md/x': 'y' }, 'README.md, which README.md/x would be in, is a committed file'],
        [{ lib: 'y' }, 'lib is a committed directory'],
        [
          { '.env/x': 'y' },
          'The secret file .env/x would be in .env, which is a secret file itself',
        ],
        [{ '.ENV': 'y' }, 'The secret files .env and .ENV differ in case only'],
        [{ '.env': 1 }, 'should be a string, or null to delete the file'],
      ] as const;
      for (const [files, message] of english) {
        const error = await rejected(files);
        expect(error).toContain(message);
        expect(error).not.toMatch(/[一-鿿]/);
      }
    });

    it('answers 409 when the target branch cannot be read, saving nothing', async () => {
      h = await harness();
      git(h.repoDir, 'checkout', '-q', '-b', 'other');
      git(h.repoDir, 'branch', '-q', '-D', 'main');
      const res = await call('PUT', '/api/repos/demo/files', { files: { '.env': ENV } });
      expect(res.status).toBe(409);
      expect(res.json.error).toContain('读不到仓库 demo 目标分支 main 上的文件');
      expect(existsSync(filesFile(h))).toBe(false);
      // Deleting checks no branch.
      expect((await call('PUT', '/api/repos/demo/files', { files: { '.env': null } })).status).toBe(
        200,
      );
    });

    it("removes a deleted file from the worktrees of the repo's Runs, whose commits would have it otherwise", async () => {
      h = await harness();
      const seen: string[] = [];
      const deleted: number[] = [];
      h.scripts.coder = async (ctx) => {
        seen.push(readFileSync(join(ctx.input.workdir, '.env'), 'utf8'));
        // Deleted while the agent works: the test repo ignores nothing, so a .env left in the
        // worktree would go into the commit made after it.
        deleted.push(
          (await call('PUT', '/api/repos/demo/files', { files: { '.env': null } })).status,
        );
        writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
        return done();
      };
      await call('PUT', '/api/repos/demo/files', {
        files: { '.env': ENV, 'config/local.json': JSON_FILE },
      });
      const id = h.run('加功能').id;
      await h.waitStatus(id, 'waiting_approval');
      expect(seen).toEqual([ENV]);
      expect(deleted).toEqual([200]);
      const run = h.master.store.getRun(id);
      const committed = git(
        h.repoDir,
        'log',
        '--name-only',
        '--format=',
        `${run.baseCommit}..${run.branch}`,
      ).split('\n');
      expect(committed).toContain('feature.txt');
      expect(committed).not.toContain('.env');
      expect(committed).not.toContain('config/local.json');
      // Gone from the worktree; the file still registered stays.
      const worktree = run.worktreePath as string;
      expect(existsSync(join(worktree, '.env'))).toBe(false);
      expect(readFileSync(join(worktree, 'config', 'local.json'), 'utf8')).toBe(JSON_FILE);
    });

    it('deletes them with the repo, and keeps them while it cannot be removed', async () => {
      h = await harness();
      await call('PUT', '/api/repos/demo/files', { files: { '.env': ENV } });
      const file = filesFile(h);
      expect(existsSync(file)).toBe(true);

      // A repo with Runs stays, and so do its files.
      h.run('anything');
      expect((await call('DELETE', '/api/repos/demo')).status).toBe(409);
      expect(saved(h)).toEqual({ '.env': ENV });

      const created = await call('POST', '/api/repos', { name: 'gone', path: initRepo() });
      await call('PUT', '/api/repos/gone/env', { env: { FOO: 'bar' } });
      await call('PUT', '/api/repos/gone/files', { files: { '.env': ENV } });
      const goneFiles = repoFilesFile(homePaths(h.home), created.json.id);
      const goneEnv = repoEnvFile(homePaths(h.home), created.json.id);
      expect(existsSync(goneFiles)).toBe(true);
      expect(existsSync(goneEnv)).toBe(true);
      expect((await call('DELETE', '/api/repos/gone')).status).toBe(204);
      expect(existsSync(goneFiles)).toBe(false);
      expect(existsSync(goneEnv)).toBe(false);
      // Only its own.
      expect(existsSync(file)).toBe(true);
    });
  });

  it('reads the templates a repo keeps when it is registered, changed or deleted', async () => {
    h = await harness();
    const dir = initRepo();
    const commitWorkflow = (name: string) => {
      writeFile(
        join(dir, '.ares1', 'workflows', 'x.yaml'),
        TEST_WORKFLOW_YAML.replace('id: dev', 'id: x').replace('name: 测试流程', `name: ${name}`),
      );
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', name);
    };
    commitWorkflow('主干的流程');
    git(dir, 'checkout', '-q', '-b', 'next');
    commitWorkflow('next 的流程');
    git(dir, 'checkout', '-q', 'main');
    const master = h.master;
    const name = () => findTemplate(master.config, 'mine', 'x')?.template.name;

    const created = await call('POST', '/api/repos', { name: 'mine', path: dir });
    expect(created.status).toBe(201);
    expect(name()).toBe('主干的流程');
    expect(findTemplate(master.config, 'demo', 'x')).toBeNull();
    expect((await call('PATCH', '/api/repos/mine', { targetBranch: 'next' })).status).toBe(200);
    expect(name()).toBe('next 的流程');
    expect((await call('DELETE', '/api/repos/mine')).status).toBe(204);
    expect(name()).toBeUndefined();
    expect(master.config.repoTemplates.has('mine')).toBe(false);
  });

  it('detects commands from the files committed on the target branch, not the worktree', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc', test: 'vitest run' } }),
    );
    writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFile(join(dir, 'go.mod'), 'module demo\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'node and go');
    const commit = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'rust');
    writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc', test: 'vitest run', dev: 'vite' } }),
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'rust');
    const rustCommit = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    // Uncommitted and untracked changes in the worktree play no part.
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ scripts: { lint: 'eslint' }, packageManager: 'yarn@1.22.0' }),
    );
    writeFile(join(dir, 'pyproject.toml'), '[project]\nname = "demo"\n');
    writeFile(join(dir, 'Makefile'), 'test:\n\tgo test ./...\n');
    git(dir, 'rm', '-q', '--cached', 'go.mod');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);

    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      branch: 'main',
      commit,
      setup: ['pnpm install --frozen-lockfile', 'go mod download'],
      verify: ['pnpm build', 'pnpm test', 'go build ./...', 'go vet ./...', 'go test ./...'],
      serve: null,
      envVars: null,
      image: null,
      imageSkipped: [],
      basis: [
        expect.stringContaining('Node（pnpm）'),
        'Go：go.mod',
        '没有建议启动命令：package.json 的 scripts 里没有 dev、start；从 go.mod 看不出服务怎么起；项目要起服务时请按实际情况填写',
      ],
    } satisfies RepoDetection);
    // Saves nothing.
    expect(h.master.store.getRepo('mine')).toMatchObject({ verifyCommands: [], setupCommands: [] });

    // Another target branch is read from its own commit.
    expect((await call('PATCH', '/api/repos/mine', { targetBranch: 'rust' })).status).toBe(200);
    const rust = (await call('GET', '/api/repos/mine/detect')).json as RepoDetection;
    expect(rust.commit).toBe(rustCommit);
    expect(rust.setup).toEqual([
      'pnpm install --frozen-lockfile',
      'go mod download',
      'cargo fetch',
    ]);
    // The dev script committed there suggests the start command, which has its own basis.
    expect(rust.serve).toEqual({
      command: 'pnpm dev',
      readyPath: '/',
      basis: expect.stringContaining('scripts 里有 dev'),
    });
    expect(rust.basis).toHaveLength(3);
  });

  it('detects nothing in a repo without project files, and says so in English', async () => {
    h = await harness();
    setLang('en');
    const res = await call('GET', '/api/repos/demo/detect');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ branch: 'main', setup: [], verify: [] });
    const basis = (res.json as RepoDetection).basis;
    expect(basis).toHaveLength(1);
    expect(basis[0]).toMatch(/^No project file recognised/);
    expect(basis[0]).not.toMatch(/[一-鿿]/);
    // No example env file: no variables, and no line on them.
    expect((res.json as RepoDetection).envVars).toBeNull();
    // No devcontainer.json or version file: no image, and no file to say anything of.
    expect((res.json as RepoDetection).image).toBeNull();
    expect((res.json as RepoDetection).imageSkipped).toEqual([]);
  });

  it('suggests the image of the devcontainer.json committed on the target branch', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(
      join(dir, '.devcontainer', 'devcontainer.json'),
      [
        '{',
        '  // The image the dev container uses.',
        '  "name": "demo",',
        '  "image": "mcr.microsoft.com/devcontainers/go:1-1.22-bookworm",',
        '}',
        '',
      ].join('\n'),
    );
    writeFile(join(dir, '.nvmrc'), '20\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'devcontainer');
    // Uncommitted changes in the worktree play no part.
    writeFile(join(dir, '.devcontainer', 'devcontainer.json'), '{ "image": "golang:1.23" }\n');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);

    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    expect((res.json as RepoDetection).image).toEqual({
      image: 'mcr.microsoft.com/devcontainers/go:1-1.22-bookworm',
      basis:
        '`.devcontainer/devcontainer.json` 的 image 字段是 `mcr.microsoft.com/devcontainers/go:1-1.22-bookworm`，和项目的开发容器用同一个镜像',
    });
    // The rest of the detection is as it was.
    expect(res.json).toMatchObject({ setup: [], verify: [], serve: null, envVars: null });

    setLang('en');
    const en = (await call('GET', '/api/repos/mine/detect')).json as RepoDetection;
    expect(en.image?.basis).toMatch(/^The image field of `\.devcontainer\/devcontainer\.json`/);
    expect(en.image?.basis).not.toMatch(/[一-鿿]/);
  });

  it('does not read a committed devcontainer.json or version file that is a symlink', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(join(dir, 'config', 'devcontainer.json'), '{ "image": "golang:1.22" }\n');
    writeFile(join(dir, 'config', 'nvmrc'), '20\n');
    symlinkSync('config', join(dir, '.devcontainer'));
    symlinkSync('config/devcontainer.json', join(dir, '.devcontainer.json'));
    symlinkSync('config/nvmrc', join(dir, '.nvmrc'));
    writeFile(join(dir, '.python-version'), '3.12.4\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'linked');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);

    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    // Only the regular .python-version is read.
    expect((res.json as RepoDetection).image).toEqual({
      image: 'python:3.12',
      basis: '`.python-version` 指定 Python `3.12.4`，用 Docker 官方的 `python:3.12` 镜像',
    });

    git(dir, 'rm', '-q', '.python-version');
    git(dir, 'commit', '-q', '-m', 'no python');
    // The symlinks are not read, so there is nothing to say of them.
    expect((await call('GET', '/api/repos/mine/detect')).json).toMatchObject({
      image: null,
      imageSkipped: [],
    });
  });

  it('says why the files committed on the target branch suggest no image', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(join(dir, '.nvmrc'), 'lts/*\n');
    writeFile(join(dir, '.devcontainer.json'), '{ "build": { "dockerfile": "Dockerfile" } }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'no exact version');
    // Uncommitted changes in the worktree play no part.
    writeFile(join(dir, '.nvmrc'), '20\n');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);

    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      image: null,
      imageSkipped: [
        '`.devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段',
        '`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本',
      ],
    });

    // In the Master's language.
    setLang('en');
    const en = (await call('GET', '/api/repos/mine/detect')).json as RepoDetection;
    expect(en.imageSkipped).toEqual([
      '`.devcontainer.json` builds its image from a Dockerfile and has no image field',
      "`.nvmrc`'s `lts/*` names no exact Node version",
    ]);

    // With an image suggested, the files before it that gave none, as its basis says.
    git(dir, 'commit', '-q', '-am', 'node 20');
    const node = (await call('GET', '/api/repos/mine/detect')).json as RepoDetection;
    expect(node.image?.image).toBe('node:20');
    expect(node.imageSkipped).toEqual([
      '`.devcontainer.json` builds its image from a Dockerfile and has no image field',
    ]);
  });

  it('lists the variables of the example env file committed on the target branch', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(join(dir, 'go.mod'), 'module demo\n');
    writeFile(join(dir, '.env.example'), '# 数据库连接串\nDATABASE_URL=\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'env example');
    const commit = git(dir, 'rev-parse', 'HEAD');
    // Uncommitted changes and untracked files in the worktree play no part.
    writeFile(join(dir, '.env.example'), 'DATABASE_URL=postgres://localhost/demo\nAPI_KEY=\n');
    writeFile(join(dir, '.env.sample'), 'OTHER=1\n');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);

    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      branch: 'main',
      commit,
      setup: ['go mod download'],
      verify: ['go build ./...', 'go vet ./...', 'go test ./...'],
      serve: null,
      envVars: { names: ['DATABASE_URL'], file: '.env.example' },
      image: null,
      imageSkipped: [],
      basis: [
        'Go：go.mod',
        '没有建议启动命令：从 go.mod 看不出服务怎么起；项目要起服务时请按实际情况填写',
        '环境变量：`.env.example` 列了 DATABASE_URL，环境变量表单里会列出它们，标出还没登记的',
      ],
    } satisfies RepoDetection);

    // Registering the variable changes nothing detected: whether it is registered is the
    // dashboard's to tell.
    expect(
      (await call('PUT', '/api/repos/mine/env', { env: { DATABASE_URL: 'postgres://x' } })).status,
    ).toBe(200);
    const again = (await call('GET', '/api/repos/mine/detect')).json as RepoDetection;
    expect(again.envVars).toEqual({ names: ['DATABASE_URL'], file: '.env.example' });
    expect(JSON.stringify(again)).not.toContain('postgres://');
  });

  it('answers 404 for an unknown repo and 409 when the target branch cannot be read', async () => {
    h = await harness();
    const missing = await call('GET', '/api/repos/nope/detect');
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBeTruthy();

    const dir = initRepo();
    git(dir, 'checkout', '-q', '-b', 'gone');
    expect(
      (await call('POST', '/api/repos', { name: 'mine', path: dir, targetBranch: 'gone' })).status,
    ).toBe(201);
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'branch', '-q', '-D', 'gone');
    setLang('en');
    const unreadable = await call('GET', '/api/repos/mine/detect');
    expect(unreadable.status).toBe(409);
    // git's own output follows the colon, in whatever language git speaks here.
    expect(unreadable.json.error).toMatch(
      /^Could not read the files on the target branch gone of repo mine: git rev-parse /,
    );
  });

  it('says a committed package.json symlink was not read', async () => {
    h = await harness();
    const dir = initRepo();
    writeFile(join(dir, 'app', 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    symlinkSync('app/package.json', join(dir, 'package.json'));
    writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'linked package.json');
    expect((await call('POST', '/api/repos', { name: 'mine', path: dir })).status).toBe(201);
    const res = await call('GET', '/api/repos/mine/detect');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      setup: ['pnpm install --frozen-lockfile'],
      verify: [],
      serve: null,
      basis: [
        'Node（pnpm）：package.json，有 `pnpm-lock.yaml`；package.json 是符号链接，没有读它的内容，没有生成检查命令',
        '没有建议启动命令：package.json 是符号链接，没有读它的 scripts；项目要起服务时请按实际情况填写',
      ],
    });
  });

  it('has no endpoint for creating runs: they only come from GitHub issues', async () => {
    h = await harness();
    const created = await call('POST', '/api/runs', { repo: 'demo', template: 'dev', goal: 'g' });
    expect(created.status).toBe(404);
    expect(created.json.error).toBe('接口不存在');
    expect(h.master.store.listRuns()).toEqual([]);
    expect((await call('GET', '/api/runs')).json).toEqual([]);
  });

  it('reports system notifications only when enabled and the platform supports them', async () => {
    const systemNotify = async (platform: NodeJS.Platform, on: boolean) => {
      h = await harness({
        config: on ? 'notify:\n  system: true\n' : undefined,
        master: { platform },
      });
      const health = await call('GET', '/api/health');
      await h.close();
      h = undefined;
      return health.json.systemNotify;
    };
    expect(await systemNotify('darwin', true)).toBe(true);
    expect(await systemNotify('linux', true)).toBe(true);
    // Elsewhere the Master cannot send them, so the dashboard keeps sending its own.
    expect(await systemNotify('win32', true)).toBe(false);
    expect(await systemNotify('linux', false)).toBe(false);
  });

  it('reports whether a webhook is set, never its address or headers', async () => {
    h = await harness();
    expect((await call('GET', '/api/health')).json.webhookNotify).toBe(false);
    await h.close();
    h = undefined;
    h = await harness({
      config:
        'notify:\n  webhook:\n    url: https://ntfy.sh/topic-tk_secret\n    headers: { Authorization: Bearer tk_hidden }\n',
      master: { platform: 'win32' },
    });
    const health = await call('GET', '/api/health');
    expect(health.json).toMatchObject({ webhookNotify: true, systemNotify: false });
    expect(health.text).not.toContain('ntfy');
    expect(health.text).not.toContain('tk_');
  });

  it('reports whether the machine is kept from sleeping, and why not', async () => {
    const keepAwake = fakeKeepAwake();
    h = await harness({ master: { keepAwake: keepAwake.system, watchConfig: false } });
    const t = h;
    const state = async () => ((await call('GET', '/api/health')).json as HealthView).keepAwake;
    expect(await state()).toEqual({ state: 'active', reason: null, program: 'caffeinate' });
    t.master.engine.setWorking(false);
    expect(await state()).toEqual({ state: 'off', reason: 'not_working', program: 'caffeinate' });
    t.master.engine.setWorking(true);
    writeFile(join(t.home, 'config.yaml'), 'keep_awake: false\n');
    expect(t.master.configWatcher.reload()).toBe(true);
    expect(await state()).toEqual({ state: 'off', reason: 'disabled', program: 'caffeinate' });
    // The program ended by itself: waiting to start it again.
    writeFile(join(t.home, 'config.yaml'), 'keep_awake: true\n');
    expect(t.master.configWatcher.reload()).toBe(true);
    keepAwake.running()[0]?.exit(1);
    expect(await state()).toEqual({ state: 'off', reason: 'restarting', program: 'caffeinate' });
    await t.close();
    h = undefined;

    h = await harness({ master: { keepAwake: fakeKeepAwake({ platform: 'win32' }).system } });
    expect(await state()).toEqual({
      state: 'unavailable',
      reason: 'unsupported_platform',
      program: null,
    });
    await h.close();
    h = undefined;
    h = await harness({ master: { keepAwake: fakeKeepAwake({ findProgram: () => null }).system } });
    expect(await state()).toEqual({
      state: 'unavailable',
      reason: 'program_missing',
      program: 'caffeinate',
    });
  });

  it('reports the room left on each disk and whether it is low', async () => {
    const disks = fakeDiskProbe();
    h = await harness({ master: { diskProbe: disks.probe } });
    const t = h;
    const other = initRepo();
    t.master.store.createRepo({
      name: 'other',
      path: other,
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    disks.mount(other, 2);
    disks.room(GiB, 2, 64 * GiB);
    await t.master.diskWatch.check();
    const health: HealthView = (await call('GET', '/api/health')).json;
    const [low] = t.master.store.listGlobalEventsOfType('master.disk_low');
    expect(health.disks).toEqual([
      {
        key: t.home,
        paths: [t.home, join(t.home, 'worktrees'), join(t.home, 'tmp'), t.repoDir],
        freeBytes: 100 * GiB,
        totalBytes: 500 * GiB,
        low: false,
        lowSince: null,
      },
      {
        key: other,
        paths: [other],
        freeBytes: GiB,
        totalBytes: 64 * GiB,
        low: true,
        lowSince: low?.ts,
      },
    ]);
    expect(low?.data).toMatchObject({ key: other, freeBytes: GiB, totalBytes: 64 * GiB });

    // Fine again: not low, and one disk once the repo is on the data directory's.
    disks.room(6 * GiB, 2);
    await t.master.diskWatch.check();
    expect(((await call('GET', '/api/health')).json as HealthView).disks[1]).toMatchObject({
      key: other,
      freeBytes: 6 * GiB,
      low: false,
      lowSince: null,
    });
    expect(t.master.store.listGlobalEventsOfType('master.disk_ok')).toHaveLength(1);
    disks.mount(other, 1);
    await t.master.diskWatch.check();
    const one: HealthView = (await call('GET', '/api/health')).json;
    expect(one.disks.map((d) => d.paths)).toEqual([
      [t.home, join(t.home, 'worktrees'), join(t.home, 'tmp'), t.repoDir, other],
    ]);
  });

  it('reports every executing Run, one per repo, and the first as activeRun', async () => {
    h = await harness();
    const t = h;
    const idle: HealthView = (await call('GET', '/api/health')).json;
    expect(idle).toMatchObject({ activeRun: null, activeRuns: [] });
    t.master.store.createRepo({
      name: 'other',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    // The coders run until they are stopped.
    t.scripts.coder = (ctx) =>
      new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(done())));
    const first = t.run();
    const second = t.master.engine.createRun({ repo: 'other', template: 'dev', goal: 'g' });
    const third = t.run('同一个仓库的第二个');
    await waitFor(() => t.fake.calls.length === 2, 'both coders to start');
    const busy: HealthView = (await call('GET', '/api/health')).json;
    expect(busy).toMatchObject({ activeRun: first.id, activeRuns: [first.id, second.id] });
    expect(busy.activeRuns).not.toContain(third.id);

    await t.master.engine.pause(first.id);
    await waitFor(() => t.fake.calls.length === 3, 'the next coder to start');
    const paused: HealthView = (await call('GET', '/api/health')).json;
    // The repo's next Run takes its slot, after the other repo's Run.
    expect(paused).toMatchObject({ activeRun: second.id, activeRuns: [second.id, third.id] });
  });

  it('reports up to concurrency.per_repo executing Runs of a repo', async () => {
    h = await harness({ config: 'concurrency: { per_repo: 2 }\n' });
    const t = h;
    t.scripts.coder = (ctx) =>
      new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(done())));
    const runs = [t.run('一'), t.run('二'), t.run('三')];
    await waitFor(() => t.fake.calls.length === 2, 'two coders to start');
    const busy: HealthView = (await call('GET', '/api/health')).json;
    expect(busy).toMatchObject({ activeRun: runs[0]?.id, activeRuns: [runs[0]?.id, runs[1]?.id] });
    const config: ConfigView = (await call('GET', '/api/config')).json;
    expect(config.perRepo).toBe(2);
    expect(config.maxRuns).toBeNull();
    // Without max_runs, no queued Run waits for the total.
    const list: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(list.map((r) => r.waitingForMaxRuns)).toEqual([false, false, false]);
  });

  it('reports concurrency.max_runs and the Runs queued because of it', async () => {
    h = await harness({ config: 'concurrency: { per_repo: 2, max_runs: 1 }\n' });
    const t = h;
    t.scripts.coder = (ctx) =>
      new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(done())));
    const first = t.run('一');
    const second = t.run('二');
    await waitFor(() => t.fake.calls.length === 1, 'the first coder to start');
    const config: ConfigView = (await call('GET', '/api/config')).json;
    expect(config).toMatchObject({ perRepo: 2, maxRuns: 1 });
    const health: HealthView = (await call('GET', '/api/health')).json;
    expect(health.activeRuns).toEqual([first.id]);

    // The repo has room for the second, the total does not.
    const waiting = (id: string) =>
      call('GET', `/api/runs/${id}`).then((r) => r.json.waitingForMaxRuns);
    expect(await waiting(first.id)).toBe(false);
    expect(await waiting(second.id)).toBe(true);
    const list: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(Object.fromEntries(list.map((r) => [r.id, r.waitingForMaxRuns]))).toEqual({
      [first.id]: false,
      [second.id]: true,
    });

    // Paused, it waits for the human, not for the total.
    await t.master.engine.pause(second.id);
    expect(await waiting(second.id)).toBe(false);
    t.master.engine.resume(second.id);
    expect(await waiting(second.id)).toBe(true);

    // The first ending makes room: the second starts and waits no more.
    await t.master.engine.cancel(first.id);
    await waitFor(() => t.fake.calls.length === 2, 'the second coder to start');
    expect(await waiting(second.id)).toBe(false);
  });

  it('reports the Run a queued Run waits for, expected to change the same paths', async () => {
    h = await harness({
      config: 'concurrency: { per_repo: 2 }\n',
      agents: ASSESS_AGENTS_YAML,
      workflow: ASSESS_WORKFLOW_YAML,
    });
    const t = h;
    let coding = 0;
    // The coders run until they are stopped.
    t.scripts.coder = (ctx) => {
      coding++;
      return new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(done())));
    };
    t.scripts.assessor = async (ctx) => {
      if (ctx.input.prompt.includes('目标甲')) return assessment('go', { touches: ['src/engine'] });
      // Assessed once the first codes, so that the first goes ahead.
      await waitFor(() => coding === 1, 'the first coder');
      return assessment('go', { touches: ['src', 'docs'] });
    };
    const first = t.run('目标甲');
    const second = t.run('目标乙');
    await waitFor(
      () =>
        t.master.store.getRun(second.id).status === 'queued' &&
        t.master.store.listEvents(second.id).some((e) => e.type === 'run.waiting_conflict'),
      'the second to wait for the first',
    );

    const waiting = (id: string): Promise<ConflictWait | null> =>
      call('GET', `/api/runs/${id}`).then((r) => r.json.waitingForConflict);
    expect(await waiting(first.id)).toBeNull();
    expect(await waiting(second.id)).toEqual({ runId: first.id, paths: ['src/engine'] });
    const list: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(Object.fromEntries(list.map((r) => [r.id, r.waitingForConflict]))).toEqual({
      [first.id]: null,
      [second.id]: { runId: first.id, paths: ['src/engine'] },
    });
    // It waits for the Run it overlaps, not for room.
    expect(list.map((r) => r.waitingForMaxRuns)).toEqual([false, false]);

    // The first ending, the second goes on and waits no more.
    await t.master.engine.cancel(first.id);
    await waitFor(() => coding === 2, 'the second coder to start');
    expect(await waiting(second.id)).toBeNull();
    const after: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(after.map((r) => r.waitingForConflict)).toEqual([null, null]);
  });

  it("reports a queued Run waiting for its repo's target branch to be fixed, and on what", async () => {
    h = await harness();
    const t = h;
    const { store, engine } = t.master;
    const broken = store.event(null, 'repo.target_broken', {
      repo: 'demo',
      commit: 'abc1234def',
      phase: 'verify',
      command: 'npm test',
      outputTail: '1 failing',
    });
    const run = t.run('目标');
    await waitFor(
      () => store.listEvents(run.id).some((e) => e.type === 'run.waiting_target'),
      'the Run to wait for main',
    );
    const wait: TargetWait = {
      repo: 'demo',
      commit: 'abc1234def',
      phase: 'verify',
      command: 'npm test',
      since: broken.ts,
    };
    const detail = await call('GET', `/api/runs/${run.id}`);
    expect(detail.json.run.status).toBe('queued');
    expect(detail.json).toMatchObject({
      waitingForTarget: wait,
      rateLimited: null,
      waitingForMaxRuns: false,
      waitingForConflict: null,
    });
    // The Run list says the same, for the Home page's card.
    const list: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(list.find((r) => r.id === run.id)?.waitingForTarget).toEqual(wait);

    // Paused, it waits for the human, not for main.
    expect((await call('POST', `/api/runs/${run.id}/pause`)).json.status).toBe('paused');
    expect((await call('GET', `/api/runs/${run.id}`)).json.waitingForTarget).toBeNull();
    await engine.cancel(run.id);

    // Once main is fixed, a new Run waits no more and gets through.
    store.event(null, 'repo.target_fixed', {
      repo: 'demo',
      commit: 'fed4321cba',
      brokenAt: broken.ts,
    });
    const next = t.run('下一个');
    await t.waitStatus(next.id, 'waiting_approval');
    expect((await call('GET', `/api/runs/${next.id}`)).json.waitingForTarget).toBeNull();
    const listed: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(listed.map((r) => r.waitingForTarget)).toEqual([null, null]);
  });

  it('reports the platform and the failed checks a Run waits on for a branch broken by its CI', async () => {
    h = await harness();
    const t = h;
    const { store } = t.master;
    const checks = [
      { name: 'build', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' },
      { name: 'e2e', url: null, conclusion: 'TIMED_OUT' },
    ];
    const broken = store.event(null, 'repo.target_broken', {
      repo: 'demo',
      commit: 'abc1234def',
      phase: 'ci',
      command: 'build、e2e',
      outputTail: 'build: FAILURE https://github.com/me/demo/runs/1\ne2e: TIMED_OUT',
      platform: 'github',
      checks,
    });
    const run = t.run('目标');
    await waitFor(
      () => store.listEvents(run.id).some((e) => e.type === 'run.waiting_target'),
      'the Run to wait for main',
    );
    const wait: TargetWait = {
      repo: 'demo',
      commit: 'abc1234def',
      phase: 'ci',
      command: 'build、e2e',
      since: broken.ts,
      platform: 'github',
      checks,
    };
    expect((await call('GET', `/api/runs/${run.id}`)).json.waitingForTarget).toEqual(wait);
    const list: RunSummary[] = (await call('GET', '/api/runs')).json;
    expect(list.find((r) => r.id === run.id)?.waitingForTarget).toEqual(wait);
    // The repo's health has them too, for the Home and Repos pages.
    const repos = (await call('GET', '/api/repos')).json as RepoView[];
    expect(repos.find((r) => r.name === 'demo')?.targetHealth).toMatchObject({
      status: 'broken',
      phase: 'ci',
      platform: 'github',
      checks,
    });
  });

  it('tells a raw log deleted past retention from a missing one, and keeps the events', async () => {
    h = await harness();
    const { store, logPruner } = h.master;
    const id = h.run('加功能').id;
    await h.waitStatus(id, 'waiting_approval');
    expect((await call('POST', `/api/runs/${id}/approve`, { comment: 'ok' })).status).toBe(200);
    await h.waitStatus(id, 'completed');
    const attempts = store.listRunAttempts(id);
    const [attempt] = attempts;
    if (!attempt) throw new Error('no attempt');
    const events = await call('GET', `/api/attempts/${attempt.id}/events`);
    expect((events.json as AgentEventRecord[]).length).toBeGreaterThan(0);
    const rawFiles = attempts
      .flatMap((a) => [a.logPath, `${a.logPath}.stderr`])
      .filter((f) => existsSync(f));
    expect(rawFiles).toContain(attempt.logPath);

    // Ended a day ago: kept.
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    store.updateRun(id, { finishedAt: daysAgo(1) });
    expect(logPruner.prune().files).toBe(0);
    expect((await call('GET', `/api/attempts/${attempt.id}/log`)).status).toBe(200);

    store.updateRun(id, { finishedAt: daysAgo(31) });
    expect(logPruner.prune()).toMatchObject({ runs: 1, scouts: 0, files: rawFiles.length });
    expect(existsSync(attempt.logPath)).toBe(false);
    // The dashboard shows the agent output from the events, which stay.
    expect(await call('GET', `/api/attempts/${attempt.id}/events`)).toEqual(events);
    const pruned = await call('GET', `/api/attempts/${attempt.id}/log`);
    expect(pruned.status).toBe(404);
    expect(pruned.json).toEqual({
      error: '原始日志已超过保留期（Run 结束 30 天后）被删除，Agent 输出仍可在 Run 详情页查看',
      pruned: true,
    } satisfies RawLogMissing);
    setLang('en');
    const prunedEn = await call('GET', `/api/attempts/${attempt.id}/log?download`);
    expect(prunedEn).toMatchObject({ status: 404, json: { pruned: true } });
    expect(prunedEn.json.error).not.toMatch(/[一-鿿]/);
    setLang('zh');

    // Gone while its Run is within retention: missing, not pruned.
    store.updateRun(id, { finishedAt: daysAgo(1) });
    const missing = await call('GET', `/api/attempts/${attempt.id}/log`);
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({
      error: '日志文件不存在',
      pruned: false,
    } satisfies RawLogMissing);
  });

  it('drives a run: inspect, approve', async () => {
    h = await harness();
    const id = h.run('加功能').id;
    await h.waitStatus(id, 'waiting_approval');

    const waiting = await call('GET', '/api/runs');
    expect(waiting.json[0]).toMatchObject({
      id,
      templateName: '测试流程',
      currentStage: { id: 'merge', name: '合并', round: 1 },
      rateLimited: null,
    } satisfies Partial<RunSummary>);

    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.run.status).toBe('waiting_approval');
    expect(detail.json.stageRuns).toHaveLength(3);
    expect(detail.json.attempts).toHaveLength(2);
    expect(detail.json.worktreeExists).toBe(true);
    expect(detail.json.rateLimited).toBeNull();
    expect(detail.json.redoAt).toBeNull();
    // The approval asked for is not decided yet, so it does not count.
    expect(detail.json.times).toMatchObject({ totalMs: null, approvalMs: 0 });
    expect(detail.json.times).toEqual(storedRunTimes(h.master.store, h.master.store.getRun(id)));
    // No acceptance stage in the template, so nothing was checked, and no stage starts a service.
    expect(detail.json.acceptance).toEqual([]);
    expect(detail.json.services).toEqual([]);
    const reviewArtifact = detail.json.artifacts.find((a: { name: string }) => a.name === 'review');
    const artifact = await call('GET', `/api/runs/${id}/artifacts/${reviewArtifact.id}`);
    expect(artifact.text).toContain('评审结论');

    const log = await call('GET', `/api/attempts/${detail.json.attempts[0].id}/log`);
    expect(log.text).toContain('"type":"result"');
    const download = await h.master.app.request(
      `/api/attempts/${detail.json.attempts[0].id}/log?download`,
    );
    expect(download.headers.get('content-disposition')).toContain('attachment');

    expect((await call('POST', `/api/runs/${id}/retry`, {})).status).toBe(409);
    expect((await call('POST', `/api/runs/${id}/reject`, {})).status).toBe(409);
    expect((await call('POST', `/api/runs/${id}/approve`, { comment: 'ok' })).status).toBe(200);
    await h.waitStatus(id, 'completed');
    const finished = await call('GET', `/api/runs/${id}`);
    expect(finished.json).toMatchObject({ worktreeExists: false, branchExists: false });
    const completed = h.master.store.getRun(id);
    expect(finished.json.times).toEqual(storedRunTimes(h.master.store, completed));
    expect(finished.json.times.totalMs).toBe(
      Date.parse(completed.finishedAt ?? '') - Date.parse(completed.createdAt),
    );

    const list = await call('GET', '/api/runs?status=completed');
    expect(list.json.map((r: { id: string }) => r.id)).toEqual([id]);
    expect(list.json[0].template).toBeUndefined();
    const events = await call('GET', `/api/runs/${id}/events`);
    expect(events.json.map((e: { type: string }) => e.type)).toContain('merge.done');
  });

  it("tells the machine's sleeps apart in a Run's times", async () => {
    h = await harness();
    const store = h.master.store;
    const id = h.run('加功能').id;
    await h.waitStatus(id, 'waiting_approval');
    expect((await call('POST', `/api/runs/${id}/approve`, {})).status).toBe(200);
    await h.waitStatus(id, 'completed');
    // Finished an hour after it was created; its agents worked from 10 to 20 and 30 to 40.
    const created = Date.parse(store.getRun(id).createdAt);
    const at = (min: number) => new Date(created + min * 60_000).toISOString();
    store.updateRun(id, { finishedAt: at(60) });
    const [first, second] = store.listRunAttempts(id);
    store.updateAttempt(first?.id ?? '', { startedAt: at(10), endedAt: at(20) });
    store.updateAttempt(second?.id ?? '', { startedAt: at(30), endedAt: at(40) });
    // Asleep before the Run, during its first agent (twice over), and across its finish; each
    // recorded once the machine had been awake for a while.
    for (const [from, to] of [
      [-30, -20],
      [12, 15],
      [13, 14],
      [50, 70],
    ] as const) {
      const e = store.event(null, 'master.slept', { from: at(from), to: at(to) });
      store.db.prepare('UPDATE events SET ts = ? WHERE id = ?').run(at(to + 5), e.id);
    }

    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.times).toMatchObject({
      totalMs: 60 * 60_000,
      agentMs: (10 - 3 + 10) * 60_000,
      sleptMs: (3 + 10) * 60_000,
    });
    expect(detail.json.times).toEqual(storedRunTimes(store, store.getRun(id)));
  });

  it('gives what each acceptance round found, oldest first', async () => {
    const agents = `${TEST_AGENTS_YAML}  acceptor:\n    cli: fake\n    model: acceptor\n`;
    const workflow = TEST_WORKFLOW_YAML.replace(
      '  - id: merge\n',
      '  - id: accept\n    name: 验收\n    kind: acceptance\n    agent: acceptor\n  - id: merge\n',
    ).replace('    gate: true\n', '');
    const broken = {
      criterion: '首页显示 ok',
      result: 'fail' as const,
      evidence: 'curl http://localhost/ 返回 500',
    };
    const fixed = { ...broken, result: 'pass' as const, evidence: 'curl 返回 200，显示 ok' };
    const skipped = {
      criterion: '支付成功',
      result: 'skipped' as const,
      evidence: '要用真实付款，没法核对',
    };
    let coded = 0;
    let accepted = 0;
    h = await harness({
      agents,
      workflow,
      scripts: {
        coder: (ctx) => {
          coded++;
          writeFile(join(ctx.input.workdir, 'feature.txt'), `ok ${coded}\n`);
          return done();
        },
        reviewer: () => review(),
        acceptor: () => {
          accepted++;
          return accepted === 1
            ? acceptance([broken, skipped], { summary: '首页报错' })
            : acceptance([fixed, skipped], { summary: '都核对过了' });
        },
      },
    });
    const id = h.run('加首页').id;
    await h.waitStatus(id, 'completed');

    const rounds = h.master.store.listStageRuns(id).filter((sr) => sr.stageId === 'accept');
    expect(rounds.map((sr) => [sr.round, sr.status])).toEqual([
      [1, 'failed'],
      [2, 'passed'],
    ]);
    const artifacts = h.master.store.listArtifacts(id).filter((a) => a.kind === 'acceptance');
    expect(artifacts.map((a) => a.stageRunId)).toEqual(rounds.map((sr) => sr.id));
    const [failedRound, passedRound] = rounds;
    const [failedReport, passedReport] = artifacts;
    if (!failedRound || !passedRound || !failedReport || !passedReport) throw new Error('rounds');
    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.acceptance).toEqual([
      {
        artifactId: failedReport.id,
        stageRunId: failedRound.id,
        stageId: 'accept',
        round: 1,
        verdict: 'fail',
        checks: [broken, skipped],
        summary: '首页报错',
      },
      {
        artifactId: passedReport.id,
        stageRunId: passedRound.id,
        stageId: 'accept',
        round: 2,
        verdict: 'pass',
        checks: [fixed, skipped],
        summary: '都核对过了',
      },
    ] satisfies AcceptanceResultView[]);

    // A report that cannot be read is left out; the artifact is still listed.
    writeFile(failedReport.path, '{"verdict": "pass"');
    const again = await call('GET', `/api/runs/${id}`);
    expect(again.json.acceptance.map((a: AcceptanceResultView) => a.round)).toEqual([2]);
    expect(
      again.json.artifacts.filter((a: { kind: string }) => a.kind === 'acceptance'),
    ).toHaveLength(2);
  });

  it('gives the service a stage round with serve: true ran against: its address and the end of its log', async () => {
    const node = JSON.stringify(process.execPath);
    const dir = tmpDir('ares1-api-serve-');
    writeFile(
      join(dir, 'server.mjs'),
      [
        "import { createServer } from 'node:http';",
        "createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1', () =>",
        "  console.log('listening on ' + process.env.PORT),",
        ');',
      ].join('\n'),
    );
    const check = `${node} -e "fetch(process.env.ARES1_SERVICE_URL).then((r) => process.exit(r.ok ? 0 : 1))"`;
    const workflow = TEST_WORKFLOW_YAML.replace(
      '  - id: merge\n',
      `  - id: e2e\n    name: E2E\n    kind: command\n    serve: true\n    verify:\n      commands: [${JSON.stringify(check)}]\n  - id: merge\n`,
    );
    h = await harness({ workflow });
    const startCommand = `exec ${node} ${JSON.stringify(join(dir, 'server.mjs'))}`;
    expect(
      (await call('PATCH', '/api/repos/demo', { serve: { command: startCommand } })).status,
    ).toBe(200);
    const id = h.run('加首页').id;
    await h.waitStatus(id, 'waiting_approval');

    const e2e = h.master.store.listStageRuns(id).find((sr) => sr.stageId === 'e2e');
    if (!e2e) throw new Error('no e2e round');
    expect(e2e.status).toBe('passed');
    const ready = h.master.store.listEvents(id).find((e) => e.type === 'stage.service_ready');
    const url = ready?.data.url as string;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.services).toEqual([
      {
        stageRunId: e2e.id,
        stageId: 'e2e',
        round: 1,
        state: 'ready',
        url,
        log: expect.any(String),
        logTruncated: false,
      },
    ] satisfies StageServiceView[]);
    const log: string = detail.json.services[0].log;
    expect(log.startsWith(`$ ${startCommand}\n`)).toBe(true);
    expect(log).toContain(`listening on ${url.split(':').at(-1)}`);
    expect(log).toContain(`[ready after `);

    // A value of the repo's variables set after the log was written is masked in it all the same.
    const listening = `listening on ${url.split(':').at(-1)}`;
    expect((await call('PUT', '/api/repos/demo/env', { env: { LINE: listening } })).status).toBe(
      200,
    );
    const masked: string = (await call('GET', `/api/runs/${id}`)).json.services[0].log;
    expect(masked).not.toContain(listening);
    expect(masked).toBe(log.replace(listening, '***'));
  });

  describe('the service of a stage round (stageServices)', () => {
    const template = TemplateSchema.parse({
      id: 'dev',
      stages: [
        { id: 'implement', agent: 'coder' },
        { id: 'e2e', kind: 'command', serve: true },
        { id: 'accept', kind: 'acceptance', agent: 'acceptor', serve: true },
        { id: 'smoke', kind: 'command' },
      ],
    });
    const round = (id: string, stageId: string, extra: Partial<StageRun> = {}) =>
      ({ id, stageId, round: 1, status: 'passed', ...extra }) as StageRun;
    const services = (
      stageRuns: StageRun[],
      events: { type: string; data: Record<string, unknown> }[],
      logs: Record<string, string> = {},
      status: RunStatus = 'running',
      secrets: string[] = [],
    ) => {
      const dir = tmpDir('ares1-api-serve-logs-');
      for (const [stageRunId, text] of Object.entries(logs)) {
        writeFile(join(dir, `${stageRunId}.log`), text);
      }
      return stageServices(
        { template, status },
        stageRuns,
        events,
        (stageRunId) => join(dir, `${stageRunId}.log`),
        secrets,
      );
    };

    it('goes by the last event of the round, and leaves out rounds that came to no service', () => {
      const views = services(
        [
          round('sr-impl', 'implement'),
          round('sr-ready', 'e2e'),
          round('sr-again', 'e2e', { round: 2, status: 'failed' }),
          round('sr-none', 'accept'),
          round('sr-later', 'accept', { round: 2, status: 'pending' }),
          round('sr-smoke', 'smoke'),
        ],
        [
          {
            type: 'stage.service_ready',
            data: { stageId: 'e2e', stageRunId: 'sr-ready', url: 'u1' },
          },
          // A round that answered once, then did not on the next start.
          {
            type: 'stage.service_ready',
            data: { stageId: 'e2e', stageRunId: 'sr-again', url: 'u2' },
          },
          {
            type: 'stage.service_not_ready',
            data: { stageId: 'e2e', stageRunId: 'sr-again', reason: 'timeout', exitCode: null },
          },
          { type: 'stage.no_service', data: { stageId: 'accept', stageRunId: 'sr-none' } },
          // Before stage rounds were recorded with it: matches no round.
          { type: 'stage.no_service', data: { stageId: 'accept' } },
        ],
        { 'sr-ready': '$ npm start\nlistening\n', 'sr-smoke': 'not a service log\n' },
      );
      expect(views).toEqual([
        {
          stageRunId: 'sr-ready',
          stageId: 'e2e',
          round: 1,
          state: 'ready',
          url: 'u1',
          log: '$ npm start\nlistening',
          logTruncated: false,
        },
        {
          stageRunId: 'sr-again',
          stageId: 'e2e',
          round: 2,
          state: 'not_ready',
          url: null,
          log: '',
          logTruncated: false,
        },
        {
          stageRunId: 'sr-none',
          stageId: 'accept',
          round: 1,
          state: 'none',
          url: null,
          log: '',
          logTruncated: false,
        },
      ] satisfies StageServiceView[]);
    });

    it('says a service with a log and no outcome yet is starting only while its round executes', () => {
      const logs = { 'sr-1': '$ npm start\n' };
      const executing = [round('sr-1', 'e2e', { status: 'executing' })];
      expect(services(executing, [], logs).map((v) => v.state)).toEqual(['starting']);
      // Paused, or ended before it answered.
      expect(services(executing, [], logs, 'paused').map((v) => v.state)).toEqual(['not_ready']);
      const failed = [round('sr-1', 'e2e', { status: 'failed' })];
      expect(services(failed, [], logs).map((v) => v.state)).toEqual(['not_ready']);
    });

    it("goes by the log's ready line without an event, as for Runs from before the events named their round", () => {
      const url = 'http://127.0.0.1:4100';
      const ready = `$ npm start\nlistening\n\n[ready after 812ms at ${url}]\nrequest /hello\n\n[stopped, signal SIGTERM]\n`;
      const views = services(
        [
          round('sr-ready', 'e2e'),
          round('sr-retried', 'e2e', { round: 2, status: 'failed' }),
          round('sr-never', 'accept', { status: 'failed' }),
        ],
        // Such a Run's only event of its services: one that names no round.
        [{ type: 'stage.no_service', data: { stageId: 'accept' } }],
        {
          'sr-ready': ready,
          // Answered on its first start, not on the one after.
          'sr-retried': `${ready}$ npm start\nboom\n\n[exited before ready, exit 1]\n`,
          'sr-never': '$ npm start\nstill starting\n\n[not ready within 1000ms, signal SIGTERM]\n',
        },
        'failed',
      );
      expect(views.map((v) => [v.stageRunId, v.state, v.url])).toEqual([
        ['sr-ready', 'ready', url],
        ['sr-retried', 'not_ready', null],
        ['sr-never', 'not_ready', null],
      ]);
      // An event of the round goes first.
      const [byEvent] = services(
        [round('sr-ready', 'e2e')],
        [
          {
            type: 'stage.service_not_ready',
            data: { stageId: 'e2e', stageRunId: 'sr-ready', reason: 'timeout', exitCode: null },
          },
        ],
        { 'sr-ready': ready },
      );
      expect(byEvent).toMatchObject({ state: 'not_ready', url: null });
    });

    it('gives the last lines of a long log, saying it was cut', () => {
      const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
      const [view] = services([round('sr-1', 'e2e')], [], { 'sr-1': `${lines.join('\n')}\n` });
      expect(view?.logTruncated).toBe(true);
      expect(view?.log.split('\n')).toEqual(lines.slice(-50));
      // Read from the end of the file: the line it starts in the middle of is left out.
      const [cut] = services([round('sr-1', 'e2e')], [], {
        'sr-1': `${'x'.repeat(100_000)}\nend\n`,
      });
      expect(cut).toMatchObject({ log: 'end', logTruncated: true });
      // A long last line: its last characters.
      const [long] = services([round('sr-1', 'e2e')], [], {
        'sr-1': `start\n${'y'.repeat(9000)}z`,
      });
      expect(long?.logTruncated).toBe(true);
      expect(long?.log).toBe(`${'y'.repeat(3999)}z`);
    });

    it("masks the values of the repo's variables before the log is cut to its end", () => {
      const secret = 'sk-live-0123456789';
      const [view] = services(
        [round('sr-1', 'e2e')],
        [],
        { 'sr-1': `$ npm start # ${secret}\ntoken=${secret}\n` },
        'running',
        [secret, 'abc'],
      );
      expect(view?.log).toBe('$ npm start # ***\ntoken=***');
      // A value that the cut to the last characters would have split: masked whole first.
      const [cut] = services(
        [round('sr-1', 'e2e')],
        [],
        { 'sr-1': `start\n${secret}${'y'.repeat(3998)}` },
        'running',
        [secret],
      );
      // Cut first, its last characters would have been those of the value: "89".
      expect(cut?.logTruncated).toBe(true);
      expect(cut?.log).toBe(`**${'y'.repeat(3998)}`);
    });
  });

  it("gives a Run's pull request (deliver: pr), and refuses to retry one waiting for it", async () => {
    h = await harness({
      config:
        'github:\n  repos:\n    demo:\n      template: dev\n      push: true\n      deliver: pr\n',
      github: new FakeGitHub(),
    });
    const t = h;
    const id = t.run('加功能', { stages: { merge: { gate: false } } }).id;
    await t.waitStatus(id, 'blocked');
    await waitFor(() => t.master.engine.activeRunIds.length === 0, 'the execution slot');
    const waiting = await call('GET', `/api/runs/${id}`);
    expect(waiting.json.run).toMatchObject({ status: 'blocked', blocked: { kind: 'pr_open' } });
    expect(waiting.json.run.pr).toBeNull();
    expect((await call('GET', '/api/runs')).json[0].pr).toBeNull();
    expect((await call('POST', `/api/runs/${id}/retry`, {})).status).toBe(409);

    const pr = { number: 7, url: 'https://github.com/me/demo/pull/7' };
    t.master.engine.recordPullRequest(t.master.store.getRun(id), pr);
    expect((await call('GET', `/api/runs/${id}`)).json.run.pr).toEqual(pr);
    const [summary] = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(summary?.pr).toEqual(pr);
  });

  it('shows what a run changes, also after the target moved and the run merged', async () => {
    h = await harness();
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const store = h.master.store;

    // Someone else commits to main meanwhile; the run's diff must not include it.
    writeFile(join(h.repoDir, 'other.txt'), 'other\n');
    git(h.repoDir, 'add', '-A');
    git(h.repoDir, 'commit', '-q', '-m', 'other');

    const before = await call('GET', `/api/runs/${run.id}/diff`);
    expect(before.json.patch).toContain('+++ b/feature.txt');
    expect(before.json.patch).not.toContain('other.txt');
    expect(before.json.stat).toContain('feature.txt');
    expect(before.json.truncated).toBe(false);

    const sha = store.listRunTasks(run.id).find((t) => t.commitSha)?.commitSha as string;
    const one = await call('GET', `/api/runs/${run.id}/diff?commit=${sha}`);
    expect(one.json.patch).toContain('feature.txt');
    expect((await call('GET', `/api/runs/${run.id}/diff?commit=${'0'.repeat(40)}`)).status).toBe(
      404,
    );

    await call('POST', `/api/runs/${run.id}/approve`, {});
    await h.waitStatus(run.id, 'completed');
    expect(store.listEvents(run.id).map((e) => e.type)).toContain('merge.synced');
    // The worktree and branch are gone; the diff comes from the merge record.
    const after = await call('GET', `/api/runs/${run.id}/diff`);
    expect(after.json.patch).toContain('+++ b/feature.txt');
    expect(after.json.patch).not.toContain('other.txt');
  });

  it('has no diff before the run has a workspace', async () => {
    h = await harness();
    h.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return { finalMessage: '' };
    };
    const first = h.run('第一个');
    await waitFor(() => h?.fake.calls.length === 1, 'agent start');
    const second = h.run('第二个');
    expect(h.master.store.getRun(second.id).status).toBe('queued');
    const diff = await call('GET', `/api/runs/${second.id}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.json).toBeNull();
    await call('POST', `/api/runs/${first.id}/cancel`);
    await call('POST', `/api/runs/${second.id}/cancel`);
  });

  it('keeps agent events for history and streams them live with sequence numbers', async () => {
    h = await harness();
    h.scripts.coder = (ctx) => {
      ctx.input.onEvent?.({ type: 'tool', name: 'Bash', summary: 'ls' });
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const res = await h.master.app.request('/api/stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const run = h.run();
    let text = '';
    const decoder = new TextDecoder();
    while (!text.includes('"type":"tool"')) {
      const { value } = await reader.read();
      text += decoder.decode(value);
    }
    await reader.cancel();
    const live = text
      .split('\n\n')
      .filter((msg) => msg.includes('event: agent'))
      .map((msg) => {
        const data = msg.split('\n').find((l) => l.startsWith('data: ')) ?? '';
        return JSON.parse(data.slice('data: '.length)) as LiveAgentEvent;
      });
    expect(live.find((e) => e.event.type === 'tool')).toMatchObject({ runId: run.id, seq: 2 });

    await h.waitStatus(run.id, 'waiting_approval');
    const [attempt] = h.master.store.listRunAttempts(run.id);
    const history = await call('GET', `/api/attempts/${attempt?.id}/events`);
    const records = history.json as AgentEventRecord[];
    expect(records.map((r) => r.event.type)).toEqual(['session', 'tool', 'message']);
    expect(records.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('returns the model and effort of each attempt', async () => {
    h = await harness({
      agents: `
agents:
  coder: { cli: fake, model: coder, effort: max }
  reviewer: { cli: fake, model: reviewer }
`,
    });
    h.scripts.coder = (ctx) => {
      ctx.input.onEvent?.({ type: 'model', model: 'fake-coder-1' });
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const run = h.run();
    await h.waitStatus(run.id, 'waiting_approval');
    const detail = await call('GET', `/api/runs/${run.id}`);
    const attempts = detail.json.attempts as Attempt[];
    expect(attempts.map((a) => [a.agentId, a.model, a.actualModel, a.effort])).toEqual([
      ['coder', 'coder', 'fake-coder-1', 'max'],
      ['reviewer', 'reviewer', null, null],
    ]);
    const config = await call('GET', '/api/config');
    expect(config.json.agents[0]).toMatchObject({ id: 'coder', model: 'coder', effort: 'max' });
  });

  it('marks run costs as partly unknown when an attempt has no cost', async () => {
    h = await harness();
    // The fake agents report no cost and have no price, like cursor-agent without a price.
    const unknown = h.run('没有费用');
    await h.waitStatus(unknown.id, 'waiting_approval');
    const listed = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(listed.find((r) => r.id === unknown.id)).toMatchObject({
      costUsd: 0,
      costUnknown: true,
    });
    await call('POST', `/api/runs/${unknown.id}/cancel`);

    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return { ...done(), costUsd: 0.5 };
    };
    h.scripts.reviewer = () => ({ ...review(), costUsd: 0.25 });
    const known = h.run('有费用');
    await h.waitStatus(known.id, 'waiting_approval');
    const again = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(again.find((r) => r.id === known.id)).toMatchObject({
      costUsd: 0.75,
      costUnknown: false,
    });
  });

  it('takes a new budget when retrying a run that spent its budget', async () => {
    h = await harness({
      workflow: TEST_WORKFLOW_YAML.replace('  max_loops: 3\n', '  max_loops: 3\n  budget_usd: 5\n'),
    });
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return { ...done(), costUsd: 0.5 };
    };
    // The run's 0.4 overrides the template's 5: blocked before the review.
    const created = h.run('g', blockOverBudget(0.4));
    expect(created.overrides).toEqual(blockOverBudget(0.4));
    const id = created.id;
    await h.waitStatus(id, 'blocked');
    expect((await call('GET', `/api/runs/${id}`)).json.run.blocked.kind).toBe('budget');

    const retry = (body: unknown) => call('POST', `/api/runs/${id}/retry`, body);
    expect((await retry({})).status).toBe(409);
    expect((await retry({ budgetUsd: 0.5 })).status).toBe(409);
    expect((await retry({ budgetUsd: 0 })).status).toBe(400);
    expect((await retry({ budgetUsd: '2' })).status).toBe(400);
    const ok = await retry({ budgetUsd: 2 });
    expect(ok.status).toBe(200);
    expect(ok.json.overrides.budget_usd).toBe(2);
    await h.waitStatus(id, 'waiting_approval');
  });

  it('replies to the requirement assessment through retry with a note', async () => {
    h = await harness({ agents: ASSESS_AGENTS_YAML, workflow: ASSESS_WORKFLOW_YAML });
    let n = 0;
    h.scripts.assessor = () =>
      ++n === 1 ? assessment('ask', { questions: ['写什么？'] }) : assessment('go');
    const id = h.run('g').id;
    await h.waitStatus(id, 'blocked');
    const detail = (await call('GET', `/api/runs/${id}`)).json;
    expect(detail.run.blocked.kind).toBe('discussion');
    expect(detail.run.discussion).toMatchObject([{ role: 'assessor', verdict: 'ask' }]);

    const retry = (body: unknown) => call('POST', `/api/runs/${id}/retry`, body);
    expect((await retry({})).status).toBe(409);
    expect((await retry({ note: '  ' })).status).toBe(409);
    const ok = await retry({ note: '写 ok' });
    expect(ok.status).toBe(200);
    expect(ok.json.discussion.at(-1)).toMatchObject({
      role: 'human',
      text: '写 ok',
      source: 'dashboard',
    });
    await h.waitStatus(id, 'completed');
  });

  it('says when a run waiting for its agent quota goes on, until it is cancelled', async () => {
    h = await harness({
      master: { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 0 } },
    });
    h.scripts.coder = () => ({
      status: 'failed',
      error: '额度用尽或被限流',
      errorKind: 'rate_limited',
    });
    const { id } = h.run('g');
    await waitFor(
      () => h?.master.store.listEvents(id).some((e) => e.type === 'task.rate_limited') === true,
      'the rate limit',
    );
    await h.waitStatus(id, 'queued');
    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.run).toMatchObject({ status: 'queued', blocked: null });
    expect(detail.json.rateLimited).toEqual({
      kind: 'rate_limited',
      agentId: 'coder',
      retryAt: h.master.store.listEvents(id).find((e) => e.type === 'task.rate_limited')?.data
        .retryAt,
      since: h.master.store.listRunAttempts(id)[0]?.startedAt,
      error: '额度用尽或被限流',
    });
    expect(detail.json.attempts.map((a: Attempt) => a.outcome)).toEqual(['rate_limited']);
    // The Run list says the same.
    const listed = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(listed.find((r) => r.id === id)?.rateLimited).toEqual(detail.json.rateLimited);

    expect((await call('POST', `/api/runs/${id}/cancel`)).json.status).toBe('cancelled');
    expect((await call('GET', `/api/runs/${id}`)).json.rateLimited).toBeNull();
    const after = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(after.find((r) => r.id === id)?.rateLimited).toBeNull();
  });

  it('says what a run waiting for its agent API waits for, since when, until when and the error', async () => {
    h = await harness({ master: { unreachableWait: { firstMs: 600_000, maxMs: 600_000 } } });
    const error = 'API Error: Connection error. (ECONNREFUSED)';
    h.scripts.coder = () => ({ status: 'failed', error, errorKind: 'unreachable' });
    const { id } = h.run('g');
    await waitFor(
      () => h?.master.store.listEvents(id).some((e) => e.type === 'task.unreachable') === true,
      'the API outage',
    );
    await h.waitStatus(id, 'queued');
    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.run).toMatchObject({ status: 'queued', blocked: null, error: null });
    const [attempt] = h.master.store.listRunAttempts(id);
    expect(detail.json.rateLimited).toEqual({
      kind: 'unreachable',
      agentId: 'coder',
      retryAt: h.master.store.listEvents(id).find((e) => e.type === 'task.unreachable')?.data
        .retryAt,
      since: attempt?.startedAt,
      error,
    });
    expect(detail.json.waitingForMaxRuns).toBe(false);
    expect(detail.json.attempts.map((a: Attempt) => a.outcome)).toEqual(['unreachable']);
    // The Run list says the same, for the Home page's card.
    const listed = (await call('GET', '/api/runs')).json as RunSummary[];
    expect(listed.find((r) => r.id === id)).toMatchObject({
      status: 'queued',
      rateLimited: detail.json.rateLimited,
      waitingForMaxRuns: false,
    });
    // Not an error of the agent on the Agents page.
    const agents = (await call('GET', '/api/agents')).json as AgentSummary[];
    expect(agents.find((a) => a.id === 'coder')?.runs).toMatchObject({
      attempts: 1,
      passed: 0,
      rework: 0,
      agentError: 0,
    });

    expect((await call('POST', `/api/runs/${id}/pause`)).json.status).toBe('paused');
    expect((await call('GET', `/api/runs/${id}`)).json.rateLimited).toBeNull();
  });

  it("lists the agents' outages going on, and none once the agent reaches its API again", async () => {
    h = await harness({
      master: {
        unreachableWait: { firstMs: 600_000, maxMs: 600_000 },
        // Told from the first attempt on.
        agentUnreachableNotifyAfterMs: 0,
      },
    });
    expect((await call('GET', '/api/outages')).json).toEqual([]);

    const error = 'API Error: Connection error. (ECONNREFUSED)';
    let reachable = false;
    const scripts = h.scripts;
    const wrote = scripts.coder;
    scripts.coder = (ctx) =>
      reachable && wrote ? wrote(ctx) : { status: 'failed', error, errorKind: 'unreachable' };
    const { id } = h.run('g');
    await waitFor(
      () => h?.master.store.listEvents(id).some((e) => e.type === 'task.unreachable') === true,
      'the API outage',
    );
    await h.waitStatus(id, 'queued');
    const [attempt] = h.master.store.listRunAttempts(id);
    const outages = (await call('GET', '/api/outages')).json as AgentOutageView[];
    expect(outages).toEqual([
      {
        agentId: 'coder',
        since: attempt?.endedAt,
        lastAt: attempt?.endedAt,
        lastError: error,
        notified: true,
      },
    ]);

    // Tried again at once, the agent reaches its API: the outage is over.
    reachable = true;
    expect((await call('POST', `/api/runs/${id}/pause`)).json.status).toBe('paused');
    expect((await call('POST', `/api/runs/${id}/resume`)).status).toBe(200);
    // Past the agent's work, at the merge's approval.
    await h.waitStatus(id, 'waiting_approval');
    expect(h.master.store.listRunAttempts(id).map((a) => a.outcome)).toEqual([
      'unreachable',
      'passed',
      'passed',
    ]);
    expect((await call('GET', '/api/outages')).json).toEqual([]);
    expect(
      h.master.store.listGlobalEventsOfType('agent.reachable').map((e) => e.data.agentId),
    ).toEqual(['coder']);
  });

  it("does not wait for the outage's threshold to list it, only to tell it", async () => {
    h = await harness({ master: { unreachableWait: { firstMs: 600_000, maxMs: 600_000 } } });
    h.scripts.coder = () => ({ status: 'failed', error: 'fetch failed', errorKind: 'unreachable' });
    const { id } = h.run('g');
    await waitFor(
      () => h?.master.store.listEvents(id).some((e) => e.type === 'task.unreachable') === true,
      'the API outage',
    );
    const outages = (await call('GET', '/api/outages')).json as AgentOutageView[];
    expect(outages.map((o) => [o.agentId, o.lastError, o.notified])).toEqual([
      ['coder', 'fetch failed', false],
    ]);
    expect(h.master.store.listGlobalEventsOfType('agent.unreachable')).toEqual([]);
  });

  it('says which agents are out of quota, since when and until when, across a Master restart', async () => {
    const master = { rateLimitWait: { firstMs: 600_000, maxMs: 600_000, marginMs: 60_000 } };
    h = await harness({ master });
    // The agents out of quota, with theirs; every other one has none.
    const quotas = async () =>
      ((await call('GET', '/api/agents')).json as AgentSummary[]).flatMap((a) =>
        a.quota ? [[a.id, a.quota]] : [],
      );
    expect(await quotas()).toEqual([]);

    // The CLI says when its quota comes back.
    const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    h.scripts.coder = () => ({
      status: 'failed',
      error: "You've hit your limit",
      errorKind: 'rate_limited',
      retryAt: resetAt,
    });
    const { id } = h.run('g');
    await waitFor(
      () => h?.master.store.listEvents(id).some((e) => e.type === 'task.rate_limited') === true,
      'the rate limit',
    );
    await h.waitStatus(id, 'queued');
    const [attempt] = h.master.store.listRunAttempts(id);
    const limit = h.master.store.listEvents(id).find((e) => e.type === 'task.rate_limited');
    // When the Run goes on: the CLI's reset time plus the margin.
    expect(limit?.data.retryAt).toBe(new Date(Date.parse(resetAt) + 60_000).toISOString());
    const quota = { since: attempt?.endedAt, until: limit?.data.retryAt };
    expect(quota.since).toEqual(expect.any(String));
    expect(await quotas()).toEqual([['coder', quota]]);

    // Read again from the store by the next Master.
    const { home, repoDir } = h;
    await h.close();
    h = await harness({ home, repoDir, master });
    expect(await quotas()).toEqual([['coder', quota]]);

    // Tried again at once, the agent completes: its quota is back.
    expect((await call('POST', `/api/runs/${id}/pause`)).json.status).toBe('paused');
    expect((await call('POST', `/api/runs/${id}/resume`)).status).toBe(200);
    await h.waitStatus(id, 'waiting_approval');
    expect(await quotas()).toEqual([]);
  });

  it('says when the issue of a failed run is redone, only while it waits for that', async () => {
    h = await harness();
    const store = h.master.store;
    store.setWorking(false);
    const { id } = h.run('g');
    const finishedAt = '2026-11-20T06:00:00.000Z';
    const issue = { repo: 'me/demo', number: 1, url: '', auto: false, attempt: 2 };
    store.updateRun(id, {
      queuePos: null,
      status: 'failed',
      finishedAt,
      issue: { ...issue, redo: 'pending' },
    });
    // The second failure waits twice poll_minutes (5 without a github section).
    const detail = await call('GET', `/api/runs/${id}`);
    expect(detail.json.redoAt).toBe('2026-11-20T06:10:00.000Z');

    for (const redo of ['redone', 'exhausted', 'abandoned', undefined] as const) {
      store.updateRun(id, { issue: { ...issue, redo } });
      expect((await call('GET', `/api/runs/${id}`)).json.redoAt).toBeNull();
    }
  });

  it('pauses, resumes and cancels', async () => {
    h = await harness();
    h.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return { finalMessage: '' };
    };
    const { id } = h.run('g');
    await waitFor(() => h?.fake.calls.length === 1, 'agent start');
    expect((await call('POST', `/api/runs/${id}/pause`)).json.status).toBe('paused');
    expect((await call('POST', `/api/runs/${id}/pause`)).status).toBe(409);
    // Resuming puts the run at the head of the queue and, with nothing else running, starts it.
    const resumed = await call('POST', `/api/runs/${id}/resume`);
    expect(['queued', 'running']).toContain(resumed.json.status);
    expect((await call('POST', `/api/runs/${id}/cancel`)).json.status).toBe('cancelled');
  });

  it('cleans up the workspace of a cancelled run and keeps its records', async () => {
    h = await harness();
    const created = h.run();
    await h.waitStatus(created.id, 'waiting_approval');
    const { worktreePath, branch } = h.master.store.getRun(created.id) as Run & {
      worktreePath: string;
      branch: string;
    };
    expect((await call('POST', `/api/runs/${created.id}/cancel`)).json.status).toBe('cancelled');
    const kept = await call('GET', `/api/runs/${created.id}`);
    expect(kept.json).toMatchObject({
      workspace: { path: worktreePath, branch },
      worktreeExists: true,
      branchExists: true,
    });

    const cleaned = await call('POST', `/api/runs/${created.id}/cleanup`);
    expect(cleaned.status).toBe(200);
    expect(cleaned.json).toMatchObject({ id: created.id, status: 'cancelled' });
    expect(existsSync(worktreePath)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', branch)).toBe('');
    expect(git(h.repoDir, 'worktree', 'list', '--porcelain')).not.toContain(branch);

    // Records, events, checks, logs and artifacts stay.
    const detail = await call('GET', `/api/runs/${created.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({ worktreeExists: false, branchExists: false });
    expect(detail.json.run).toMatchObject({ status: 'cancelled', worktreePath, branch });
    expect(detail.json.attempts).toHaveLength(2);
    expect(detail.json.checks.length).toBeGreaterThan(0);
    const log = await call('GET', `/api/attempts/${detail.json.attempts[0].id}/log`);
    expect(log.text).toContain('"type":"result"');
    const artifact = await call(
      'GET',
      `/api/runs/${created.id}/artifacts/${detail.json.artifacts[0].id}`,
    );
    expect(artifact.status).toBe(200);
    const diff = await call('GET', `/api/runs/${created.id}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.json).toBeNull();
    const events = (await call('GET', `/api/runs/${created.id}/events`)).json as EventRow[];
    expect(events.map((e) => e.type)).toContain('run.status');
    const removed = events.filter((e) => e.type === 'workspace.removed');
    expect(removed.map((e) => e.data)).toEqual([{ path: worktreePath, branch, manual: true }]);

    // Nothing left to remove is fine, and records nothing more.
    const again = await call('POST', `/api/runs/${created.id}/cleanup`);
    expect(again.status).toBe(200);
    expect(again.json.status).toBe('cancelled');
    expect(h.master.store.listEvents(created.id)).toHaveLength(events.length);
  });

  it('cleans up the workspace of a failed run', async () => {
    h = await harness({
      workflow: TEST_WORKFLOW_YAML.replace(
        '    on_agent_error: switch_agent\n',
        '    on_agent_error: switch_agent\n    on_budget_exceeded: abort\n',
      ),
    });
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return { ...done(), costUsd: 0.5 };
    };
    const created = h.run('目标', { budget_usd: 0.4 });
    const failed = await h.waitStatus(created.id, 'failed');
    expect(existsSync(failed.worktreePath as string)).toBe(true);
    // Right away, while the engine may still be leaving the Run.
    expect((await call('POST', `/api/runs/${created.id}/cleanup`)).status).toBe(200);
    expect(existsSync(failed.worktreePath as string)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', failed.branch as string)).toBe('');
    const detail = await call('GET', `/api/runs/${created.id}`);
    expect(detail.json).toMatchObject({ worktreeExists: false, branchExists: false });
    expect(detail.json.run.status).toBe('failed');
  });

  it('cleans up what a setup interrupted by a cancel left behind', async () => {
    const hh = await harness({ setupCommands: ['sleep 30'] });
    h = hh;
    const created = h.run();
    await waitFor(
      () => hh.master.store.listEvents(created.id).some((e) => e.type === 'workspace.created'),
      'workspace created',
    );
    await call('POST', `/api/runs/${created.id}/cancel`);
    const event = h.master.store.listEvents(created.id).find((e) => e.type === 'workspace.created');
    const { path, branch } = (event as EventRow).data as { path: string; branch: string };
    // Setup never passed, so the Run has no workspace on record, yet one is on disk; the detail
    // still points at it so the dashboard offers the cleanup.
    expect(h.master.store.getRun(created.id)).toMatchObject({ worktreePath: null, branch: null });
    expect(existsSync(path)).toBe(true);
    const kept = await call('GET', `/api/runs/${created.id}`);
    expect(kept.json).toMatchObject({
      run: { status: 'cancelled', worktreePath: null, branch: null },
      workspace: { path, branch },
      worktreeExists: true,
      branchExists: true,
    });

    // Two requests at once share one removal.
    const [first, second] = await Promise.all([
      call('POST', `/api/runs/${created.id}/cleanup`),
      call('POST', `/api/runs/${created.id}/cleanup`),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(existsSync(path)).toBe(false);
    expect(git(h.repoDir, 'branch', '--list', branch)).toBe('');
    const removed = h.master.store
      .listEvents(created.id)
      .filter((e) => e.type === 'workspace.removed');
    expect(removed.map((e) => e.data)).toEqual([{ path, branch, manual: true }]);
    const detail = await call('GET', `/api/runs/${created.id}`);
    expect(detail.json).toMatchObject({ worktreeExists: false, branchExists: false });
  });

  it('refuses to clean up runs that are not failed or cancelled', async () => {
    h = await harness();
    const hh = h;
    const refused = async (id: string, status: RunStatus) => {
      const run = hh.master.store.getRun(id);
      expect(run.status).toBe(status);
      const res = await call('POST', `/api/runs/${id}/cleanup`);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain(status);
      if (status !== 'queued' && status !== 'completed') {
        expect(existsSync(run.worktreePath as string)).toBe(true);
        expect(git(hh.repoDir, 'branch', '--list', run.branch as string)).not.toBe('');
      }
      const manual = hh.master.store.listEvents(id).filter((e) => e.data.manual === true);
      expect(manual).toEqual([]);
    };

    // blocked: out of budget.
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return { ...done(), costUsd: 0.5 };
    };
    const blocked = h.run('卡住', blockOverBudget(0.4));
    await h.waitStatus(blocked.id, 'blocked');
    await refused(blocked.id, 'blocked');

    // running and queued behind it, then paused.
    h.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return { finalMessage: '' };
    };
    const running = h.run('执行中');
    await waitFor(() => hh.fake.calls.length === 2, 'agent start');
    const queued = h.run('排队');
    await refused(running.id, 'running');
    await refused(queued.id, 'queued');
    await call('POST', `/api/runs/${queued.id}/cancel`);
    await call('POST', `/api/runs/${running.id}/pause`);
    await refused(running.id, 'paused');

    // waiting_approval, then completed.
    h.scripts.coder = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const approval = h.run('待审批');
    await h.waitStatus(approval.id, 'waiting_approval');
    await refused(approval.id, 'waiting_approval');
    await call('POST', `/api/runs/${approval.id}/approve`, {});
    await h.waitStatus(approval.id, 'completed');
    await refused(approval.id, 'completed');
  });

  it('lists the workspaces finished runs kept, until they are cleaned up', async () => {
    h = await harness();
    const hh = h;
    const listed = async () => {
      const res = await call('GET', '/api/workspaces');
      expect(res.status).toBe(200);
      return res.json as KeptWorkspace[];
    };
    expect(await listed()).toEqual([]);

    // Completed and merged: removed automatically, not listed.
    const merged = h.run('合并完成');
    await h.waitStatus(merged.id, 'waiting_approval');
    await call('POST', `/api/runs/${merged.id}/approve`, {});
    await h.waitStatus(merged.id, 'completed');

    // Cancelled: keeps its workspace.
    const cancelled = h.run('第一行目标\n更多说明');
    await h.waitStatus(cancelled.id, 'waiting_approval');
    await call('POST', `/api/runs/${cancelled.id}/cancel`);
    const kept = h.master.store.getRun(cancelled.id) as Run & {
      worktreePath: string;
      branch: string;
    };

    // Running and queued behind it: in use, not listed.
    h.scripts.coder = async (ctx) => {
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      return { finalMessage: '' };
    };
    const running = h.run('执行中');
    // Two runs of coder + reviewer so far, then this one's coder.
    await waitFor(() => hh.fake.calls.length === 5, 'agent start');
    const queued = h.run('排队');
    expect(h.master.store.getRun(running.id).status).toBe('running');
    expect(h.master.store.getRun(queued.id).status).toBe('queued');

    const items = await listed();
    expect(items).toEqual([
      {
        run: {
          id: cancelled.id,
          title: '第一行目标',
          repoId: h.repo.id,
          repoName: 'demo',
          status: 'cancelled',
          finishedAt: kept.finishedAt,
        },
        workspace: { path: kept.worktreePath, branch: kept.branch },
        worktreeExists: true,
        branchExists: true,
        recorded: true,
        canCleanUp: true,
      },
    ] satisfies KeptWorkspace[]);

    // Cleaned up: drops off the list.
    expect((await call('POST', `/api/runs/${cancelled.id}/cleanup`)).status).toBe(200);
    expect(await listed()).toEqual([]);

    // Once cancelled, the formerly running Run is listed; the queued one never had a workspace.
    await call('POST', `/api/runs/${queued.id}/cancel`);
    await call('POST', `/api/runs/${running.id}/cancel`);
    expect((await listed()).map((i) => i.run.id)).toEqual([running.id]);
  });

  it('lists what a failed or interrupted setup left behind, and kept workspaces of completed runs', async () => {
    const hh = await harness({ setupCommands: ['false'] });
    h = hh;
    // A failed setup ends the Run with its workspace on record.
    const failed = await h.waitStatus(h.run('准备失败').id, 'failed');
    expect(failed.worktreePath).not.toBeNull();

    // A setup interrupted by a cancel leaves its workspace behind without a record.
    h.master.store.updateRepo(h.repo.id, { setupCommands: ['sleep 30'] });
    const setup = h.run('准备中断');
    await waitFor(
      () => hh.master.store.listEvents(setup.id).some((e) => e.type === 'workspace.created'),
      'workspace created',
    );
    // Not finished yet while it runs.
    expect((await call('GET', '/api/workspaces')).json.map((i: KeptWorkspace) => i.run.id)).toEqual(
      [failed.id],
    );
    await call('POST', `/api/runs/${setup.id}/cancel`);
    const event = h.master.store.listEvents(setup.id).find((e) => e.type === 'workspace.created');
    const { path, branch } = (event as EventRow).data as { path: string; branch: string };
    expect(h.master.store.getRun(setup.id)).toMatchObject({ worktreePath: null, branch: null });

    // A completed Run whose branch is still there (here: made again by hand) is listed, but the
    // cleanup endpoint does not accept it.
    h.master.store.updateRepo(h.repo.id, { setupCommands: [] });
    const finished = h.run('已完成');
    await h.waitStatus(finished.id, 'waiting_approval');
    await call('POST', `/api/runs/${finished.id}/approve`, {});
    const completed = await h.waitStatus(finished.id, 'completed');
    git(h.repoDir, 'branch', completed.branch as string, 'main');

    const items = (await call('GET', '/api/workspaces')).json as KeptWorkspace[];
    expect(items.map((i) => i.run.id)).toEqual([finished.id, setup.id, failed.id]);
    expect(items[0]).toMatchObject({
      run: { status: 'completed' },
      worktreeExists: false,
      branchExists: true,
      recorded: true,
      canCleanUp: false,
    });
    expect(items[1]).toMatchObject({
      run: { id: setup.id, status: 'cancelled' },
      workspace: { path, branch },
      worktreeExists: true,
      branchExists: true,
      recorded: false,
      canCleanUp: true,
    });
    expect(items[2]).toMatchObject({
      run: { id: failed.id, status: 'failed' },
      workspace: { path: failed.worktreePath, branch: failed.branch },
      worktreeExists: true,
      branchExists: true,
      recorded: true,
      canCleanUp: true,
    });

    for (const id of [setup.id, failed.id]) {
      expect((await call('POST', `/api/runs/${id}/cleanup`)).status).toBe(200);
    }
    expect((await call('GET', '/api/workspaces')).json.map((i: KeptWorkspace) => i.run.id)).toEqual(
      [finished.id],
    );
  });

  it('exposes config with errors and warnings', async () => {
    h = await harness({ config: 'upgarde: { auto: true }\n' });
    const { json } = await call('GET', '/api/config');
    expect(json.language).toBe('zh');
    expect(json.agents.map((a: { id: string }) => a.id)).toEqual(['coder', 'coder2', 'reviewer']);
    expect(json.agents[0]).toMatchObject({ id: 'coder', model: 'coder' });
    expect(json.templates.map((t: { id: string }) => t.id)).toEqual(['dev']);
    // A typo in config.yaml does not stop the Master; the config page shows the warning.
    expect(json.warnings['config.yaml']).toEqual([
      expect.stringMatching(/^未知的配置项 upgarde，已忽略/),
    ]);
    // The CLIs it has adapters for, and whether they run read-only; the fake one starts no
    // executable, so nothing of it is checked.
    expect(json.clis).toEqual([
      {
        cli: 'fake',
        readOnly: true,
        bin: null,
        found: null,
        path: null,
        version: null,
        problem: null,
        checkedAt: null,
        checking: false,
      },
    ] satisfies CliInfo[]);
  });

  it('exposes config sources, disabled agents and invalid template files', async () => {
    const agents = `${TEST_AGENTS_YAML}  off: { cli: fake, model: off, enabled: false }\n`;
    const home = tmpDir('ares1-home-');
    writeFile(join(home, 'workflows', 'broken.yaml'), 'id: dev2\nstages: []\n');
    h = await harness({ home, agents });
    const { json } = (await call('GET', '/api/config')) as { json: ConfigView };
    // config.yaml leaves concurrency out: one Run of a repo at a time, no limit across repos.
    expect(json.perRepo).toBe(1);
    expect(json.maxRuns).toBeNull();
    // Existing fields are unchanged: only enabled agents and valid templates.
    expect(json.agents.map((a) => a.id)).toEqual(['coder', 'coder2', 'reviewer']);
    expect(json.templates.map((t) => t.id)).toEqual(['dev']);
    expect(json.errors['workflows/broken.yaml']).toBeDefined();

    expect(json.dir).toBe(home);
    expect(json.agentsFile).toEqual({ path: join(home, 'agents.yaml'), source: agents });
    expect(json.configFile.path).toBe(join(home, 'config.yaml'));
    expect(json.agentEntries.map((a) => [a.id, a.state])).toEqual([
      ['coder', 'enabled'],
      ['coder2', 'enabled'],
      ['reviewer', 'enabled'],
      ['off', 'disabled'],
    ]);
    expect(json.agentEntries[3]?.config).toMatchObject({ id: 'off', cli: 'fake', model: 'off' });
    expect(json.templateFiles.map((f) => [f.file, f.templateId])).toEqual([
      ['broken.yaml', null],
      ['dev.yaml', 'dev'],
    ]);
    expect(json.templateFiles[0]?.errors).toEqual(json.errors['workflows/broken.yaml']);
    expect(json.templateFiles[1]).toMatchObject({
      key: 'workflows/dev.yaml',
      path: join(home, 'workflows', 'dev.yaml'),
      source: TEST_WORKFLOW_YAML,
    });
  });

  it('exposes the templates each repo keeps, with what became of their files', async () => {
    h = await harness();
    const { repoDir, master } = h;
    const workflows = join(repoDir, '.ares1', 'workflows');
    const X = TEST_WORKFLOW_YAML.replace('id: dev', 'id: x');
    const commit = (files: Record<string, string>) => {
      for (const [file, source] of Object.entries(files)) writeFile(join(workflows, file), source);
      git(repoDir, 'add', '-A');
      git(repoDir, 'commit', '-q', '-m', 'workflows');
      return git(repoDir, 'rev-parse', 'HEAD');
    };
    const get = async () => ((await call('GET', '/api/config')) as { json: ConfigView }).json;
    expect((await get()).repoTemplates).toEqual([]);

    // One valid, one the home directory overrides (same id), one invalid.
    const first = commit({ 'x.yaml': X, 'dev.yaml': TEST_WORKFLOW_YAML, 'bad.yaml': 'id: bad\n' });
    // Uncommitted changes play no part.
    writeFile(join(workflows, 'y.yaml'), X.replace('id: x', 'id: y'));
    await master.repoWorkflows.refresh();
    const json = await get();
    // The home directory's own templates are as before.
    expect(json.templates.map((t) => t.id)).toEqual(['dev']);
    expect(json.repoTemplates).toHaveLength(1);
    const [demo] = json.repoTemplates;
    expect(demo).toMatchObject({ repo: 'demo', branch: 'main', sha: first });
    expect(demo?.templates.map((t) => t.id).sort()).toEqual(['dev', 'x']);
    expect(demo?.files.map((f) => [f.file, f.templateId, f.shadowed ?? false])).toEqual([
      ['bad.yaml', null, false],
      ['dev.yaml', 'dev', true],
      ['x.yaml', 'x', false],
    ]);
    expect(demo?.files[0]?.errors).toEqual(json.errors['demo:.ares1/workflows/bad.yaml']);
    expect(demo?.files[2]).toMatchObject({
      key: 'demo:.ares1/workflows/x.yaml',
      path: '.ares1/workflows/x.yaml',
      source: X,
      errors: [],
    });
    // The structured flag says it; the configuration's warnings word it.
    expect(demo?.files[1]?.warnings).toEqual([]);
    expect(json.warnings['demo:.ares1/workflows/dev.yaml']).toEqual([
      expect.stringMatching(/^数据目录里也有 id 为 dev 的模板（workflows\/dev\.yaml）/),
    ]);

    // Broken on the target branch: the version that last loaded stays, marked with its commit.
    const second = commit({ 'x.yaml': 'id: [\n' });
    await master.repoWorkflows.refresh();
    const broken = (await get()).repoTemplates[0];
    expect(broken?.sha).toBe(second);
    const x = broken?.files.find((f) => f.file === 'x.yaml');
    expect(x).toMatchObject({ templateId: 'x', source: 'id: [\n', errors: [], warnings: [] });
    expect(x?.lastGood).toMatchObject({ sha: first, source: X });
    expect(x?.lastGood?.errors).toEqual([expect.stringMatching(/不是合法的 YAML/)]);
    expect(broken?.templates.find((t) => t.id === 'x')?.name).toBe('测试流程');

    // Repos in name order.
    const other = initRepo();
    writeFile(join(other, '.ares1', 'workflows', 'z.yaml'), X.replace('id: x', 'id: z'));
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'workflows');
    expect((await call('POST', '/api/repos', { name: 'alpha', path: other })).status).toBe(201);
    expect((await get()).repoTemplates.map((r) => r.repo)).toEqual(['alpha', 'demo']);
  });

  it('streams events over SSE', async () => {
    h = await harness();
    const res = await h.master.app.request('/api/stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    h.run();
    let text = '';
    const decoder = new TextDecoder();
    while (!text.includes('run.created')) {
      const { value } = await reader.read();
      text += decoder.decode(value);
    }
    await reader.cancel();
    expect(text).toContain('event: event');
  });
});

describe('POST /api/notify/test', () => {
  /** The token in the webhook's address and headers: never to be returned. */
  const TOKEN = 'tk_secret_token';
  const WEBHOOK_URL = `https://hooks.example.com/hook?auth=${TOKEN}`;
  const notifyYaml = (opts: { system?: boolean; webhook?: boolean }) =>
    [
      'notify:',
      `  system: ${opts.system ?? false}`,
      ...(opts.webhook
        ? [
            '  webhook:',
            `    url: ${WEBHOOK_URL}`,
            `    headers: { Authorization: Bearer ${TOKEN} }`,
          ]
        : []),
      '',
    ].join('\n');

  /** A fetch that records its requests and answers each with `answer()`. */
  function fakeFetch(answer: () => Response = () => new Response('ok')) {
    const requests: { url: string; headers: Headers; body: string }[] = [];
    const fetch: Fetch = async (url, init) => {
      requests.push({
        url,
        headers: new Headers(init.headers),
        body: String(init.body),
      });
      return answer();
    };
    return { requests, fetch };
  }

  /** An execFile that records its calls and answers each with `fail()`'s error, if any. */
  function fakeExecFile(fail: () => Error | null = () => null) {
    const calls: { file: string; args: string[] }[] = [];
    const execFile: ExecFile = (file, args, _options, callback) => {
      calls.push({ file, args });
      callback(fail());
    };
    return { calls, execFile };
  }

  const failures = () => h?.master.store.listEventsOfType('notify.webhook_failed', '') ?? [];
  const globalEventIds = () => h?.master.store.listGlobalEvents({ limit: 500 }).map((e) => e.id);
  const scoutFailed = () =>
    h?.master.store.event(null, 'scout.failed', {
      scoutId: 'scout_1',
      repo: 'demo',
      message: '侦察结果不符合约定',
      streak: SCOUT_FAILURE_NOTIFY_AFTER,
    });

  async function sendTest() {
    const res = await call('POST', '/api/notify/test');
    expect(res.status).toBe(200);
    // Neither the address nor the headers of the webhook come back.
    expect(res.text).not.toContain(TOKEN);
    expect(res.text).not.toContain('example.com');
    expect(res.text).not.toContain('Bearer');
    return res.json as NotifyTestResult;
  }

  it('sends through both channels and tells how each went, recording nothing', async () => {
    const hook = fakeFetch();
    const exec = fakeExecFile();
    h = await harness({
      config: notifyYaml({ system: true, webhook: true }),
      master: { platform: 'darwin', fetch: hook.fetch, execFile: exec.execFile },
    });
    const before = globalEventIds();
    const startedAt = new Date().toISOString();
    expect(await sendTest()).toEqual({
      system: { enabled: true, supported: true, ok: true, reason: null },
      webhook: { enabled: true, ok: true, status: 200, reason: null },
    } satisfies NotifyTestResult);

    expect(exec.calls).toEqual([
      { file: 'osascript', args: ['-e', noticeScript('测试通知', testNoticeText().body)] },
    ]);
    expect(hook.requests).toHaveLength(1);
    const [request] = hook.requests;
    expect(request?.url).toBe(WEBHOOK_URL);
    expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers.get('content-type')).toBe('application/json');
    const payload = JSON.parse(request?.body ?? '');
    expect(payload).toEqual({
      kind: 'test',
      title: '测试通知',
      body: '这是一条测试通知，收到说明通知通道可用。',
      text: '测试通知\n这是一条测试通知，收到说明通知通道可用。',
      runId: null,
      about: 'master',
      eventType: 'notify.test',
      at: expect.any(String),
    });
    expect(payload.at >= startedAt).toBe(true);
    // A check of the channels, not something that happened: no event.
    expect(globalEventIds()).toEqual(before);
  });

  it('returns the HTTP status of a failing webhook without recording notify.webhook_failed', async () => {
    let answer = () => new Response('no', { status: 500, statusText: 'Internal Server Error' });
    const hook = fakeFetch(() => answer());
    h = await harness({
      config: notifyYaml({ webhook: true }),
      master: { platform: 'darwin', fetch: hook.fetch },
    });
    const before = globalEventIds();
    expect(await sendTest()).toEqual({
      system: { enabled: false, supported: true, ok: false, reason: null },
      webhook: { enabled: true, ok: false, status: 500, reason: 'HTTP 500 Internal Server Error' },
    } satisfies NotifyTestResult);
    expect(globalEventIds()).toEqual(before);

    // Not answering at all: the reason hides the address it names.
    answer = () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(`connect ECONNREFUSED ${WEBHOOK_URL}`), {
          code: 'ECONNREFUSED',
        }),
      });
    };
    expect((await sendTest()).webhook).toEqual({
      enabled: true,
      ok: false,
      status: null,
      reason: 'fetch failed (connect ECONNREFUSED ***)',
    });
    expect(failures()).toEqual([]);

    // The streak of the real notifications was left alone: their first failure is still told.
    scoutFailed();
    await h.master.webhook.idle();
    expect(failures()).toHaveLength(1);
    // A test getting through does not end their streak either: the next one is not told again.
    answer = () => new Response('ok', { status: 202 });
    expect((await sendTest()).webhook).toEqual({
      enabled: true,
      ok: true,
      status: 202,
      reason: null,
    });
    answer = () => new Response('no', { status: 500 });
    scoutFailed();
    await h.master.webhook.idle();
    expect(failures()).toHaveLength(1);
    expect(hook.requests.map((r) => JSON.parse(r.body).kind)).toEqual([
      'test',
      'test',
      'scout',
      'test',
      'scout',
    ]);
  });

  it('sends no webhook when none is set, and tells why a system notification failed', async () => {
    const hook = fakeFetch();
    let fail: Error | null = null;
    const exec = fakeExecFile(() => fail);
    h = await harness({
      config: notifyYaml({ system: true }),
      master: { platform: 'linux', fetch: hook.fetch, execFile: exec.execFile },
    });
    expect(await sendTest()).toEqual({
      system: { enabled: true, supported: true, ok: true, reason: null },
      webhook: { enabled: false, ok: false, status: null, reason: null },
    } satisfies NotifyTestResult);
    expect(hook.requests).toEqual([]);
    expect(exec.calls).toEqual([
      { file: 'notify-send', args: ['--app-name', '战神一号', '测试通知', testNoticeText().body] },
    ]);

    fail = Object.assign(new Error('spawn notify-send ENOENT'), { code: 'ENOENT' });
    const { system } = await sendTest();
    expect(system).toMatchObject({ enabled: true, ok: false });
    expect(system.reason).toContain('libnotify');
  });

  it('sends no system notification where the platform has none', async () => {
    const hook = fakeFetch();
    const exec = fakeExecFile();
    h = await harness({
      config: notifyYaml({ system: true, webhook: true }),
      master: { platform: 'win32', fetch: hook.fetch, execFile: exec.execFile },
    });
    expect(await sendTest()).toEqual({
      system: { enabled: false, supported: false, ok: false, reason: null },
      webhook: { enabled: true, ok: true, status: 200, reason: null },
    } satisfies NotifyTestResult);
    expect(exec.calls).toEqual([]);
    expect(hook.requests).toHaveLength(1);
  });

  it('sends nothing without a channel', async () => {
    const hook = fakeFetch();
    const exec = fakeExecFile();
    h = await harness({
      config: notifyYaml({}),
      master: { platform: 'darwin', fetch: hook.fetch, execFile: exec.execFile },
    });
    expect(await sendTest()).toEqual({
      system: { enabled: false, supported: true, ok: false, reason: null },
      webhook: { enabled: false, ok: false, status: null, reason: null },
    } satisfies NotifyTestResult);
    expect(exec.calls).toEqual([]);
    expect(hook.requests).toEqual([]);
  });

  it('follows the language of config.yaml', async () => {
    const hook = fakeFetch(() => new Response('no', { status: 503 }));
    const exec = fakeExecFile(() =>
      Object.assign(new Error('spawn notify-send ENOENT'), { code: 'ENOENT' }),
    );
    h = await harness({
      config: `language: en\n${notifyYaml({ system: true, webhook: true })}`,
      master: { platform: 'linux', fetch: hook.fetch, execFile: exec.execFile },
    });
    const res = await call('POST', '/api/notify/test');
    expect(res.text).not.toMatch(/[一-鿿]/);
    expect(res.json.system.reason).toContain('install libnotify');
    expect(JSON.parse(hook.requests[0]?.body ?? '')).toMatchObject({
      kind: 'test',
      title: 'Test notification',
      text: `Test notification\n${testNoticeText().body}`,
    });
    expect(hook.requests[0]?.body).not.toMatch(/[一-鿿]/);
    expect(exec.calls[0]?.args).toContain('Test notification');
  });
});

describe('GET /api/scouts', () => {
  it("returns each scout's gap analysis, null for a scout without one", async () => {
    h = await harness();
    const store = h.master.store;
    const scout = (status: Scout['status']) =>
      store.updateScout(
        store.createScout({
          repoId: (h as Harness).repo.id,
          issuesRepo: 'me/demo',
          trigger: 'auto',
          agentId: 'scout',
          model: null,
          logPath: '/l',
        }).id,
        { status },
      );
    const failed = scout('failed');
    const empty = store.updateScout(scout('completed').id, { gaps: [] });
    const gaps = [
      { goal: '永动', gap: '同一时间只跑一个 Run', evidence: ['src/engine/engine.ts:421'] },
    ];
    const found = store.updateScout(scout('completed').id, { gaps });

    const res = await call('GET', '/api/scouts?repo=demo');
    expect(res.status).toBe(200);
    const byId = new Map((res.json as Scout[]).map((s) => [s.id, s.gaps]));
    expect(byId.get(failed.id)).toBeNull();
    expect(byId.get(empty.id)).toEqual([]);
    expect(byId.get(found.id)).toEqual(gaps);
  });
});

describe('GET /api/github', () => {
  it("gives each repo's auto-accept limits, max_size L by default", async () => {
    const config = (acceptLines: string) => `
github:
  repos:
    demo:
      template: dev
      auto_accept:
${acceptLines}
`;
    h = await harness({ config: config('        max_risk: high'), github: new FakeGitHub() });
    const autoAccept = async () =>
      ((await call('GET', '/api/github')).json as GitHubStatus).repos[0]?.autoAccept;
    expect(await autoAccept()).toEqual({
      maxRisk: 'high',
      maxSize: 'L',
      maxPerDay: null,
      usedToday: 0,
    });

    writeFile(
      join(h.home, 'config.yaml'),
      config('        max_risk: low\n        max_size: M\n        max_per_day: 2'),
    );
    h.master.configWatcher.reload();
    expect(await autoAccept()).toEqual({
      maxRisk: 'low',
      maxSize: 'M',
      maxPerDay: 2,
      usedToday: 0,
    });
  });

  it("gives each repo's way of delivering, and why pr without push disables it", async () => {
    const config = (lines: string) => `
github:
  repos:
    demo:
      template: dev
${lines}`;
    h = await harness({ config: config(''), github: new FakeGitHub() });
    const repo = async () => ((await call('GET', '/api/github')).json as GitHubStatus).repos[0];
    expect(await repo()).toMatchObject({ push: false, deliver: 'push', problems: [] });

    const reload = (lines: string) => {
      writeFile(join((h as Harness).home, 'config.yaml'), config(lines));
      (h as Harness).master.configWatcher.reload();
    };
    reload('      push: true\n      deliver: pr\n');
    expect(await repo()).toMatchObject({ push: true, deliver: 'pr', problems: [] });

    // Without push the repo is disabled; the problem shows on the repo and the config page.
    reload('      deliver: pr\n');
    const problem =
      'deliver: pr 要求 push: true：开 PR 要先把 Run 的分支推送到 GitHub，PR 合并后还要从 GitHub 拉取目标分支';
    expect(await repo()).toMatchObject({ push: false, deliver: 'pr', problems: [problem] });
    const { json } = (await call('GET', '/api/config')) as { json: ConfigView };
    expect(json.errors[githubConfigKey('demo')]).toEqual([problem]);
  });

  it('says which platform it is, GitHub without a host or a token variable', async () => {
    h = await harness({ config: 'github:\n  repos: {}\n', github: new FakeGitHub() });
    expect((await call('GET', '/api/github')).json).toMatchObject({
      platform: 'github',
      host: null,
      enabled: true,
      // gh keeps its login itself.
      tokenEnv: null,
    } satisfies Partial<GitHubStatus>);
  });
});

describe('GET /api/gitlab', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;
  const CONFIG = `
gitlab:
  host: gitlab.example.com:8443
  poll_minutes: 3
  repos:
    demo:
      issues_repo: grp/sub/demo
      template: dev
      scout: { agent: scout, auto: false }
      push: true
`;

  it('gives the platform, its host and its repos, and polls it on demand', async () => {
    const gl = new FakeGitLab('grp/sub/demo', 'gitlab.example.com:8443');
    const gh = new FakeGitHub();
    h = await harness({ agents: AGENTS, config: CONFIG, gitlab: gl, github: gh });
    const res = await call('GET', '/api/gitlab');
    expect(res.status).toBe(200);
    const status = res.json as GitHubStatus;
    expect(status).toMatchObject({
      platform: 'gitlab',
      host: 'gitlab.example.com:8443',
      enabled: true,
      account: null,
      tokenEnv: null,
      pollMinutes: 3,
      lastPollAt: null,
      lastError: null,
    });
    expect(status.repos).toEqual([
      expect.objectContaining({
        name: 'demo',
        issuesRepo: 'grp/sub/demo',
        push: true,
        deliver: 'push',
        problems: [],
      }),
    ]);
    // GitHub's section is another's: none in config.yaml.
    expect((await call('GET', '/api/github')).json).toMatchObject({
      platform: 'github',
      enabled: false,
      repos: [],
    });

    gl.add({ title: '加 feature', labels: ['ares1:ready'] });
    const polled = await call('POST', '/api/gitlab/poll');
    expect(polled.status).toBe(200);
    expect((polled.json as GitHubStatus).lastPollAt).toEqual(expect.any(String));
    expect(h.master.store.listRuns()[0]?.issue).toMatchObject({
      repo: 'grp/sub/demo',
      platform: 'gitlab',
      url: 'https://gitlab.example.com:8443/grp/sub/demo/-/issues/1',
    });
    expect(gh.calls).toEqual([]);
  });

  it('gives deliver: mr for a repo delivering through merge requests, and why it needs push', async () => {
    const config = (lines: string) => `
gitlab:
  host: gitlab.example.com:8443
  repos:
    demo:
      issues_repo: grp/sub/demo
      template: dev
${lines}`;
    h = await harness({
      config: config('      push: true\n      deliver: mr\n'),
      gitlab: new FakeGitLab('grp/sub/demo', 'gitlab.example.com:8443'),
      github: new FakeGitHub(),
    });
    const repo = async () => ((await call('GET', '/api/gitlab')).json as GitHubStatus).repos[0];
    expect(await repo()).toMatchObject({ name: 'demo', push: true, deliver: 'mr', problems: [] });

    // Without push the repo is disabled; the problem shows on the repo and the config page.
    writeFile(join(h.home, 'config.yaml'), config('      deliver: mr\n'));
    h.master.configWatcher.reload();
    const problem =
      'deliver: mr 要求 push: true：开 MR 要先把 Run 的分支推送到 GitLab，MR 合并后还要从 GitLab 拉取目标分支';
    expect(await repo()).toMatchObject({ push: false, deliver: 'mr', problems: [problem] });
    const { json } = (await call('GET', '/api/config')) as { json: ConfigView };
    expect(json.errors[gitlabConfigKey('demo')]).toEqual([problem]);
  });

  it("tells on GET /api/config where each repo's requirements come from", async () => {
    const config = `
github:
  repos:
    hub:
      issues_repo: me/hub
      template: dev
      scout: { agent: reviewer, auto: false }
      auto_accept: { max_risk: low, max_per_day: 2 }
      auto_merge: true
      max_run_attempts: 1
      daily_budget_usd: 7.5
      push: true
      deliver: pr
    guessed: { template: dev }
gitlab:
  host: gitlab.example.com:8443
  repos:
    lab: { issues_repo: grp/sub/lab, template: dev, push: true, deliver: mr, watch_ci: true }
    hub: { issues_repo: grp/hub, template: dev }
gitea:
  url: https://example.com/gitea/
  repos:
    forge: { issues_repo: org/forge, template: dev, push: true, auto_merge: true }
    lab: { issues_repo: org/lab, template: dev }
    tea: { issues_repo: org/tea, template: dev }
backlog:
  repos:
    local: { template: dev, scout: { agent: reviewer, max_proposals: 3 } }
    lab: { template: dev }
    mirrored: { template: dev, push: true, remote: upstream }
    tea: { template: dev }
`;
    h = await harness({
      config,
      gitea: new FakeGitea(),
      gitlab: new FakeGitLab(),
      github: new FakeGitHub(),
    });
    const { json } = (await call('GET', '/api/config')) as { json: ConfigView };
    // The entries as loaded: the schema's defaults filled in, what is left out null.
    const defaults = {
      template: 'dev',
      scout: null,
      auto_accept: { max_risk: 'none', max_size: 'L', max_per_day: null },
      auto_merge: false,
      max_run_attempts: 3,
      daily_budget_usd: null,
    };
    // A name in two sources is the first's, as requirementSource has it; the later one is an error.
    expect(json.repoSources).toEqual({
      guessed: {
        source: 'github',
        issuesRepo: null,
        settings: { ...defaults, push: false, deliver: 'push', watch_ci: false },
      },
      hub: {
        source: 'github',
        issuesRepo: 'me/hub',
        settings: {
          template: 'dev',
          scout: {
            agent: 'reviewer',
            fallback_agents: [],
            auto: false,
            interval_minutes: 0,
            max_proposals: 5,
          },
          auto_accept: { max_risk: 'low', max_size: 'L', max_per_day: 2 },
          auto_merge: true,
          max_run_attempts: 1,
          daily_budget_usd: 7.5,
          push: true,
          deliver: 'pr',
          watch_ci: false,
        },
      },
      lab: {
        source: 'gitlab',
        host: 'gitlab.example.com:8443',
        issuesRepo: 'grp/sub/lab',
        settings: { ...defaults, push: true, deliver: 'mr', watch_ci: true },
      },
      // Gitea's address as loaded, without the trailing /: the dashboard links under it.
      forge: {
        source: 'gitea',
        url: 'https://example.com/gitea',
        issuesRepo: 'org/forge',
        settings: { ...defaults, auto_merge: true, push: true, deliver: 'push', watch_ci: false },
      },
      local: {
        source: 'backlog',
        settings: {
          ...defaults,
          scout: {
            agent: 'reviewer',
            fallback_agents: [],
            auto: true,
            interval_minutes: 0,
            max_proposals: 3,
          },
          push: false,
          remote: 'origin',
        },
      },
      mirrored: {
        source: 'backlog',
        settings: { ...defaults, push: true, remote: 'upstream' },
      },
      // Gitea comes after GitLab and before the local backlog.
      tea: {
        source: 'gitea',
        url: 'https://example.com/gitea',
        issuesRepo: 'org/tea',
        settings: { ...defaults, push: false, deliver: 'push', watch_ci: false },
      },
    });
    expect(Object.keys(json.errors)).toEqual(
      expect.arrayContaining([
        'config.yaml#gitlab.repos.hub',
        'config.yaml#backlog.repos.lab',
        'config.yaml#gitea.repos.lab',
        'config.yaml#backlog.repos.tea',
      ]),
    );
  });

  it('starts the scout of a GitLab repo through GitLab', async () => {
    const gl = new FakeGitLab();
    const gh = new FakeGitHub();
    h = await harness({ agents: AGENTS, config: CONFIG, gitlab: gl, github: gh });
    const t = h;
    t.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    const res = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(res.status).toBe(201);
    expect(res.json as Scout).toMatchObject({ trigger: 'manual', issuesRepo: 'grp/sub/demo' });
    await waitFor(
      () => t.master.store.getScout(res.json.id).status !== 'running' && !t.master.scouting.running,
      'scout to finish',
    );
    expect(t.master.store.getScout(res.json.id).status).toBe('completed');
    expect([...gl.projects]).toEqual(['grp/sub/demo']);
    expect(gh.calls).toEqual([]);
  });
});

describe('GET /api/gitea', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;
  const CONFIG = `
gitea:
  url: https://git.example.com:3000/gitea/
  account: ares-bot
  poll_minutes: 4
  repos:
    demo:
      issues_repo: org/demo
      template: dev
      scout: { agent: scout, auto: false }
      push: true
`;

  it('gives the platform, its address and its repos, and polls it on demand', async () => {
    const ge = new FakeGitea('org/demo', 'https://git.example.com:3000/gitea');
    const gl = new FakeGitLab();
    const gh = new FakeGitHub();
    h = await harness({ agents: AGENTS, config: CONFIG, gitea: ge, gitlab: gl, github: gh });
    const res = await call('GET', '/api/gitea');
    expect(res.status).toBe(200);
    const status = res.json as GitHubStatus;
    // The address as loaded, without the trailing /: the dashboard links to the issues under it.
    expect(status).toMatchObject({
      platform: 'gitea',
      host: 'https://git.example.com:3000/gitea',
      enabled: true,
      account: 'ares-bot',
      // The token's variable by default, which the dashboard names rather than a CLI's login.
      tokenEnv: 'GITEA_TOKEN',
      pollMinutes: 4,
      lastPollAt: null,
      lastError: null,
    });
    expect(status.repos).toEqual([
      expect.objectContaining({
        name: 'demo',
        issuesRepo: 'org/demo',
        push: true,
        deliver: 'push',
        problems: [],
      }),
    ]);
    // GitHub's and GitLab's sections are others': none in config.yaml.
    for (const path of ['/api/github', '/api/gitlab']) {
      expect((await call('GET', path)).json).toMatchObject({ enabled: false, repos: [] });
    }

    ge.add({ title: '加 feature', labels: ['ares1:ready'] });
    const polled = await call('POST', '/api/gitea/poll');
    expect(polled.status).toBe(200);
    expect((polled.json as GitHubStatus).lastPollAt).toEqual(expect.any(String));
    expect(h.master.store.listRuns()[0]?.issue).toMatchObject({
      repo: 'org/demo',
      platform: 'gitea',
      url: 'https://git.example.com:3000/gitea/org/demo/issues/1',
    });
    expect([...ge.projects]).toEqual(['org/demo']);
    expect(gh.calls).toEqual([]);
    expect(gl.calls).toEqual([]);
  });

  it('gives Gitea as off without a gitea section', async () => {
    h = await harness({ gitea: new FakeGitea(), github: new FakeGitHub() });
    expect((await call('GET', '/api/gitea')).json).toEqual({
      platform: 'gitea',
      host: null,
      enabled: false,
      account: null,
      tokenEnv: null,
      pollMinutes: 5,
      lastPollAt: null,
      lastError: null,
      repos: [],
    } satisfies GitHubStatus);
  });

  it('gives the token variable gitea.token_env names', async () => {
    h = await harness({
      config: 'gitea:\n  url: https://codeberg.org\n  token_env: MY_GITEA_PAT\n',
      gitea: new FakeGitea(),
      github: new FakeGitHub(),
    });
    expect((await call('GET', '/api/gitea')).json).toMatchObject({
      platform: 'gitea',
      host: 'https://codeberg.org',
      enabled: true,
      tokenEnv: 'MY_GITEA_PAT',
    } satisfies Partial<GitHubStatus>);
  });

  it('gives the problems of a repo whose Gitea settings are not in effect', async () => {
    h = await harness({
      config: `
gitea:
  url: https://gitea.example.com
  repos:
    demo: { issues_repo: org/demo, template: dev, deliver: pr }
`,
      gitea: new FakeGitea(),
      github: new FakeGitHub(),
    });
    const [repo] = ((await call('GET', '/api/gitea')).json as GitHubStatus).repos;
    // A pull request needs the Run's branch pushed, as on GitHub.
    expect(repo?.problems).toEqual([
      'deliver: pr 要求 push: true：开 PR 要先把 Run 的分支推送到 Gitea，PR 合并后还要从 Gitea 拉取目标分支',
    ]);
  });

  it('starts the scout of a Gitea repo through Gitea', async () => {
    const ge = new FakeGitea('org/demo', 'https://git.example.com:3000/gitea');
    const gh = new FakeGitHub();
    h = await harness({ agents: AGENTS, config: CONFIG, gitea: ge, github: gh });
    const t = h;
    t.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    const res = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(res.status).toBe(201);
    expect(res.json as Scout).toMatchObject({ trigger: 'manual', issuesRepo: 'org/demo' });
    await waitFor(
      () => t.master.store.getScout(res.json.id).status !== 'running' && !t.master.scouting.running,
      'scout to finish',
    );
    expect(t.master.store.getScout(res.json.id).status).toBe('completed');
    expect([...ge.projects]).toEqual(['org/demo']);
    expect(gh.calls).toEqual([]);
    // Its notification names Gitea, where what it filed is decided.
    const completed = t.master.store.listEventsOfType('scout.completed', '').map((e) => e.data);
    expect(completed).toEqual([expect.objectContaining({ repo: 'demo', platform: 'gitea' })]);
  });
});

describe('local backlog API', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;
  /** Only backlog.repos; `other` is not registered on the dashboard. */
  const CONFIG = `
backlog:
  poll_minutes: 7
  repos:
    demo:
      template: dev
      scout:
        agent: scout
        auto: false
        max_proposals: 3
      auto_accept:
        max_risk: low
        max_size: M
        max_per_day: 2
      auto_merge: true
      daily_budget_usd: 5
    other:
      template: dev
`;
  let gh: FakeGitHub;

  /** A Master whose GitHub is fake, so that any call to it shows in `gh.calls`. */
  async function start(config = CONFIG): Promise<Harness> {
    gh = new FakeGitHub();
    h = await harness({ agents: AGENTS, config, github: gh });
    return h;
  }

  /** A pending proposal of the repo, as a scout files it. */
  const propose = (repoId: string, title: string, risk: Proposal['risk'] = 'high') =>
    (h as Harness).master.store.createProposal({
      repoId,
      scoutId: null,
      title,
      category: 'improvement',
      size: 'M',
      risk,
      why: `${title}的原因`,
      evidence: ['run_abc 返工了 3 轮'],
      what: `${title}的做法`,
      acceptance: ['测试通过'],
    });

  const titles = async (path: string) =>
    ((await call('GET', path)).json as ProposalView[]).map((p) => p.title);

  /** Wait until the scout has ended, its temporary worktree deleted. */
  async function scoutDone(t: Harness, id: string): Promise<Scout> {
    await waitFor(
      () => t.master.store.getScout(id).status !== 'running' && !t.master.scouting.running,
      'scout to finish',
    );
    return t.master.store.getScout(id);
  }

  it("gives each repo's settings, scout, auto-accept and pending proposals", async () => {
    const t = await start();
    propose(t.repo.id, '要人定的');
    const rejected = propose(t.repo.id, '不想要的');
    t.master.store.updateProposal(rejected.id, { status: 'rejected', rejectReason: '不划算' });

    const res = await call('GET', '/api/backlog');
    expect(res.status).toBe(200);
    expect(res.json as BacklogStatus).toEqual({
      enabled: true,
      pollMinutes: 7,
      lastPollAt: null,
      lastError: null,
      repos: [
        {
          name: 'demo',
          template: 'dev',
          problems: [],
          scout: {
            agent: 'scout',
            fallbackAgents: [],
            fallback: null,
            auto: false,
            intervalMinutes: 0,
            maxProposals: 3,
            running: false,
            lastAt: null,
            waiting: null,
            openIteration: null,
          },
          autoAccept: { maxRisk: 'low', maxSize: 'M', maxPerDay: 2, usedToday: 0 },
          autoMerge: true,
          budget: { dailyUsd: 5, spentToday: 0, reached: false },
          maxRunAttempts: 3,
          pendingProposals: 1,
          push: false,
          remote: 'origin',
          remoteSync: null,
        },
        {
          name: 'other',
          template: 'dev',
          problems: ['仓库 other 没有在看板上登记'],
          scout: null,
          autoAccept: { maxRisk: 'none', maxSize: 'L', maxPerDay: null, usedToday: 0 },
          autoMerge: false,
          budget: { dailyUsd: null, spentToday: 0, reached: false },
          maxRunAttempts: 3,
          pendingProposals: 0,
          push: false,
          remote: 'origin',
          remoteSync: null,
        },
      ] satisfies BacklogRepoStatus[],
    });

    // A poll now: the proposal beyond auto-accept stays for a human, the scout only by hand.
    const polled = await call('POST', '/api/backlog/poll');
    expect(polled.status).toBe(200);
    const status = polled.json as BacklogStatus;
    expect(status.lastPollAt).toEqual(expect.any(String));
    expect(status.repos[0]).toMatchObject({
      pendingProposals: 1,
      scout: { waiting: { reason: '只在看板上手动触发' } },
    });
    expect(t.master.store.listRuns()).toHaveLength(0);
    expect(gh.calls).toEqual([]);
  });

  it('is disabled without a backlog section', async () => {
    // The config.yaml written on first start.
    h = await harness();
    expect((await call('GET', '/api/backlog')).json).toEqual({
      enabled: false,
      pollMinutes: 5,
      lastPollAt: null,
      lastError: null,
      repos: [],
    } satisfies BacklogStatus);
    expect((await call('GET', '/api/proposals')).json).toEqual([]);
  });

  it("gives what was seen of a repo's git remote: the last pull and push, a divergence, the latest failure", async () => {
    const repoDir = initRepo();
    const remote = tmpDir('ares1-remote-');
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    git(repoDir, 'remote', 'add', 'origin', remote);
    gh = new FakeGitHub();
    const t = await harness({
      agents: AGENTS,
      config: 'backlog:\n  repos:\n    demo:\n      template: dev\n      push: true\n',
      github: gh,
      repoDir,
      // The Master's merge of the remote's commits goes through whenever it does not conflict.
      verifyCommands: [],
    });
    h = t;
    const repoStatus = async () =>
      ((await call('GET', '/api/backlog')).json as BacklogStatus).repos[0];
    const sync = async () => (await repoStatus())?.remoteSync;
    /** Commit `file` in the clone at `dir`; returns the commit. */
    const commit = (dir: string, file: string) => {
      writeFile(join(dir, file), `${file}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', file);
      return git(dir, 'rev-parse', 'HEAD');
    };

    // Nothing seen before the first round.
    expect(await repoStatus()).toMatchObject({
      push: true,
      remote: 'origin',
      remoteSync: { lastPull: null, lastPush: null, diverged: null, error: null },
    });

    // The remote had no main yet: the push created it.
    const first = git(repoDir, 'rev-parse', 'main');
    await t.master.backlog.poll();
    const created = await sync();
    expect(created).toEqual({
      lastPull: { at: expect.any(String), commit: null },
      lastPush: { at: expect.any(String), commit: first },
      diverged: null,
      error: null,
    });

    const other = tmpDir('ares1-other-');
    git(other, 'clone', '-q', remote, '.');
    git(other, 'config', 'user.email', 'other@example.com');
    git(other, 'config', 'user.name', 'Other');

    // Commits on both sides that merge cleanly: the Master merges them and pushes the merge in
    // the same round, so no divergence is left to show.
    const theirsClean = commit(other, 'theirs.txt');
    git(other, 'push', '-q', 'origin', 'main');
    commit(repoDir, 'ours.txt');
    await t.master.backlog.poll();
    const mergedByMaster = git(repoDir, 'rev-parse', 'main');
    expect(await sync()).toEqual({
      lastPull: { at: expect.any(String), commit: theirsClean },
      lastPush: { at: expect.any(String), commit: mergedByMaster },
      diverged: null,
      error: null,
    });
    git(other, 'pull', '-q', 'origin', 'main');

    // Both sides change README.md: the merge conflicts and goes to a Run, which stays queued
    // with the work switch off; nothing is pushed meanwhile.
    t.master.engine.setWorking(false);
    writeFile(join(other, 'README.md'), '# theirs\n');
    const theirs = commit(other, 'theirs-readme.txt');
    git(other, 'push', '-q', 'origin', 'main');
    writeFile(join(repoDir, 'README.md'), '# ours\n');
    const ours = commit(repoDir, 'ours-readme.txt');
    await t.master.backlog.poll();
    const mergeRun = t.master.store.listRuns().find((r) => r.mergeRemote === theirs);
    if (!mergeRun) throw new Error('no merge Run');
    const diverged = await sync();
    expect(diverged).toEqual({
      lastPull: { at: expect.any(String), commit: theirs },
      lastPush: { at: expect.any(String), commit: mergedByMaster },
      diverged: {
        local: ours,
        remote: theirs,
        since: expect.any(String),
        mergedBy: 'run',
        runId: mergeRun.id,
      },
      error: null,
    });
    // Seen again: still since it was first seen, the pull of this round.
    await t.master.backlog.poll();
    const again = await sync();
    expect(again?.diverged).toEqual(diverged?.diverged);
    expect(again?.lastPull).toEqual({ at: expect.any(String), commit: theirs });

    // The Run is terminated: a human merges now.
    await t.master.engine.cancel(mergeRun.id);
    expect((await sync())?.diverged).toEqual({
      ...diverged?.diverged,
      mergedBy: 'human',
      runId: null,
    });

    // Out of reach: the latest failure, what was seen before kept.
    git(repoDir, 'remote', 'set-url', 'origin', join(tmpDir('ares1-gone-'), 'nothing-here'));
    await t.master.backlog.poll();
    expect(await sync()).toEqual({
      lastPull: again?.lastPull,
      lastPush: diverged?.lastPush,
      diverged: { ...diverged?.diverged, mergedBy: 'human', runId: null },
      error: {
        op: 'pull',
        message: expect.stringMatching(/^从远端 origin 拉取 main 失败：/),
        at: expect.any(String),
      },
    });

    // Reached again, the two merged by a human: no divergence, no failure.
    git(repoDir, 'remote', 'set-url', 'origin', remote);
    git(repoDir, 'merge', '-q', '--no-edit', '-X', 'ours', theirs);
    const merged = git(repoDir, 'rev-parse', 'main');
    await t.master.backlog.poll();
    expect(await sync()).toEqual({
      lastPull: { at: expect.any(String), commit: theirs },
      lastPush: { at: expect.any(String), commit: merged },
      diverged: null,
      error: null,
    });
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(merged);

    // The push refused while the fetch works.
    git(repoDir, 'remote', 'set-url', '--push', 'origin', join(tmpDir('ares1-gone-'), 'nope'));
    commit(repoDir, 'later.txt');
    await t.master.backlog.poll();
    expect(await sync()).toMatchObject({
      lastPull: { commit: merged },
      lastPush: { commit: merged },
      diverged: null,
      error: { op: 'push', message: expect.stringMatching(/^推送 main 到远端 origin 失败：/) },
    });

    // push: false: nothing of the remote, the name it has kept.
    writeFile(
      join(t.home, 'config.yaml'),
      'backlog:\n  repos:\n    demo:\n      template: dev\n      remote: origin\n',
    );
    expect(t.master.configWatcher.reload()).toBe(true);
    expect(await repoStatus()).toMatchObject({ push: false, remote: 'origin', remoteSync: null });
  });

  it("gives the remote's failure in English", async () => {
    const repoDir = initRepo();
    git(repoDir, 'remote', 'add', 'upstream', join(tmpDir('ares1-gone-'), 'nothing-here'));
    gh = new FakeGitHub();
    h = await harness({
      agents: AGENTS,
      config:
        'language: en\nbacklog:\n  repos:\n    demo:\n      template: dev\n      push: true\n      remote: upstream\n',
      github: gh,
      repoDir,
    });
    setLang('en');
    await h.master.backlog.poll();
    const status = (await call('GET', '/api/backlog')).json as BacklogStatus;
    expect(status.repos[0]).toMatchObject({ push: true, remote: 'upstream' });
    const error = status.repos[0]?.remoteSync?.error;
    // The fetch failed, and the round did not push after it.
    expect(error).toEqual({
      op: 'pull',
      message: expect.stringMatching(/^Fetching main from the remote upstream failed: /),
      at: expect.any(String),
    });
    // git's own output follows the colon, in whatever language git speaks here.
    expect(error?.message.split(': ')[0]).not.toMatch(/[一-鿿]/);
  });

  it('lists proposals newest first, filtered by repo and status', async () => {
    const t = await start();
    const other = t.master.store.createRepo({
      name: 'other',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    propose(t.repo.id, 'A');
    const b = propose(t.repo.id, 'B');
    t.master.store.updateProposal(b.id, { status: 'rejected', rejectReason: '不划算' });
    propose(other.id, 'C');

    const all = await call('GET', '/api/proposals');
    expect(all.status).toBe(200);
    expect((all.json as ProposalView[]).map((p) => [p.title, p.repo, p.status])).toEqual([
      ['C', 'other', 'pending'],
      ['B', 'demo', 'rejected'],
      ['A', 'demo', 'pending'],
    ]);
    expect(all.json[1]).toMatchObject({
      id: b.id,
      repoId: t.repo.id,
      rejectReason: '不划算',
      runId: null,
      runStatus: null,
      evidence: ['run_abc 返工了 3 轮'],
      acceptance: ['测试通过'],
    });
    expect(await titles('/api/proposals?repo=demo')).toEqual(['B', 'A']);
    expect(await titles(`/api/proposals?repo=${other.id}`)).toEqual(['C']);
    expect(await titles('/api/proposals?status=pending')).toEqual(['C', 'A']);
    expect(await titles('/api/proposals?repo=demo&status=rejected')).toEqual(['B']);
    expect(await titles('/api/proposals?repo=demo&status=accepted')).toEqual([]);
    expect(await titles('/api/proposals?limit=2')).toEqual(['C', 'B']);
    // The Master's proposals to fix the target branch, no longer needed once fixed another way.
    expect(await titles('/api/proposals?status=obsolete')).toEqual([]);
    t.master.store.updateProposal(b.id, { status: 'obsolete' });
    expect(await titles('/api/proposals?status=obsolete')).toEqual(['B']);
    t.master.store.updateProposal(b.id, { status: 'rejected' });

    expect((await call('GET', '/api/proposals?status=done')).status).toBe(400);
    expect((await call('GET', '/api/proposals?limit=0')).status).toBe(400);
    expect((await call('GET', '/api/proposals?limit=501')).status).toBe(400);
    expect((await call('GET', '/api/proposals?state=pending')).status).toBe(400);
    expect((await call('GET', '/api/proposals?repo=nowhere')).status).toBe(404);
  });

  it('says when a proposal whose Run failed is redone, and lists the failed ones', async () => {
    const t = await start();
    const store = t.master.store;
    const failedRun = (goal: string) => {
      const run = t.run(goal);
      const ended = '2026-11-25T08:00:00.000Z';
      return store.updateRun(run.id, { status: 'failed', finishedAt: ended, error: '失败了' });
    };
    const waiting = propose(t.repo.id, '等重做的');
    const run = failedRun('等重做的');
    const failure = { runId: run.id, attempt: 1, stage: '编码', error: '失败了' };
    store.updateProposal(waiting.id, {
      status: 'accepted',
      runId: run.id,
      redo: 'pending',
      failures: [failure],
    });
    const given = propose(t.repo.id, '放弃的');
    const last = failedRun('放弃的');
    store.updateProposal(given.id, {
      status: 'failed',
      runId: last.id,
      redo: 'exhausted',
      failures: [{ ...failure, runId: last.id }],
    });

    const listed = (await call('GET', '/api/proposals')).json as ProposalView[];
    // The first failure waits poll_minutes (7) after the Run ended.
    expect(listed.find((p) => p.id === waiting.id)).toMatchObject({
      status: 'accepted',
      runStatus: 'failed',
      attempt: 1,
      maxAttempts: 3,
      failures: [failure],
      redo: 'pending',
      redoAt: '2026-11-25T08:07:00.000Z',
      restartable: false,
    });
    expect(listed.find((p) => p.id === given.id)).toMatchObject({
      status: 'failed',
      runStatus: 'failed',
      attempt: 1,
      maxAttempts: 3,
      redo: 'exhausted',
      redoAt: null,
      restartable: true,
    });
    expect(await titles('/api/proposals?status=failed')).toEqual(['放弃的']);

    // A step of an iteration is redone the same way, only while its iteration still wants it.
    const step = propose(t.repo.id, '迭代的一步');
    const stepRun = failedRun('迭代的一步');
    const iteration = store.createIteration({
      repoId: t.repo.id,
      scoutId: null,
      source: 'local',
      issuesRepo: '',
      title: '本地迭代',
      goal: '本地仓库也能永动',
      readmeGoal: '永动',
      criteria: ['能演示'],
      outOfScope: [],
      children: [
        {
          title: '迭代的一步',
          category: 'feature',
          size: 'M',
          risk: 'low',
          why: '',
          evidence: [],
          what: '',
          acceptance: [],
          position: 1,
          criteria: [1],
          dependsOn: [],
          closeout: false,
          proposalId: step.id,
          status: 'running',
          runIds: [stepRun.id],
        },
      ],
    });
    store.updateIteration(iteration.id, { status: 'active' });
    store.updateProposal(step.id, {
      status: 'accepted',
      runId: stepRun.id,
      redo: 'pending',
      failures: [{ ...failure, runId: stepRun.id }],
      iterationId: iteration.id,
    });
    const redoAtOf = async (id: string) =>
      ((await call('GET', '/api/proposals')).json as ProposalView[]).find((p) => p.id === id)
        ?.redoAt;
    expect(await redoAtOf(step.id)).toBe('2026-11-25T08:07:00.000Z');
    // Its iteration's page tells the same of the step.
    const stepView = async () =>
      ((await call('GET', `/api/iterations/${iteration.id}`)).json as IterationView).children[0];
    expect(await stepView()).toMatchObject({
      proposalId: step.id,
      attempt: 1,
      maxAttempts: 3,
      redoAt: '2026-11-25T08:07:00.000Z',
      failures: [{ ...failure, runId: stepRun.id }],
      restartable: false,
    });
    // Cancelled by a human: the step is dropped and not redone.
    store.updateIteration(iteration.id, {
      status: 'cancelled',
      children: store
        .getIteration(iteration.id)
        .children.map((c) => ({ ...c, status: 'dropped' as const })),
    });
    expect(await redoAtOf(step.id)).toBeNull();
    expect((await stepView())?.redoAt).toBeNull();
  });

  it('starts a failed proposal over into a Run, its attempts from 1; any other, 409', async () => {
    const t = await start();
    const store = t.master.store;
    // Given up once its third Run failed.
    const failed = propose(t.repo.id, '失败的');
    const failedRun = store.updateRun(t.run('失败的').id, {
      status: 'failed',
      finishedAt: '2026-11-25T08:00:00.000Z',
      error: '失败了',
    }).id;
    store.updateProposal(failed.id, {
      status: 'failed',
      runId: failedRun,
      attempt: 3,
      redo: 'exhausted',
      failures: [{ runId: failedRun, attempt: 3, stage: '编码', error: '第 3 次失败了' }],
    });
    const before = (await call('GET', '/api/proposals?status=failed')).json as ProposalView[];
    expect(before).toMatchObject([
      { id: failed.id, attempt: 3, maxAttempts: 3, restartable: true },
    ]);

    const res = await call('POST', `/api/proposals/${failed.id}/restart`);
    expect(res.status).toBe(200);
    const { proposal, run } = res.json as ProposalRestarted;
    expect(run).toMatchObject({ repoId: t.repo.id, templateName: '测试流程' });
    expect(run.goal.startsWith('失败的\n\n')).toBe(true);
    expect(run.goal).toContain(`### 第 3 次（Run ${failedRun}，失败在「编码」阶段）`);
    expect(proposal).toMatchObject({
      id: failed.id,
      repo: 'demo',
      status: 'accepted',
      runId: run.id,
      runStatus: run.status,
      attempt: 1,
      maxAttempts: 3,
      redo: null,
      redoAt: null,
      failures: [expect.objectContaining({ runId: failedRun, attempt: 3 })],
      restartable: false,
    });
    expect(store.listGlobalEventsOfType('proposal.restarted').map((e) => e.data)).toEqual([
      {
        repo: 'demo',
        proposalId: failed.id,
        runId: run.id,
        failedRunId: failedRun,
        attempts: 3,
        maxAttempts: 3,
      },
    ]);
    await t.waitStatus(run.id, 'completed');
    expect((await call('GET', '/api/proposals?status=accepted')).json).toMatchObject([
      { id: failed.id, runId: run.id, runStatus: 'completed', attempt: 1, restartable: false },
    ]);

    // Not failed (any more): nothing to start over.
    expect(await call('POST', `/api/proposals/${failed.id}/restart`)).toMatchObject({
      status: 409,
      json: {
        error: `提案 ${failed.id} 没有失败：只有 Run 用完尝试次数、标为已失败的提案能重新开始`,
      },
    });
    const pending = propose(t.repo.id, '待处理的');
    expect(await call('POST', `/api/proposals/${pending.id}/restart`)).toMatchObject({
      status: 409,
      json: { error: `提案 ${pending.id} 还没有采纳，不用重新开始` },
    });
    await call('POST', `/api/proposals/${pending.id}/reject`, { reason: '不要' });
    expect(await call('POST', `/api/proposals/${pending.id}/restart`)).toMatchObject({
      status: 409,
      json: { error: `提案 ${pending.id} 已经被拒绝了，不能重新开始` },
    });
    expect((await call('POST', '/api/proposals/proposal_none/restart')).status).toBe(404);

    // A repo no longer in backlog.repos gets no Run.
    const third = store.createRepo({
      name: 'third',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    const elsewhere = store.updateProposal(propose(third.id, '别处的').id, {
      status: 'failed',
      redo: 'exhausted',
    });
    const listed = (await call('GET', `/api/proposals?repo=third`)).json as ProposalView[];
    // Its setting unknown, it may still be started over once it is back in backlog.repos.
    expect(listed).toMatchObject([{ id: elsewhere.id, maxAttempts: null, restartable: true }]);
    expect(await call('POST', `/api/proposals/${elsewhere.id}/restart`)).toMatchObject({
      status: 409,
      json: {
        error: '仓库 third 已经不在 config.yaml 的 backlog.repos 里，不能再重新开始它的提案',
      },
    });
    expect(store.getProposal(elsewhere.id).status).toBe('failed');
    // The Runs: the failed one, and the one it was started over with.
    expect(
      store
        .listRuns()
        .map((r) => r.id)
        .sort(),
    ).toEqual([failedRun, run.id].sort());
    expect(gh.calls).toEqual([]);
  });

  it('starts a failed step over: running again, its iteration active once nothing blocks it', async () => {
    const t = await start();
    const store = t.master.store;
    store.setWorking(false);
    const iteration = planIteration(t);
    // Both steps start at once, neither depending on the other.
    const [first, second] = stepsOf(t, iteration.id);
    if (!first || !second) throw new Error('no steps');
    store.updateProposal(second.id, { dependsOn: [] });
    store.updateIteration(iteration.id, {
      children: store.getIteration(iteration.id).children.map((c) => ({ ...c, dependsOn: [] })),
    });
    // Accepted by hand with the work switch off: their Runs wait in the queue.
    await call('POST', `/api/iterations/${iteration.id}/accept`);
    const ran = stepsOf(t, iteration.id).map((p) => p.runId ?? '');
    // Each Run failed, the attempts used up.
    for (const [i, p] of stepsOf(t, iteration.id).entries()) {
      const runId = ran[i] ?? '';
      store.updateRun(runId, { status: 'failed', finishedAt: new Date().toISOString() });
      store.updateProposal(p.id, {
        status: 'failed',
        redo: 'exhausted',
        attempt: 3,
        failures: [{ runId, attempt: 3, stage: '编码', error: '失败了' }],
      });
    }
    await call('POST', '/api/backlog/poll');
    const view = async () =>
      (await call('GET', `/api/iterations/${iteration.id}`)).json as IterationView;
    const blocked = await view();
    expect(blocked.status).toBe('blocked');
    expect(
      blocked.children.map((c) => [c.status, c.attempt, c.maxAttempts, c.restartable]),
    ).toEqual([
      ['failed', 3, 3, true],
      ['failed', 3, 3, true],
    ]);

    // The first started over: running again, the second still blocks the iteration.
    const res = await call('POST', `/api/proposals/${first.id}/restart`);
    expect(res.status).toBe(200);
    const { proposal, run } = res.json as ProposalRestarted;
    expect(proposal).toMatchObject({
      status: 'accepted',
      attempt: 1,
      iterationId: iteration.id,
      restartable: false,
    });
    expect(run.status).toBe('queued');
    const once = await view();
    expect(once.status).toBe('blocked');
    expect(once.children.map((c) => [c.status, c.runIds, c.attempt, c.restartable])).toEqual([
      ['running', [ran[0], run.id], 1, false],
      ['failed', [ran[1]], 3, true],
    ]);
    expect(once.children[0]?.runs.map((r) => [r.id, r.status])).toEqual([
      [ran[0], 'failed'],
      [run.id, 'queued'],
    ]);

    // The second too: nothing blocks it any more.
    expect((await call('POST', `/api/proposals/${second.id}/restart`)).status).toBe(200);
    const twice = await view();
    expect(twice.status).toBe('active');
    expect(twice.children.map((c) => c.status)).toEqual(['running', 'running']);
    expect(store.listGlobalEventsOfType('iteration.unblocked')).toHaveLength(1);
    expect(store.listGlobalEventsOfType('proposal.restarted').map((e) => e.data)).toEqual([
      expect.objectContaining({ proposalId: first.id, iterationId: iteration.id }),
      expect.objectContaining({ proposalId: second.id, iterationId: iteration.id }),
    ]);

    // A step of an iteration that is over is not started over.
    store.updateProposal(first.id, { status: 'failed', redo: 'exhausted' });
    await call('POST', `/api/iterations/${iteration.id}/cancel`);
    expect(await call('POST', `/api/proposals/${first.id}/restart`)).toMatchObject({
      status: 409,
      json: { error: `提案 ${first.id} 所在的迭代 ${iteration.id} 已经结束了，不能再重新开始它` },
    });
    expect(
      ((await call('GET', `/api/proposals?status=failed`)).json as ProposalView[]).map((p) => [
        p.id,
        p.restartable,
      ]),
    ).toEqual([[first.id, false]]);
    expect(gh.calls).toEqual([]);
  });

  it('writes a requirement of a human: started at once into a Run, or kept pending', async () => {
    const t = await start();
    const store = t.master.store;

    const started = await call('POST', '/api/proposals', {
      repo: 'demo',
      title: '  导出 Run 列表 \n 成 CSV ',
      what: '\n在 Run 列表页加一个导出按钮，导出成 CSV\n',
      acceptance: ['能导出', '  ', ' 有测试 '],
    });
    expect(started.status).toBe(201);
    const { proposal, run } = started.json as ProposalWritten;
    if (!run) throw new Error('no Run');
    expect(proposal).toMatchObject({
      repo: 'demo',
      repoId: t.repo.id,
      scoutId: null,
      author: 'human',
      title: '导出 Run 列表 成 CSV',
      category: 'feature',
      size: 'M',
      risk: 'mid',
      why: '',
      evidence: [],
      what: '在 Run 列表页加一个导出按钮，导出成 CSV',
      acceptance: ['能导出', '有测试'],
      status: 'accepted',
      auto: false,
      runId: run.id,
      runStatus: run.status,
      attempt: 1,
      maxAttempts: 3,
      decidedAt: expect.any(String),
    });
    expect(run).toMatchObject({ repoId: t.repo.id, templateName: '测试流程' });
    // The goal is the requirement's text, as for any proposal; the sections left empty are left out.
    expect(run.goal).toBe(
      [
        '导出 Run 列表 成 CSV',
        '',
        '### 要做什么',
        '',
        '在 Run 列表页加一个导出按钮，导出成 CSV',
        '',
        '### 验收标准',
        '',
        '- [ ] 能导出',
        '- [ ] 有测试',
      ].join('\n'),
    );
    const events = (type: string) => store.listGlobalEventsOfType(type).map((e) => e.data);
    expect(events('proposal.created')).toEqual([
      { repo: 'demo', proposalId: proposal.id, author: 'human', started: true },
    ]);
    // Accepted as a human accepts one: not among today's auto-accepts.
    expect(events('proposal.accepted')).toEqual([
      { repo: 'demo', proposalId: proposal.id, runId: run.id },
    ]);
    expect(events('proposal.auto_accepted')).toEqual([]);
    await t.waitStatus(run.id, 'completed');

    // Kept for later: pending, without a Run, with every field it was given.
    const kept = await call('POST', '/api/proposals', {
      repo: 'demo',
      title: '加个暗色主题',
      what: '看板跟随系统的暗色模式',
      why: ' 晚上看着刺眼 ',
      evidence: ['web/src/styles.css'],
      category: 'improvement',
      size: 'S',
      risk: 'low',
      start: false,
    });
    expect(kept.status).toBe(201);
    const draft = (kept.json as ProposalWritten).proposal;
    expect(kept.json).not.toHaveProperty('run');
    expect(draft).toMatchObject({
      repo: 'demo',
      author: 'human',
      status: 'pending',
      runId: null,
      runStatus: null,
      why: '晚上看着刺眼',
      evidence: ['web/src/styles.css'],
      acceptance: [],
      category: 'improvement',
      size: 'S',
      risk: 'low',
      decidedAt: null,
    });
    expect(events('proposal.created').at(-1)).toEqual({
      repo: 'demo',
      proposalId: draft.id,
      author: 'human',
      started: false,
    });
    expect(store.listRuns()).toHaveLength(1);
    // Listed with the others, its author told.
    expect(
      ((await call('GET', '/api/proposals?repo=demo')).json as ProposalView[]).map((p) => [
        p.title,
        p.author,
        p.status,
      ]),
    ).toEqual([
      ['加个暗色主题', 'human', 'pending'],
      ['导出 Run 列表 成 CSV', 'human', 'accepted'],
    ]);
    // Within auto-accept (low, up to M), yet a poll leaves it to its author.
    await call('POST', '/api/backlog/poll');
    expect(store.getProposal(draft.id).status).toBe('pending');
    // The human starts it when they want.
    const accepted = await call('POST', `/api/proposals/${draft.id}/accept`);
    expect(accepted.status).toBe(200);
    expect((accepted.json as ProposalAccepted).run.goal).toContain('### 为什么\n\n晚上看着刺眼');
    expect(gh.calls).toEqual([]);
  });

  it('refuses a requirement for a repo whose requirements are written elsewhere, saying where', async () => {
    const gl = new FakeGitLab('grp/lab');
    gh = new FakeGitHub();
    h = await harness({
      agents: AGENTS,
      github: gh,
      gitlab: gl,
      config: `
github:
  repos:
    hub:
      template: dev
gitlab:
  repos:
    lab:
      issues_repo: grp/lab
      template: dev
backlog:
  repos:
    demo:
      template: dev
    hub:
      template: dev
    other:
      template: dev
    broken:
      template: missing
`,
    });
    const write = (repo: unknown, extra: Record<string, unknown> = {}) =>
      call('POST', '/api/proposals', { repo, title: '一个需求', what: '要做的事', ...extra });

    // In github.repos too: its requirements come from GitHub.
    expect(await write('hub')).toMatchObject({
      status: 409,
      json: {
        error:
          '仓库 hub 的需求来自 GitHub（config.yaml 的 github.repos）：在它的 GitHub issue 里写需求，加上标签 ares1:ready 开工',
      },
    });
    expect(await write('lab')).toMatchObject({
      status: 409,
      json: {
        error:
          '仓库 lab 的需求来自 GitLab（config.yaml 的 gitlab.repos）：在它的 GitLab issue 里写需求，加上标签 ares1:ready 开工',
      },
    });
    expect(await write('nowhere')).toMatchObject({
      status: 404,
      json: {
        error:
          'config.yaml 的 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都没有 nowhere',
      },
    });
    expect(await write('other')).toMatchObject({
      status: 404,
      json: { error: '仓库 other 没有在看板上登记' },
    });
    expect(await write('broken')).toMatchObject({
      status: 409,
      json: { error: 'backlog.repos.broken 配置有误：模板 missing 不存在或无效' },
    });

    // Without a title or what to do, or with what the API does not take.
    for (const input of [
      { title: '  ' },
      { title: '' },
      { title: undefined },
      { title: 'x'.repeat(201) },
      { what: ' \n ' },
      { what: undefined },
      { what: 'x'.repeat(20_001) },
      { category: 'chore' },
      { size: 'XL' },
      { risk: 'none' },
      { start: 'yes' },
      { evidence: 'one line' },
      { extra: 1 },
    ]) {
      const res = await write('demo', input);
      expect(res.status, JSON.stringify(input).slice(0, 80)).toBe(400);
    }
    expect((await write('demo', { title: ' ' })).json.error).toContain('需求的标题不能为空');
    expect((await write('demo', { what: '' })).json.error).toContain('需求要写清楚要做什么');
    expect((await write('demo', { title: 'x'.repeat(201) })).json.error).toContain('最多 200 个字');
    expect((await write(undefined)).status).toBe(400);
    expect(h.master.store.listProposals()).toEqual([]);
    expect(h.master.store.listRuns()).toHaveLength(0);
    // The longest title taken.
    expect((await write('demo', { title: 'x'.repeat(200), start: false })).status).toBe(201);
    expect(gh.calls).toEqual([]);
  });

  it('keeps the requirement pending when its Run cannot be created, saying so', async () => {
    const t = await start();
    // The template's file gone after the config was loaded: no Run can be created from it.
    const engine = t.master.engine;
    const createRun = engine.createRun.bind(engine);
    engine.createRun = () => {
      throw new InvalidStateError('模板 dev 不存在');
    };
    const res = await call('POST', '/api/proposals', {
      repo: 'demo',
      title: '要开工的',
      what: '做点什么',
    });
    const [kept] = t.master.store.listProposals();
    if (!kept) throw new Error('not kept');
    expect(res).toMatchObject({
      status: 409,
      json: {
        error: `需求已经写成提案 ${kept.id}，留在待处理；但没能建 Run：模板 dev 不存在`,
      },
    });
    expect(kept).toMatchObject({ author: 'human', status: 'pending', runId: null });
    expect(t.master.store.listGlobalEventsOfType('proposal.created').map((e) => e.data)).toEqual([
      { repo: 'demo', proposalId: kept.id, author: 'human', started: true },
    ]);
    // Accepted by hand once the Run can be created.
    engine.createRun = createRun;
    expect((await call('POST', `/api/proposals/${kept.id}/accept`)).status).toBe(200);
  });

  it('writes a requirement in English, without Chinese left', async () => {
    setLang('en');
    await start(`language: en\n${CONFIG}`);
    const started = await call('POST', '/api/proposals', {
      repo: 'demo',
      title: 'Export runs',
      what: 'Add a CSV export',
    });
    expect(started.status).toBe(201);
    const run = (started.json as ProposalWritten).run;
    expect(run?.goal).toBe('Export runs\n\n### What to do\n\nAdd a CSV export');
    const errors = [
      (await call('POST', '/api/proposals', { repo: 'nowhere', title: 'a', what: 'b' })).json.error,
      (await call('POST', '/api/proposals', { repo: 'other', title: 'a', what: 'b' })).json.error,
      (await call('POST', '/api/proposals', { repo: 'demo', title: ' ', what: '' })).json.error,
      (await call('POST', '/api/proposals', { repo: 'demo', title: 'x'.repeat(201), what: 'b' }))
        .json.error,
    ];
    expect(errors).toEqual([
      'nowhere is in none of github.repos, gitlab.repos, gitea.repos and backlog.repos of config.yaml',
      'Repo other is not registered on the dashboard',
      'title: A requirement needs a title; what: A requirement needs what to do',
      'title: at most 200 characters',
    ]);
    expect(errors.join('\n')).not.toMatch(/[一-鿿]/);
  });

  it('edits a pending proposal, and accepting it gives a Run whose goal is the edited text', async () => {
    const t = await start();
    const store = t.master.store;
    const events = () => store.listGlobalEventsOfType('proposal.edited').map((e) => e.data);
    const scouted = propose(t.repo.id, '方向对的');
    expect(scouted.editedAt).toBeNull();

    const res = await call('PATCH', `/api/proposals/${scouted.id}`, {
      title: '  细节改过的 \n 标题 ',
      what: '\n新的做法\n',
      acceptance: ['新的验收', '  ', ' 有测试 '],
      // Given as it was: not a change.
      why: '方向对的的原因',
      risk: 'mid',
    });
    expect(res.status).toBe(200);
    const edited = res.json as ProposalView;
    expect(edited).toMatchObject({
      id: scouted.id,
      repo: 'demo',
      author: 'scout',
      title: '细节改过的 标题',
      what: '新的做法',
      why: '方向对的的原因',
      evidence: ['run_abc 返工了 3 轮'],
      acceptance: ['新的验收', '有测试'],
      category: 'improvement',
      size: 'M',
      // Still beyond auto_accept (max_risk low): it waits for a human.
      risk: 'mid',
      status: 'pending',
      runId: null,
      editedAt: expect.any(String),
    });
    // Only the names of the fields that changed, never their text.
    expect(events()).toEqual([
      { repo: 'demo', proposalId: scouted.id, fields: ['title', 'what', 'acceptance', 'risk'] },
    ]);
    expect(store.getProposal(scouted.id)).toMatchObject({
      title: '细节改过的 标题',
      editedAt: edited.editedAt,
    });
    expect((await call('GET', '/api/proposals?status=pending')).json).toMatchObject([
      { id: scouted.id, editedAt: edited.editedAt },
    ]);

    // The same again changes nothing: no event, editedAt kept.
    const same = await call('PATCH', `/api/proposals/${scouted.id}`, {
      title: '细节改过的 标题',
      risk: 'mid',
    });
    expect(same.status).toBe(200);
    expect(same.json).toMatchObject({ id: scouted.id, editedAt: edited.editedAt });
    expect(events()).toHaveLength(1);

    // An optional field may be emptied.
    const emptied = await call('PATCH', `/api/proposals/${scouted.id}`, {
      why: ' ',
      evidence: [],
      size: 'L',
    });
    expect(emptied.json).toMatchObject({ why: '', evidence: [], size: 'L' });
    // When it was edited last.
    const lastEdited = (emptied.json as ProposalView).editedAt;
    expect(lastEdited).not.toBeNull();
    expect(lastEdited && edited.editedAt && lastEdited >= edited.editedAt).toBe(true);
    expect(events().at(-1)).toEqual({
      repo: 'demo',
      proposalId: scouted.id,
      fields: ['why', 'evidence', 'size'],
    });

    const accepted = await call('POST', `/api/proposals/${scouted.id}/accept`);
    expect(accepted.status).toBe(200);
    const { proposal, run } = accepted.json as ProposalAccepted;
    expect(proposal).toMatchObject({ status: 'accepted', editedAt: lastEdited });
    expect(run.goal).toBe(
      [
        '细节改过的 标题',
        '',
        '### 要做什么',
        '',
        '新的做法',
        '',
        '### 验收标准',
        '',
        '- [ ] 新的验收',
        '- [ ] 有测试',
      ].join('\n'),
    );
    expect(gh.calls).toEqual([]);
  });

  it('refuses to edit a decided proposal or a step of an iteration (409), or an invalid edit (400)', async () => {
    const t = await start();
    const store = t.master.store;
    const patch = (id: string, input?: unknown) => call('PATCH', `/api/proposals/${id}`, input);

    const accepted = propose(t.repo.id, '采纳了的');
    await call('POST', `/api/proposals/${accepted.id}/accept`);
    const rejected = propose(t.repo.id, '拒绝了的');
    await call('POST', `/api/proposals/${rejected.id}/reject`, { reason: '不要' });
    const failed = store.updateProposal(propose(t.repo.id, '失败了的').id, {
      status: 'failed',
      redo: 'exhausted',
    });
    expect(await patch(accepted.id, { title: '改' })).toMatchObject({
      status: 409,
      json: { error: `提案 ${accepted.id} 已经采纳过了；只有待处理的提案能修改` },
    });
    expect(await patch(rejected.id, { title: '改' })).toMatchObject({
      status: 409,
      json: { error: `提案 ${rejected.id} 已经被拒绝了；只有待处理的提案能修改` },
    });
    expect(await patch(failed.id, { what: '改' })).toMatchObject({
      status: 409,
      json: {
        error: `提案 ${failed.id} 已经采纳过，Run 失败 1 次后不再重做了；只有待处理的提案能修改`,
      },
    });

    // A step of an iteration, pending with it, is decided with it as a whole.
    const iteration = planIteration(t);
    const [step] = stepsOf(t, iteration.id);
    if (!step) throw new Error('no steps');
    expect(await patch(step.id, { risk: 'low' })).toMatchObject({
      status: 409,
      json: {
        error: `提案 ${step.id} 是迭代 ${iteration.id} 的子项，要按迭代整体决定，不能单独修改`,
      },
    });

    // A repo no longer in backlog.repos.
    const third = store.createRepo({
      name: 'third',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    const elsewhere = propose(third.id, '别处的');
    expect(await patch(elsewhere.id, { title: '改' })).toMatchObject({
      status: 409,
      json: {
        error:
          '仓库 third 已经不在 config.yaml 的 backlog.repos 里，不能再修改它的提案；拒绝还可以',
      },
    });
    expect((await patch('proposal_none', { title: '改' })).status).toBe(404);

    // Invalid edits, of a pending proposal: nothing to change, blank or too long texts, unknown
    // values or fields.
    const pending = propose(t.repo.id, '待处理的');
    const nothing =
      '(body): 至少要改一项：title、what、why、evidence、acceptance、category、size、risk';
    expect(await patch(pending.id, {})).toMatchObject({ status: 400, json: { error: nothing } });
    expect(await patch(pending.id)).toMatchObject({ status: 400, json: { error: nothing } });
    expect(await patch(pending.id, { title: ' \n ' })).toMatchObject({
      status: 400,
      json: { error: 'title: 需求的标题不能为空' },
    });
    expect(await patch(pending.id, { what: '' })).toMatchObject({
      status: 400,
      json: { error: 'what: 需求要写清楚要做什么' },
    });
    for (const input of [
      { title: 'x'.repeat(201) },
      { why: 'x'.repeat(20_001) },
      { acceptance: Array.from({ length: 51 }, () => 'a') },
      { evidence: '一条' },
      { risk: 'huge' },
      { size: 'XL' },
      { category: 'chore' },
      { title: null },
      { repo: 'demo', title: '改' },
      { start: true },
      { reason: '改' },
    ]) {
      expect((await patch(pending.id, input)).status, JSON.stringify(input).slice(0, 60)).toBe(400);
    }
    expect(store.getProposal(pending.id)).toEqual(pending);
    expect(store.listGlobalEventsOfType('proposal.edited')).toEqual([]);
    expect(store.getProposal(accepted.id).title).toBe('采纳了的');
    expect(store.getProposal(step.id)).toMatchObject({ risk: 'high', editedAt: null });
    expect(gh.calls).toEqual([]);
  });

  it('answers a wrong request the local backlog refuses by itself with 400, not 409', async () => {
    const t = await start();
    const pending = propose(t.repo.id, '待处理的');
    // The API's own checks come first; the backlog's (InvalidInputError) still answer 400 when a
    // request gets past them.
    const backlog = t.master.backlog;
    backlog.edit = () => {
      throw new InvalidInputError('需求的标题和要做什么都不能为空');
    };
    expect(await call('PATCH', `/api/proposals/${pending.id}`, { title: '改' })).toMatchObject({
      status: 400,
      json: { error: '需求的标题和要做什么都不能为空' },
    });
    backlog.write = () => {
      throw new InvalidInputError('需求的标题和要做什么都不能为空');
    };
    const written = await call('POST', '/api/proposals', { repo: 'demo', title: 't', what: 'w' });
    expect(written.status).toBe(400);
    // A request refused for the state it finds is still a conflict.
    backlog.write = () => {
      throw new InvalidStateError('backlog.repos.demo 配置有误');
    };
    expect(
      (await call('POST', '/api/proposals', { repo: 'demo', title: 't', what: 'w' })).status,
    ).toBe(409);
  });

  it("accepts a scout's proposal an edit puts within auto-accept; a human's draft stays pending", async () => {
    const t = await start();
    const store = t.master.store;
    const scouted = propose(t.repo.id, '侦察提的');

    const res = await call('PATCH', `/api/proposals/${scouted.id}`, { risk: 'low' });
    expect(res.status).toBe(200);
    const edited = res.json as ProposalView;
    expect(edited).toMatchObject({
      id: scouted.id,
      risk: 'low',
      status: 'accepted',
      auto: true,
      runId: expect.any(String),
      editedAt: expect.any(String),
    });
    const run = store.getRun(edited.runId ?? '');
    expect(run.goal.startsWith('侦察提的\n\n')).toBe(true);
    // The edit first, then the acceptance, as at a poll.
    expect(
      store
        .listGlobalEvents()
        .filter((e) => e.type.startsWith('proposal.'))
        .map((e) => [e.type, e.data])
        .reverse(),
    ).toEqual([
      ['proposal.edited', { repo: 'demo', proposalId: scouted.id, fields: ['risk'] }],
      ['proposal.auto_accepted', { repo: 'demo', proposalId: scouted.id, runId: run.id }],
    ]);

    // A human's draft is theirs to start, whatever its kind.
    const kept = await call('POST', '/api/proposals', {
      repo: 'demo',
      title: '人写的',
      what: '先存着',
      risk: 'high',
      start: false,
    });
    const draft = (kept.json as ProposalWritten).proposal;
    const human = await call('PATCH', `/api/proposals/${draft.id}`, { risk: 'low', size: 'S' });
    expect(human.json).toMatchObject({
      id: draft.id,
      author: 'human',
      risk: 'low',
      size: 'S',
      status: 'pending',
      runId: null,
    });

    // With the work switch off, nothing is accepted without a human.
    store.setWorking(false);
    const off = propose(t.repo.id, '开关关着时改的');
    expect((await call('PATCH', `/api/proposals/${off.id}`, { risk: 'low' })).json).toMatchObject({
      id: off.id,
      risk: 'low',
      status: 'pending',
      runId: null,
    });
    expect(store.listRuns().map((r) => r.id)).toEqual([run.id]);
    expect(gh.calls).toEqual([]);
  });

  it('keeps an edit when the auto-accept after it cannot create the Run, telling the backlog status', async () => {
    const t = await start();
    const engine = t.master.engine;
    engine.createRun = () => {
      throw new InvalidStateError('模板 dev 不存在');
    };
    const scouted = propose(t.repo.id, '侦察提的');
    const res = await call('PATCH', `/api/proposals/${scouted.id}`, { risk: 'low' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      risk: 'low',
      status: 'pending',
      editedAt: expect.any(String),
    });
    expect(t.master.store.listGlobalEventsOfType('proposal.edited')).toHaveLength(1);
    expect((await call('GET', '/api/backlog')).json).toMatchObject({
      lastError: { message: '模板 dev 不存在' },
    });
  });

  it('edits a proposal in English, without Chinese left', async () => {
    setLang('en');
    const t = await start(`language: en\n${CONFIG}`);
    const accepted = propose(t.repo.id, 'Accepted');
    await call('POST', `/api/proposals/${accepted.id}/accept`);
    const pending = propose(t.repo.id, 'Pending');
    const iteration = planIteration(t);
    const [step] = stepsOf(t, iteration.id);
    if (!step) throw new Error('no steps');
    const errors = [
      (await call('PATCH', `/api/proposals/${accepted.id}`, { title: 'x' })).json.error,
      (await call('PATCH', `/api/proposals/${step.id}`, { title: 'x' })).json.error,
      (await call('PATCH', `/api/proposals/${pending.id}`, {})).json.error,
      (await call('PATCH', `/api/proposals/${pending.id}`, { title: ' ', what: '' })).json.error,
    ];
    expect(errors).toEqual([
      `Proposal ${accepted.id} was accepted already; only a pending proposal can be edited`,
      `Proposal ${step.id} is a step of iteration ${iteration.id}, which is decided as a whole; its steps cannot be edited on their own`,
      '(body): Change at least one of title, what, why, evidence, acceptance, category, size, risk',
      'title: A requirement needs a title; what: A requirement needs what to do',
    ]);
    expect(errors.join('\n')).not.toMatch(/[一-鿿]/);
    const edited = await call('PATCH', `/api/proposals/${pending.id}`, {
      title: 'Pending, edited',
    });
    expect(edited.json).toMatchObject({ title: 'Pending, edited', status: 'pending' });
  });

  it('accepts a proposal into a Run, and rejects one only with a reason', async () => {
    const t = await start();
    const wanted = propose(t.repo.id, '要人定的');
    const unwanted = propose(t.repo.id, '不想要的', 'mid');

    const accepted = await call('POST', `/api/proposals/${wanted.id}/accept`);
    expect(accepted.status).toBe(200);
    const { proposal, run } = accepted.json as ProposalAccepted;
    expect(run).toMatchObject({ repoId: t.repo.id, templateName: '测试流程' });
    expect(run.goal.startsWith('要人定的\n\n')).toBe(true);
    expect(proposal).toMatchObject({
      id: wanted.id,
      repo: 'demo',
      status: 'accepted',
      auto: false,
      runId: run.id,
      runStatus: run.status,
      decidedAt: expect.any(String),
    });
    expect(t.master.store.getProposal(wanted.id).status).toBe('accepted');
    await t.waitStatus(run.id, 'completed');
    expect((await call('GET', '/api/proposals?status=accepted')).json).toMatchObject([
      { id: wanted.id, runId: run.id, runStatus: 'completed' },
    ]);

    // Decided already.
    const again = await call('POST', `/api/proposals/${wanted.id}/accept`);
    expect(again).toMatchObject({
      status: 409,
      json: { error: `提案 ${wanted.id} 已经采纳过了` },
    });
    expect(
      (await call('POST', `/api/proposals/${wanted.id}/reject`, { reason: '不要了' })).status,
    ).toBe(409);

    // A reason is required.
    for (const input of [{ reason: ' \n ' }, { reason: '' }, {}, undefined]) {
      const res = await call('POST', `/api/proposals/${unwanted.id}/reject`, input);
      expect(res.status).toBe(400);
      expect(res.json.error).toContain('拒绝提案时必须填写理由');
    }
    expect(
      (await call('POST', `/api/proposals/${unwanted.id}/reject`, { reason: 'x', why: 'y' }))
        .status,
    ).toBe(400);
    expect(t.master.store.getProposal(unwanted.id).status).toBe('pending');

    const rejected = await call('POST', `/api/proposals/${unwanted.id}/reject`, {
      reason: ' 太复杂，不划算 \n',
    });
    expect(rejected.status).toBe(200);
    expect(rejected.json as ProposalView).toMatchObject({
      id: unwanted.id,
      repo: 'demo',
      status: 'rejected',
      rejectReason: '太复杂，不划算',
      runId: null,
      runStatus: null,
    });
    expect(await call('POST', `/api/proposals/${unwanted.id}/accept`)).toMatchObject({
      status: 409,
      json: { error: `提案 ${unwanted.id} 已经被拒绝了` },
    });
    expect(
      (await call('POST', `/api/proposals/${unwanted.id}/reject`, { reason: '再拒' })).status,
    ).toBe(409);

    expect((await call('POST', '/api/proposals/proposal_none/accept')).status).toBe(404);
    expect(
      (await call('POST', '/api/proposals/proposal_none/reject', { reason: '没有' })).status,
    ).toBe(404);
    expect(t.master.store.listRuns()).toHaveLength(1);
    expect(gh.calls).toEqual([]);
  });

  /**
   * A pending iteration of the repo as the local backlog keeps it: a proposal per step, the
   * second depending on the first. Of `source` github, the same without proposals.
   */
  function planIteration(t: Harness, source: Iteration['source'] = 'local'): Iteration {
    const store = t.master.store;
    const iteration = store.createIteration({
      repoId: t.repo.id,
      scoutId: null,
      source,
      issuesRepo: source === 'github' ? 'me/demo' : '',
      title: '本地迭代',
      goal: '本地仓库也能永动',
      readmeGoal: '永动',
      criteria: ['能演示'],
      outOfScope: [],
      children: [],
      ...(source === 'github' ? { issue: { number: 1, url: 'https://github.com/me/demo/1' } } : {}),
    });
    const child = (title: string, position: number, dependsOn: number[]): IterationChild => ({
      title,
      category: 'feature',
      size: 'M',
      risk: 'high',
      why: `${title}的原因`,
      evidence: ['run_abc 返工了 3 轮'],
      what: `${title}的做法`,
      acceptance: ['测试通过'],
      position,
      criteria: [1],
      dependsOn,
      closeout: false,
      status: 'planned',
      runIds: [],
    });
    const children = [child('第一步', 1, []), child('第二步', 2, [1])];
    if (source === 'github') return store.updateIteration(iteration.id, { children });
    const first = propose(t.repo.id, '第一步');
    const second = propose(t.repo.id, '第二步');
    store.updateProposal(first.id, { iterationId: iteration.id });
    store.updateProposal(second.id, { iterationId: iteration.id, dependsOn: [first.id] });
    return store.updateIteration(iteration.id, {
      children: [
        { ...(children[0] as IterationChild), proposalId: first.id },
        { ...(children[1] as IterationChild), proposalId: second.id },
      ],
    });
  }

  /** The proposal of each step of an iteration, in the order of its plan. */
  const stepsOf = (t: Harness, id: string) =>
    t.master.store
      .getIteration(id)
      .children.map((c) => t.master.store.getProposal(c.proposalId ?? ''));

  it('accepts and cancels a local iteration as a whole, its steps never on their own', async () => {
    const t = await start();
    const iteration = planIteration(t);
    const [first, second] = stepsOf(t, iteration.id);
    if (!first || !second) throw new Error('no steps');

    // A step is decided with its iteration.
    const whole = `提案 ${second.id} 是迭代 ${iteration.id} 的子项，要和迭代一起整体采纳或拒绝`;
    expect(await call('POST', `/api/proposals/${second.id}/accept`)).toMatchObject({
      status: 409,
      json: { error: whole },
    });
    expect(
      await call('POST', `/api/proposals/${second.id}/reject`, { reason: '不要' }),
    ).toMatchObject({ status: 409, json: { error: whole } });
    // Nor is a pending one cancelled.
    expect(await call('POST', `/api/iterations/${iteration.id}/cancel`)).toMatchObject({
      status: 409,
      json: { error: `迭代 ${iteration.id} 还没有采纳，要拒绝它（填写理由），而不是终止` },
    });

    const accepted = await call('POST', `/api/iterations/${iteration.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.json as Iteration).toMatchObject({
      id: iteration.id,
      status: 'active',
      auto: false,
      decidedAt: expect.any(String),
    });
    // Every step accepted; only the first, which waits for nothing, became a Run.
    const [acceptedFirst, acceptedSecond] = stepsOf(t, iteration.id);
    expect([acceptedFirst?.status, acceptedSecond?.status]).toEqual(['accepted', 'accepted']);
    expect(acceptedFirst?.runId).toEqual(expect.any(String));
    expect(acceptedSecond?.runId).toBeNull();
    expect((accepted.json as Iteration).children.map((c) => c.status)).toEqual([
      'running',
      'waiting',
    ]);
    expect(await call('POST', `/api/iterations/${iteration.id}/accept`)).toMatchObject({
      status: 409,
      json: { error: `迭代 ${iteration.id} 已经采纳过了` },
    });
    expect(
      (await call('POST', `/api/iterations/${iteration.id}/reject`, { reason: '不要' })).status,
    ).toBe(409);

    const cancelled = await call('POST', `/api/iterations/${iteration.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.json as Iteration).toMatchObject({ id: iteration.id, status: 'cancelled' });
    const run = t.master.store.getRun(acceptedFirst?.runId ?? '');
    // Its Run had either been terminated or completed by then.
    expect(['cancelled', 'completed']).toContain(run.status);
    expect((await call('POST', `/api/iterations/${iteration.id}/cancel`)).status).toBe(409);
    expect((await call('POST', '/api/iterations/iteration_none/accept')).status).toBe(404);
    expect((await call('POST', '/api/iterations/iteration_none/cancel')).status).toBe(404);
    expect(gh.calls).toEqual([]);
  });

  it('rejects a pending local iteration only with a reason, its steps with it', async () => {
    const t = await start();
    const iteration = planIteration(t);
    for (const input of [{ reason: ' \n ' }, { reason: '' }, {}, undefined]) {
      const res = await call('POST', `/api/iterations/${iteration.id}/reject`, input);
      expect(res.status).toBe(400);
      expect(res.json.error).toContain('拒绝迭代时必须填写理由');
    }
    expect(
      (await call('POST', `/api/iterations/${iteration.id}/reject`, { reason: 'x', why: 'y' }))
        .status,
    ).toBe(400);
    expect(t.master.store.getIteration(iteration.id).status).toBe('pending');

    const rejected = await call('POST', `/api/iterations/${iteration.id}/reject`, {
      reason: ' 现在不做 \n',
    });
    expect(rejected.status).toBe(200);
    expect(rejected.json as Iteration).toMatchObject({ id: iteration.id, status: 'cancelled' });
    expect(stepsOf(t, iteration.id).map((p) => [p.status, p.rejectReason])).toEqual([
      ['rejected', '现在不做'],
      ['rejected', '现在不做'],
    ]);
    expect(await call('POST', `/api/iterations/${iteration.id}/accept`)).toMatchObject({
      status: 409,
      json: { error: `迭代 ${iteration.id} 已经不做了` },
    });
    expect(t.master.store.listRuns()).toEqual([]);
  });

  it('leaves an iteration of GitHub to GitHub', async () => {
    const t = await start();
    const iteration = planIteration(t, 'github');
    const onGitHub = `迭代 ${iteration.id} 在 GitHub 上：给迭代 issue 加上 ares1:ready 来采纳，关掉迭代 issue 来拒绝或终止`;
    for (const [path, input] of [
      ['accept', undefined],
      ['reject', { reason: '不要' }],
      ['cancel', undefined],
    ] as const) {
      expect(await call('POST', `/api/iterations/${iteration.id}/${path}`, input)).toMatchObject({
        status: 409,
        json: { error: onGitHub },
      });
    }
    expect(t.master.store.getIteration(iteration.id).status).toBe('pending');
    expect(gh.calls).toEqual([]);
  });

  it('shows an iteration with its steps, their Runs, its progress and what it used', async () => {
    const t = await start();
    const iteration = planIteration(t);
    const view = async () => {
      const res = await call('GET', `/api/iterations/${iteration.id}`);
      expect(res.status).toBe(200);
      return res.json as IterationView;
    };

    // Waiting to be accepted: nothing run, nothing used; the second step depends on the first.
    const pending = await view();
    expect(pending).toMatchObject({
      id: iteration.id,
      repo: 'demo',
      source: 'local',
      status: 'pending',
      goal: '本地仓库也能永动',
      criteria: ['能演示'],
      progress: { done: 0, total: 2 },
      totals: { runs: 0, costUsd: 0, costUnknown: false, elapsedMs: null, agentMs: 0 },
    });
    expect(pending.children.map((c) => [c.position, c.status, c.waitingFor, c.runs])).toEqual([
      [1, 'planned', [], []],
      [2, 'planned', [1], []],
    ]);
    expect(pending.children[0]).toMatchObject({ title: '第一步', what: '第一步的做法' });

    // The first step's agents report what they cost, the second's coder does not.
    let step = 0;
    t.scripts.coder = (ctx) => {
      step += 1;
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      writeFile(join(ctx.input.workdir, `step-${step}.txt`), 'ok\n');
      return step === 1 ? { ...done(), costUsd: 0.5 } : done();
    };
    t.scripts.reviewer = () => ({ ...review(), costUsd: 0.25 });

    // Accepted: the first step runs, the second waits for it.
    await call('POST', `/api/iterations/${iteration.id}/accept`);
    const [first] = stepsOf(t, iteration.id);
    const firstRun = first?.runId ?? '';
    await t.waitStatus(firstRun, 'completed');
    const started = await view();
    expect(started.status).toBe('active');
    expect(started.children.map((c) => [c.status, c.waitingFor])).toEqual([
      ['running', []],
      ['waiting', [1]],
    ]);
    expect(started.children[0]?.runs).toEqual([
      { id: firstRun, status: 'completed', costUsd: 0.75, costUnknown: false },
    ]);
    expect(started.totals).toMatchObject({ runs: 1, costUsd: 0.75, costUnknown: false });
    expect(started.totals.elapsedMs).toEqual(expect.any(Number));

    // The next check finds the first done and starts the second; the one after, the iteration done.
    await call('POST', '/api/backlog/poll');
    const second = stepsOf(t, iteration.id)[1];
    const secondRun = second?.runId ?? '';
    expect(secondRun).not.toBe('');
    await t.waitStatus(secondRun, 'completed');
    await call('POST', '/api/backlog/poll');
    const finished = await view();
    const stored = t.master.store.getIteration(iteration.id);
    // The second Run's coder reported no cost, so the total is a lower bound.
    expect(finished).toMatchObject({
      status: 'done',
      summary: expect.any(String),
      progress: { done: 2, total: 2 },
      totals: {
        runs: 2,
        costUsd: 1,
        costUnknown: true,
        elapsedMs: Date.parse(stored.endedAt ?? '') - Date.parse(stored.decidedAt ?? ''),
      },
    });
    expect(
      finished.children.map((c) => [
        c.status,
        c.waitingFor,
        c.runs.map((r) => [r.id, r.costUnknown]),
      ]),
    ).toEqual([
      ['done', [], [[firstRun, false]]],
      ['done', [], [[secondRun, true]]],
    ]);
    expect(finished.totals.agentMs).toBeGreaterThanOrEqual(0);

    expect((await call('GET', '/api/iterations/iteration_none')).status).toBe(404);
    expect(gh.calls).toEqual([]);
  });

  it('lists iterations of both sources newest first, by repo and status', async () => {
    const t = await start();
    const store = t.master.store;
    const older = planIteration(t, 'github');
    store.updateIteration(older.id, { status: 'done', endedAt: '2026-11-20T00:00:00.000Z' });
    const newer = planIteration(t);
    const other = store.createRepo({
      name: 'other',
      path: initRepo(),
      targetBranch: 'main',
      verifyCommands: [],
      setupCommands: [],
      mergeMode: 'direct',
    });
    const elsewhere = store.createIteration({
      repoId: other.id,
      scoutId: null,
      source: 'local',
      issuesRepo: '',
      title: '别处的迭代',
      goal: '别处',
      readmeGoal: '永动',
      criteria: [],
      outOfScope: [],
      children: [],
    });
    const ids = async (path: string) => {
      const res = await call('GET', path);
      expect(res.status).toBe(200);
      return (res.json as IterationView[]).map((i) => i.id);
    };

    const all = (await call('GET', '/api/iterations')).json as IterationView[];
    expect(all.map((i) => [i.id, i.repo, i.source, i.status])).toEqual([
      [elsewhere.id, 'other', 'local', 'pending'],
      [newer.id, 'demo', 'local', 'pending'],
      [older.id, 'demo', 'github', 'done'],
    ]);
    // An iteration of GitHub: its issue; its steps without issues have no Runs.
    expect(all[2]).toMatchObject({
      issue: { number: 1, url: 'https://github.com/me/demo/1' },
      issuesRepo: 'me/demo',
      progress: { done: 0, total: 2 },
      totals: { runs: 0, costUsd: 0, costUnknown: false, elapsedMs: null },
    });
    expect(all[2]?.children.map((c) => c.runs)).toEqual([[], []]);
    expect(all[0]).toMatchObject({ progress: { done: 0, total: 0 }, children: [] });

    expect(await ids('/api/iterations?repo=demo')).toEqual([newer.id, older.id]);
    expect(await ids(`/api/iterations?repo=${other.id}`)).toEqual([elsewhere.id]);
    expect(await ids('/api/iterations?status=done')).toEqual([older.id]);
    expect(await ids('/api/iterations?status=pending,active,blocked&repo=demo')).toEqual([
      newer.id,
    ]);
    expect(await ids('/api/iterations?status=active,blocked')).toEqual([]);
    expect(await ids('/api/iterations?limit=2')).toEqual([elsewhere.id, newer.id]);

    for (const path of [
      '/api/iterations?status=open',
      '/api/iterations?status=pending,',
      '/api/iterations?status=',
      '/api/iterations?limit=0',
      '/api/iterations?limit=501',
      '/api/iterations?state=pending',
    ]) {
      expect((await call('GET', path)).status, path).toBe(400);
    }
    expect((await call('GET', '/api/iterations?repo=nowhere')).status).toBe(404);
    expect(gh.calls).toEqual([]);
  });

  it('scouts a repo of backlog.repos by hand without GitHub, showing it the rejected reasons', async () => {
    const t = await start();
    const unwanted = propose(t.repo.id, '不想要的');
    await call('POST', `/api/proposals/${unwanted.id}/reject`, { reason: '和目标无关' });
    t.scripts.scout = () => ({
      structured: {
        gaps: [],
        proposals: [
          {
            title: '要人定的',
            category: 'improvement',
            size: 'M',
            risk: 'high',
            lead: 'problem',
            why: '原因',
            evidence: ['run_abc 返工了 3 轮'],
            what: '做法',
            acceptance: ['测试通过'],
          },
        ],
      },
    });

    const res = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(res.status).toBe(201);
    expect(res.json as Scout).toMatchObject({
      repoId: t.repo.id,
      trigger: 'manual',
      agentId: 'scout',
      issuesRepo: '',
    });
    const done = await scoutDone(t, res.json.id);
    expect(done.status).toBe('completed');
    const prompt = t.fake.calls.filter((c) => c.model === 'scout').at(-1)?.prompt ?? '';
    expect(prompt).toContain('不想要的');
    expect(prompt).toContain('和目标无关');
    expect(await titles('/api/proposals?repo=demo&status=pending')).toEqual(['要人定的']);

    // A repo not registered on the dashboard, and one of neither source.
    expect(await call('POST', '/api/scouts', { repo: 'other' })).toMatchObject({
      status: 404,
      json: { error: '仓库 other 没有在看板上登记' },
    });
    expect(await call('POST', '/api/scouts', { repo: 'nowhere' })).toMatchObject({
      status: 404,
      json: {
        error:
          'config.yaml 的 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都没有 nowhere',
      },
    });
    expect(gh.calls).toEqual([]);
  });

  it('scouts a repo in both github.repos and backlog.repos through GitHub', async () => {
    const t = await start(`
github:
  repos:
    demo:
      template: dev
      scout: { agent: scout, auto: false }
backlog:
  repos:
    demo:
      template: dev
      scout: { agent: scout, auto: false }
`);
    t.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    const res = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(res.status).toBe(201);
    expect((res.json as Scout).issuesRepo).not.toBe('');
    await scoutDone(t, res.json.id);
    expect(gh.calls.length).toBeGreaterThan(0);
    // The backlog entry is the one disabled, with the reason.
    const status = (await call('GET', '/api/backlog')).json as BacklogStatus;
    expect(status.repos[0]?.problems[0]).toContain('同时写在 github.repos 和 backlog.repos 里');
  });

  it('answers in English', async () => {
    const t = await start();
    // After the Master took config.yaml's language.
    setLang('en');
    const p = propose(t.repo.id, 'Wanted');
    const res = await call('POST', `/api/proposals/${p.id}/reject`, { reason: ' ' });
    expect(res).toMatchObject({
      status: 400,
      json: { error: 'reason: Rejecting a proposal needs a reason' },
    });
    expect((await call('POST', `/api/proposals/${p.id}/accept`)).status).toBe(200);
    const again = await call('POST', `/api/proposals/${p.id}/accept`);
    expect(again.json.error).toBe(`Proposal ${p.id} was accepted already`);
    const scout = await call('POST', '/api/scouts', { repo: 'nowhere' });
    expect(scout.json.error).toBe(
      'nowhere is in none of github.repos, gitlab.repos, gitea.repos and backlog.repos of config.yaml',
    );
    const status = (await call('GET', '/api/backlog')).json as BacklogStatus;
    expect(status.repos[1]?.problems).toEqual(['Repo other is not registered on the dashboard']);
    for (const text of [res.text, again.text, scout.text, JSON.stringify(status)]) {
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });
});

describe('POST /api/scouts with a direction', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;
  /** The repo demo in each source of requirements, scouted only by hand. */
  const SOURCES = {
    github: `
github:
  repos:
    demo:
      template: dev
      scout: { agent: scout, auto: false }
`,
    gitlab: `
gitlab:
  repos:
    demo:
      issues_repo: grp/sub/demo
      template: dev
      scout: { agent: scout, auto: false }
`,
    backlog: `
backlog:
  repos:
    demo:
      template: dev
      scout: { agent: scout, auto: false }
`,
  } as const;
  type Source = keyof typeof SOURCES;
  const ALL: Source[] = ['github', 'gitlab', 'backlog'];
  /** Where the repo's status is, with its scout's. */
  const STATUS: Record<Source, string> = {
    github: '/api/github',
    gitlab: '/api/gitlab',
    backlog: '/api/backlog',
  };

  async function start(source: Source): Promise<Harness> {
    h = await harness({
      agents: AGENTS,
      config: SOURCES[source],
      github: new FakeGitHub(),
      gitlab: new FakeGitLab(),
    });
    h.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    return h;
  }

  /** Wait until the scout has ended, its temporary worktree deleted. */
  async function scoutDone(t: Harness, id: string): Promise<Scout> {
    await waitFor(
      () => t.master.store.getScout(id).status !== 'running' && !t.master.scouting.running,
      'scout to finish',
    );
    return t.master.store.getScout(id);
  }

  const lastPrompt = (t: Harness) =>
    t.fake.calls.filter((c) => c.model === 'scout').at(-1)?.prompt ?? '';

  const startedEvent = (t: Harness, scoutId: string) =>
    t.master.store.listEventsOfType('scout.started', '').find((e) => e.data.scoutId === scoutId);

  /** An iteration of the repo under way, as its source keeps it. */
  function openIteration(t: Harness, source: Source, title = '导出报表') {
    return t.master.store.createIteration({
      repoId: t.repo.id,
      scoutId: null,
      source: source === 'backlog' ? 'local' : source,
      issuesRepo: source === 'backlog' ? '' : 'me/demo',
      title,
      goal: '能导出报表',
      readmeGoal: '适用于构建任何项目',
      criteria: ['能导出'],
      outOfScope: [],
      children: [],
    });
  }

  for (const source of ALL) {
    it(`records the direction on a scout of a ${source} repo and gives it to the scout`, async () => {
      const t = await start(source);
      const goal = '支持导出报表';
      const res = await call('POST', '/api/scouts', { repo: 'demo', goal: `  ${goal}\n` });
      expect(res.status).toBe(201);
      expect(res.json as Scout).toMatchObject({ trigger: 'manual', goal });
      expect(await scoutDone(t, res.json.id)).toMatchObject({ status: 'completed', goal });

      const prompt = lastPrompt(t);
      expect(prompt).toContain('## 人给出的方向');
      expect(prompt).toContain(`\`\`\`\n${goal}\n\`\`\``);
      expect(prompt).toContain('iteration 的 goal 要实现这句方向');
      expect(startedEvent(t, res.json.id)?.data).toEqual({
        scoutId: res.json.id,
        repo: 'demo',
        trigger: 'manual',
        goal,
        agent: 'scout',
      });
      const listed = (await call('GET', '/api/scouts?repo=demo')).json as Scout[];
      expect(listed.find((s) => s.id === res.json.id)?.goal).toBe(goal);
    });

    it(`refuses a direction while a ${source} repo has an iteration under way, not a scout without one`, async () => {
      const t = await start(source);
      const scoutStatus = async () => {
        const status = (await call('GET', STATUS[source])).json as GitHubStatus | BacklogStatus;
        return status.repos[0]?.scout;
      };
      expect((await scoutStatus())?.openIteration).toBeNull();
      const iteration = openIteration(t, source);
      expect((await scoutStatus())?.openIteration).toEqual({ id: iteration.id, title: '导出报表' });

      for (const status of ['pending', 'active', 'blocked'] as const) {
        t.master.store.updateIteration(iteration.id, { status });
        const refused = await call('POST', '/api/scouts', { repo: 'demo', goal: '支持导出报表' });
        expect(refused.status, status).toBe(409);
        expect(refused.json.error).toBe(
          '仓库 demo 有进行中的迭代「导出报表」：迭代结束之前侦察不规划新的迭代，只提让系统停转的问题，方向无处可用。请等它完成或终止它，再带方向侦察；不带方向的侦察照常可以发起',
        );
      }
      expect(t.master.store.listScouts()).toEqual([]);
      expect(t.master.store.listEventsOfType('scout.started', '')).toEqual([]);

      // Without a direction the scout starts as before, following the iteration.
      const plain = await call('POST', '/api/scouts', { repo: 'demo' });
      expect(plain.status).toBe(201);
      expect((plain.json as Scout).goal).toBeNull();
      await scoutDone(t, plain.json.id);
      expect(lastPrompt(t)).toContain('## 进行中的迭代');

      // Once the iteration is over, a direction is taken again.
      t.master.store.updateIteration(iteration.id, { status: 'cancelled' });
      expect((await scoutStatus())?.openIteration).toBeNull();
      const directed = await call('POST', '/api/scouts', { repo: 'demo', goal: '支持导出报表' });
      expect(directed.status).toBe(201);
      await scoutDone(t, directed.json.id);
      expect(lastPrompt(t)).toContain('## 人给出的方向');
    });
  }

  it('refuses a blank or too long direction, and takes one of the longest length', async () => {
    const t = await start('backlog');
    const blank = '侦察的方向不能是空白；不想给方向就不传 goal';
    for (const goal of ['', '   ', '\n\t']) {
      expect(await call('POST', '/api/scouts', { repo: 'demo', goal })).toMatchObject({
        status: 400,
        json: { error: `goal: ${blank}` },
      });
    }
    expect(
      await call('POST', '/api/scouts', { repo: 'demo', goal: 'x'.repeat(SCOUT_GOAL_MAX + 1) }),
    ).toMatchObject({ status: 400, json: { error: `goal: 最多 ${SCOUT_GOAL_MAX} 个字` } });
    expect((await call('POST', '/api/scouts', { repo: 'demo', goal: 42 })).status).toBe(400);
    expect((await call('POST', '/api/scouts', { repo: 'demo', goal: null })).status).toBe(400);
    expect(t.master.store.listScouts()).toEqual([]);

    // The limit counts what is left once trimmed.
    const longest = 'x'.repeat(SCOUT_GOAL_MAX);
    const res = await call('POST', '/api/scouts', { repo: 'demo', goal: ` ${longest} ` });
    expect(res.status).toBe(201);
    expect((await scoutDone(t, res.json.id)).goal).toBe(longest);
  });

  it('scouts without a direction as before', async () => {
    const t = await start('github');
    const res = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(res.status).toBe(201);
    expect(res.json as Scout).toMatchObject({ trigger: 'manual', goal: null });
    await scoutDone(t, res.json.id);
    const prompt = lastPrompt(t);
    expect(prompt).not.toContain('人给出的方向');
    expect(prompt).toContain('从差距分析里选最重要的一个缺口');
    expect(startedEvent(t, res.json.id)?.data).toEqual({
      scoutId: res.json.id,
      repo: 'demo',
      trigger: 'manual',
      goal: null,
      agent: 'scout',
    });
  });

  it('answers and prompts in English', async () => {
    const t = await start('backlog');
    // After the Master took config.yaml's language.
    setLang('en');
    const res = await call('POST', '/api/scouts', { repo: 'demo', goal: 'Export reports' });
    expect(res.status).toBe(201);
    await scoutDone(t, res.json.id);
    const prompt = lastPrompt(t);
    expect(prompt).toContain('## Direction from a human');
    expect(prompt).toContain('```\nExport reports\n```');
    expect(prompt).not.toMatch(/[一-鿿]/);

    const blank = await call('POST', '/api/scouts', { repo: 'demo', goal: ' ' });
    expect(blank).toMatchObject({
      status: 400,
      json: { error: "goal: A scout's direction cannot be blank; leave goal out to give none" },
    });
    const long = await call('POST', '/api/scouts', {
      repo: 'demo',
      goal: 'x'.repeat(SCOUT_GOAL_MAX + 1),
    });
    expect(long.json.error).toBe(`goal: at most ${SCOUT_GOAL_MAX} characters`);
    openIteration(t, 'backlog', 'Export reports');
    const refused = await call('POST', '/api/scouts', { repo: 'demo', goal: 'Export reports' });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe(
      'Repo demo has an iteration under way, "Export reports": until it is over, a scout plans no other iteration and only proposes problems that stop the system, so a direction has nothing to go into. Wait until it is done or cancel it, then scout with the direction; a scout without one can start as usual',
    );
    for (const text of [blank.text, long.text, refused.text]) {
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });
});

describe('GET /api/events', () => {
  it('lists the events of no Run, newest first, paged with before and limit', async () => {
    h = await harness();
    const store = h.master.store;
    // Whatever the Master recorded on its own at start, then ours interleaved with a Run's.
    const before = store.listGlobalEvents({ limit: 500 }).map((e) => e.id);
    const a = store.event(null, 'logs.pruned', { runs: 1, scouts: 0, files: 2, bytes: 10 });
    store.event('run-x', 'run.status', { status: 'running' });
    const b = store.event(null, 'github.error', { message: 'boom' });
    store.event('run-x', 'run.status', { status: 'completed' });
    const c = store.event(null, 'master.restarted', { pid: 1, startedAt: a.ts });

    const all = await call('GET', '/api/events');
    expect(all.status).toBe(200);
    const rows = all.json as EventRow[];
    expect(rows.every((e) => e.runId === null)).toBe(true);
    expect(rows.map((e) => e.id)).toEqual([c.id, b.id, a.id, ...before]);
    expect(rows[0]).toEqual({
      id: c.id,
      runId: null,
      ts: c.ts,
      type: 'master.restarted',
      data: { pid: 1, startedAt: a.ts },
    });

    const first = (await call('GET', '/api/events?limit=2')).json as EventRow[];
    expect(first.map((e) => e.id)).toEqual([c.id, b.id]);
    const next = (await call('GET', `/api/events?before=${b.id}&limit=2`)).json as EventRow[];
    expect(next[0]?.id).toBe(a.id);
    expect(next.every((e) => e.id < b.id && e.runId === null)).toBe(true);
    expect((await call('GET', `/api/events?before=${a.id}&limit=500`)).json).toEqual(
      rows.filter((e) => e.id < a.id),
    );

    // 200 by default.
    for (let i = 0; i < 200; i++) store.event(null, 'master.working', { on: i % 2 === 0 });
    expect(((await call('GET', '/api/events')).json as EventRow[]).length).toBe(200);
  });

  it('rejects invalid paging parameters', async () => {
    h = await harness();
    for (const q of [
      'limit=0',
      'limit=501',
      'limit=abc',
      'limit=1.5',
      'before=0',
      'before=-3',
      'before=x',
      'other=1',
    ]) {
      const res = await call('GET', `/api/events?${q}`);
      expect(res.status, q).toBe(400);
      expect(typeof res.json.error).toBe('string');
    }
    expect((await call('GET', '/api/events?limit=500')).status).toBe(200);
    expect((await call('GET', '/api/events?limit=1&before=1')).json).toEqual([]);
  });
});

describe('GET /api/stats', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
`;
  const CONFIG = `
github:
  repos:
    demo:
      template: dev
      scout:
        agent: scout
        auto: false
        max_proposals: 3
      auto_accept:
        max_risk: low
        max_per_day: 1
`;
  const proposal = (title: string, risk: 'low' | 'mid') => ({
    title,
    category: 'improvement',
    size: 'S',
    risk,
    lead: 'problem',
    why: `${title}的原因`,
    evidence: ['证据'],
    what: `${title}的做法`,
    acceptance: ['测试通过'],
  });
  const CODER_USAGE = { inputTokens: 100, outputTokens: 10, cachedTokens: 1000 };
  const REVIEW_USAGE = { inputTokens: 50, outputTokens: 5, cachedTokens: 500 };
  const localDay = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const span = (from: string, to: string | null) => (to ? Date.parse(to) - Date.parse(from) : 0);

  it('sums runs, rework, blocks, scouts and issues over a time range and a repo', async () => {
    const gh = new FakeGitHub();
    const hh = await harness({ agents: AGENTS, config: CONFIG, github: gh });
    h = hh;
    const store = hh.master.store;
    const coder = (write: string | null) => (ctx: FakeContext) => {
      if (write !== null) writeFile(join(ctx.input.workdir, 'feature.txt'), write);
      return { ...done(), costUsd: 0.5, usage: CODER_USAGE };
    };
    const reviewer =
      (...answers: ReturnType<typeof review>[]) =>
      () => ({ ...(answers.shift() ?? review()), costUsd: 0.25, usage: REVIEW_USAGE });

    // A: the check fails once (rework), the review sends it back once, then approved.
    const codes = [coder(null), coder('ok\n'), coder('ok again\n')];
    hh.scripts.coder = (ctx) => (codes.shift() ?? coder('ok\n'))(ctx);
    hh.scripts.reviewer = reviewer(review([{ severity: 'must', description: '少了测试' }]));
    const a = hh.run('A');
    await hh.waitStatus(a.id, 'waiting_approval');
    await call('POST', `/api/runs/${a.id}/approve`, {});
    await hh.waitStatus(a.id, 'completed');

    // B: the agent errors (blocked), a retry with coder2 (cost unknown) passes; left waiting.
    hh.scripts.coder = () => ({ status: 'failed', error: '模型不存在' });
    hh.scripts.coder2 = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return { ...done(), usage: { inputTokens: 200, outputTokens: 20 } };
    };
    hh.scripts.reviewer = reviewer();
    const b = hh.run('B', blockOnAgentError());
    await hh.waitStatus(b.id, 'blocked');
    await call('POST', `/api/runs/${b.id}/retry`, { agentId: 'coder2' });
    await hh.waitStatus(b.id, 'waiting_approval');

    // C: out of budget after the first execution, then terminated.
    hh.scripts.coder = coder('ok\n');
    const c = hh.run('C', blockOverBudget(0.4));
    await hh.waitStatus(c.id, 'blocked');
    await call('POST', `/api/runs/${c.id}/cancel`);

    // A scout proposes two issues; the low-risk one is accepted and becomes Run D.
    hh.scripts.scout = () => ({
      structured: { gaps: [], proposals: [proposal('低风险', 'low'), proposal('中风险', 'mid')] },
      costUsd: 0.3,
    });
    const scout = await hh.master.issues.startScout('demo', 'manual');
    await waitFor(() => store.listRuns().some((r) => r.issue), 'run from the issue');
    const d = store.listRuns().find((r) => r.issue) as Run;
    await hh.waitStatus(d.id, 'waiting_approval');
    await call('POST', `/api/runs/${d.id}/approve`, {});
    await hh.waitStatus(d.id, 'completed');
    await waitFor(() => store.getRun(d.id).issueSynced === 'completed', 'issue closed');
    expect(gh.get(1).state).toBe('closed');

    const res = await call('GET', '/api/stats?range=7d');
    expect(res.status).toBe(200);
    const stats = res.json as StatsView;
    const runIds = [a.id, b.id, c.id, d.id];
    const attempts = runIds.flatMap((id) => store.listRunAttempts(id));
    const finished = [a.id, d.id].map((id) => store.getRun(id));
    const [first = 0, second = 0] = finished.map((r) => span(r.createdAt, r.finishedAt));
    const approvals = runIds.flatMap((id) => store.listApprovals(id)).filter((x) => x.decidedAt);
    const blockWait = (id: string) => {
      const events = store.listEvents(id);
      const at = events.findIndex((e) => e.type === 'run.blocked');
      const next = events.slice(at).find((e) => e.type === 'run.status') as EventRow;
      return span((events[at] as EventRow).ts, next.ts);
    };
    const scoutRow = store.getScout(scout.id);

    expect(stats).toMatchObject({
      range: '7d',
      repoId: null,
      runs: {
        total: 4,
        byStatus: { completed: 2, waiting_approval: 1, cancelled: 1 },
        fromIssues: 1,
        autoAccepted: 1,
        issuesClosed: 1,
        completed: {
          count: 2,
          costUsd: 2.75,
          avgMs: Math.round((first + second) / 2),
          medianMs: Math.round((first + second) / 2),
        },
      },
      // A: 编码 ×2, 评审 ×2; B, C and D: 编码, 评审 (C's review is stopped by the budget).
      tasks: 10,
      attempts: 11,
      scouts: { total: 1, proposals: 2, autoAccepted: 1 },
      cost: {
        runsUsd: 3.5,
        scoutsUsd: 0.3,
        unknownAttempts: 2,
        unknownScouts: 0,
        trialsUsd: 0,
        unknownTrials: 0,
        byDay: [{ day: localDay(new Date()), runsUsd: 3.5, scoutsUsd: 0.3, trialsUsd: 0 }],
        byRepo: [{ repoId: hh.repo.id, repo: 'demo', runsUsd: 3.5, scoutsUsd: 0.3 }],
      },
      tokens: { input: 900, output: 90, cached: 7000 },
      time: {
        attemptsMs: attempts.reduce((n, x) => n + span(x.startedAt, x.endedAt), 0),
        scoutsMs: span(scoutRow.startedAt, scoutRow.endedAt),
        approvals: {
          count: 2,
          waitMs: approvals.reduce((n, x) => n + span(x.createdAt, x.decidedAt), 0),
        },
      },
      quality: {
        runs: 4,
        agentRounds: 5,
        reviewFails: 1,
        checkFails: 0,
        rejections: 0,
        reworks: 1,
      },
      blocks: [
        { kind: 'agent_error', count: 1, handled: 1, waitMs: blockWait(b.id) },
        { kind: 'budget', count: 1, handled: 1, waitMs: blockWait(c.id) },
      ],
    } satisfies Partial<StatsView>);
    expect(stats.since).toBe(statsSince('7d'));
    expect(stats.agents.map((x) => [x.agentId, x.model, x.attempts, x.scouts])).toEqual([
      ['coder', 'coder', 6, 0],
      ['reviewer', 'reviewer', 4, 0],
      ['scout', 'scout', 0, 1],
      ['coder2', 'coder2', 1, 0],
    ]);
    expect(stats.agents[0]).toMatchObject({
      costUsd: 2.5,
      costUnknown: 1,
      inputTokens: 500,
      outputTokens: 50,
      cachedTokens: 5000,
    });
    expect(stats.agents.map((x) => [x.costUsd, x.costUnknown])).toEqual([
      [2.5, 1],
      [1, 0],
      [0.3, 0],
      [0, 1],
    ]);
    expect(stats.agents.reduce((n, x) => n + x.durationMs, 0)).toBe(
      stats.time.attemptsMs + stats.time.scoutsMs,
    );

    // The repo filter: the same for demo, nothing for another repo; unknown ones are refused.
    const other = await call('POST', '/api/repos', { name: 'other', path: initRepo() });
    const demo = (await call('GET', '/api/stats?range=7d&repo=demo')).json as StatsView;
    expect({ ...demo, repoId: null, at: stats.at }).toEqual(stats);
    expect(demo.repoId).toBe(hh.repo.id);
    const empty = (await call('GET', `/api/stats?range=all&repo=${other.json.id}`))
      .json as StatsView;
    expect(empty).toMatchObject({
      repoId: other.json.id,
      since: null,
      runs: { total: 0, byStatus: {}, completed: { count: 0, avgMs: null, medianMs: null } },
      tasks: 0,
      attempts: 0,
      cost: { runsUsd: 0, scoutsUsd: 0, byDay: [], byRepo: [] },
      agents: [],
      blocks: [],
    });
    expect((await call('GET', '/api/stats?repo=nope')).status).toBe(404);
    expect((await call('GET', '/api/stats?range=year')).status).toBe(400);
    // Seven days by default.
    expect(((await call('GET', '/api/stats')).json as StatsView).range).toBe('7d');

    // Move C ten days back: out of today and the last 7 days, still within 30.
    const back = (iso: string | null) =>
      iso && new Date(Date.parse(iso) - 10 * 86_400_000).toISOString();
    const db = store.db;
    const old = store.getRun(c.id);
    db.prepare('UPDATE runs SET created_at = ?, finished_at = ? WHERE id = ?').run(
      back(old.createdAt),
      back(old.finishedAt),
      c.id,
    );
    for (const t of store.listRunTasks(c.id)) {
      db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(back(t.createdAt), t.id);
    }
    for (const x of store.listRunAttempts(c.id)) {
      db.prepare('UPDATE attempts SET started_at = ?, ended_at = ? WHERE id = ?').run(
        back(x.startedAt),
        back(x.endedAt),
        x.id,
      );
    }
    for (const e of store.listEvents(c.id)) {
      db.prepare('UPDATE events SET ts = ? WHERE id = ?').run(back(e.ts), e.id);
    }
    const week = (await call('GET', '/api/stats?range=7d')).json as StatsView;
    const today = (await call('GET', '/api/stats?range=today')).json as StatsView;
    const month = (await call('GET', '/api/stats?range=30d')).json as StatsView;
    for (const s of [week, today]) {
      expect(s).toMatchObject({
        runs: { total: 3, byStatus: { completed: 2, waiting_approval: 1 } },
        tasks: 8,
        attempts: 10,
        cost: { runsUsd: 3, byDay: [{ runsUsd: 3, scoutsUsd: 0.3 }] },
        blocks: [{ kind: 'agent_error', count: 1 }],
      });
    }
    expect(today.since).toBe(statsSince('today'));
    expect(month).toMatchObject({
      runs: { total: 4 },
      attempts: 11,
      cost: {
        runsUsd: 3.5,
        byDay: [
          { day: localDay(new Date(Date.now() - 10 * 86_400_000)), runsUsd: 0.5, scoutsUsd: 0 },
          { day: localDay(new Date()), runsUsd: 3, scoutsUsd: 0.3 },
        ],
      },
    });
  });

  it("sums the agents' trials apart, by the day they ended, and none of them for a repo", async () => {
    const hh = await harness();
    h = hh;
    const store = hh.master.store;
    const DAY = 86_400_000;
    /** An `agent.trialed` event that ended `daysAgo` days back. */
    const trialed = (daysAgo: number, data: Record<string, unknown>) => {
      const e = store.event(null, 'agent.trialed', {
        agent: 'coder',
        ok: true,
        kind: null,
        costUsd: null,
        durationMs: 1000,
        ...data,
      });
      store.db
        .prepare('UPDATE events SET ts = ? WHERE id = ?')
        .run(new Date(Date.now() - daysAgo * DAY).toISOString(), e.id);
    };
    trialed(0, { costUsd: 0.02 });
    // The CLI ran but reported no cost, and the agent has no price: unknown.
    trialed(0, { ok: false, kind: 'auth' });
    // Not installed, whether the check of the CLIs or the spawn told it: nothing ran or cost.
    trialed(0, { ok: false, kind: 'not_installed', costUsd: 0 });
    trialed(0, { ok: false, kind: 'not_installed' });
    // A day with nothing but a trial.
    trialed(3, { costUsd: 0.05 });
    // Out of the last 7 days, within 30.
    trialed(10, { ok: false, kind: 'rate_limited', costUsd: 1 });
    const today = localDay(new Date());
    const threeDaysAgo = localDay(new Date(Date.now() - 3 * DAY));
    const tenDaysAgo = localDay(new Date(Date.now() - 10 * DAY));
    const stats = async (query: string) =>
      (await call('GET', `/api/stats?${query}`)).json as StatsView;

    expect((await stats('range=7d')).cost).toEqual({
      runsUsd: 0,
      scoutsUsd: 0,
      unknownAttempts: 0,
      unknownScouts: 0,
      trialsUsd: 0.07,
      unknownTrials: 1,
      byDay: [
        { day: threeDaysAgo, runsUsd: 0, scoutsUsd: 0, trialsUsd: 0.05 },
        { day: today, runsUsd: 0, scoutsUsd: 0, trialsUsd: 0.02 },
      ],
      // A trial is no repo's.
      byRepo: [],
    } satisfies StatsView['cost']);
    expect((await stats('range=today')).cost).toMatchObject({
      trialsUsd: 0.02,
      unknownTrials: 1,
      byDay: [{ day: today, trialsUsd: 0.02 }],
    });
    for (const range of ['30d', 'all']) {
      expect((await stats(`range=${range}`)).cost).toMatchObject({
        trialsUsd: 1.07,
        unknownTrials: 1,
        byDay: [
          { day: tenDaysAgo, trialsUsd: 1 },
          { day: threeDaysAgo, trialsUsd: 0.05 },
          { day: today, trialsUsd: 0.02 },
        ],
      });
    }
    // Nothing of them once a repo is chosen.
    expect((await stats('range=all&repo=demo')).cost).toEqual({
      runsUsd: 0,
      scoutsUsd: 0,
      unknownAttempts: 0,
      unknownScouts: 0,
      trialsUsd: 0,
      unknownTrials: 0,
      byDay: [],
      byRepo: [],
    } satisfies StatsView['cost']);
  });
});

describe('GET /api/availability', () => {
  const NOW = Date.parse('2026-11-20T12:00:00.000Z');
  const HOUR = 3_600_000;
  /** `hours` hours from NOW (negative: before), as ISO. */
  const hour = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
  /** An event of no Run, recorded at `hours` from NOW. */
  const record = (type: string, hours: number, data: Record<string, unknown>) => {
    const store = (h as Harness).master.store;
    const e = store.event(null, type, data);
    store.db.prepare('UPDATE events SET ts = ? WHERE id = ?').run(hour(hours), e.id);
  };

  it('splits the last day and the last week, both ending now, by the switch and the sleeps', async () => {
    h = await harness({ master: { now: () => NOW } });
    // Recorded in the order they happened: each sleep once the machine had been awake a while.
    record('master.slept', -179, { from: hour(-200), to: hour(-180) });
    record('master.slept', -159, { from: hour(-170), to: hour(-160) });
    record('master.working', -100, { on: false });
    record('master.working', -90, { on: true });
    record('master.slept', -84, { from: hour(-95), to: hour(-85) });
    record('master.slept', -19, { from: hour(-30), to: hour(-20) });
    record('master.working', -10, { on: false });
    record('master.working', -6, { on: true });
    record('master.slept', -3, { from: hour(-8), to: hour(-4) });

    const res = await call('GET', '/api/availability');
    expect(res.status).toBe(200);
    const view = res.json as AvailabilityView;
    expect(view).toEqual({
      at: hour(0),
      // Off from -10 to -6; asleep from -24 (cut at the window) to -20, and from -6 to -4 (the
      // rest of that sleep was with the switch off).
      day: {
        from: hour(-24),
        to: hour(0),
        totalMs: 24 * HOUR,
        workingMs: (24 - 4 - 6) * HOUR,
        switchedOffMs: 4 * HOUR,
        sleptMs: (4 + 2) * HOUR,
      },
      // Off from -100 to -90 too; the sleep from -200 to -180 is before it, the one from -170 to
      // -160 cut at -168, and the one from -95 to -85 half with the switch off.
      week: {
        from: hour(-168),
        to: hour(0),
        totalMs: 168 * HOUR,
        workingMs: (168 - 14 - 25) * HOUR,
        switchedOffMs: (10 + 4) * HOUR,
        sleptMs: (8 + 5 + 10 + 2) * HOUR,
      },
    });
  });

  it('is all working time without a switch or a sleep recorded', async () => {
    h = await harness({ master: { now: () => NOW } });
    const view = (await call('GET', '/api/availability')).json as AvailabilityView;
    expect(view.day).toMatchObject({ workingMs: 24 * HOUR, switchedOffMs: 0, sleptMs: 0 });
    expect(view.week).toMatchObject({ workingMs: 168 * HOUR, switchedOffMs: 0, sleptMs: 0 });
  });
});

describe('GET /api/agents', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
  off: { cli: fake, model: off, enabled: false }
  broken: { cli: fake }
`;
  const CONFIG = `
github:
  repos:
    demo:
      template: dev
      scout:
        agent: scout
        auto: false
`;
  const LONG_ERROR = `模型不存在：${'x'.repeat(300)}`;

  it('sums executions, outcomes and costs per agent, with the latest error', async () => {
    const home = tmpDir('ares1-home-');
    const repoDir = initRepo();
    const gh = new FakeGitHub();
    const hh = await harness({ home, repoDir, agents: AGENTS, config: CONFIG, github: gh });
    h = hh;
    const store = hh.master.store;

    // No records yet: every agents.yaml entry, in file order, with zeros.
    const empty = (await call('GET', '/api/agents')).json as AgentSummary[];
    expect(empty.map((a) => [a.id, a.state])).toEqual([
      ['coder', 'enabled'],
      ['coder2', 'enabled'],
      ['reviewer', 'enabled'],
      ['scout', 'enabled'],
      ['off', 'disabled'],
      ['broken', 'invalid'],
    ]);
    expect(empty[0]).toMatchObject({
      entry: { id: 'coder', state: 'enabled', config: { cli: 'fake', model: 'coder' } },
      runs: { attempts: 0, costUsd: 0, costUnknown: 0, lastAt: null, lastError: null },
      scouts: { scouts: 0, costUsd: 0, costUnknown: 0, lastAt: null },
    });
    expect(empty[5]?.entry?.errors.length).toBeGreaterThan(0);

    // A: the check fails once (rework), then passes; the review passes.
    const codes = [null, 'ok\n'];
    hh.scripts.coder = (ctx) => {
      const write = codes.shift();
      if (write) writeFile(join(ctx.input.workdir, 'feature.txt'), write);
      return { ...done(), costUsd: 0.5 };
    };
    hh.scripts.reviewer = () => ({ ...review(), costUsd: 0.25 });
    const a = hh.run('A');
    await hh.waitStatus(a.id, 'waiting_approval');

    // B: the agent errors without a cost (blocked); a retry with coder2 (cost unknown) passes.
    hh.scripts.coder = () => ({ status: 'failed', error: `\n${LONG_ERROR}\n` });
    hh.scripts.coder2 = (ctx) => {
      writeFile(join(ctx.input.workdir, 'feature.txt'), 'ok\n');
      return done();
    };
    const b = hh.run('B', blockOnAgentError());
    await hh.waitStatus(b.id, 'blocked');
    await call('POST', `/api/runs/${b.id}/retry`, { agentId: 'coder2' });
    await hh.waitStatus(b.id, 'waiting_approval');

    // C: terminated while coding: stopped, without an outcome or a cost.
    hh.scripts.coder = () => new Promise(() => {});
    const c = hh.run('C');
    await waitFor(() => store.listRunAttempts(c.id, 'running').length === 1, 'C coding');
    await call('POST', `/api/runs/${c.id}/cancel`);
    await hh.waitStatus(c.id, 'cancelled');

    // Two scouts: one with a cost, one that reports none.
    const costs = [0.3, undefined];
    hh.scripts.scout = () => ({ structured: { gaps: [], proposals: [] }, costUsd: costs.shift() });
    for (let i = 0; i < 2; i++) {
      const scout = await hh.master.issues.startScout('demo', 'manual');
      // Also wait for the scout to delete its temporary worktree: until then the repo is busy.
      await waitFor(
        () => store.getScout(scout.id).status === 'completed' && !hh.master.issues.scoutRunning,
        'scout completed',
      );
    }

    const agents = (await call('GET', '/api/agents')).json as AgentSummary[];
    const byId = new Map(agents.map((x) => [x.id, x]));
    const attemptsOf = (agentId: string) =>
      [a.id, b.id, c.id]
        .flatMap((id) => store.listRunAttempts(id))
        .filter((x) => x.agentId === agentId);
    const coderAttempts = attemptsOf('coder');
    const failed = coderAttempts.find((x) => x.outcome === 'agent_error') as Attempt;
    expect(failed.runId).toBe(b.id);

    expect(byId.get('coder')?.runs).toEqual({
      // A: rework, passed; B: error; C: stopped.
      attempts: 4,
      passed: 1,
      rework: 1,
      agentError: 1,
      stopped: 1,
      costUsd: 1,
      // The error and the stopped execution reported no cost: unknown, not $0.
      costUnknown: 2,
      lastAt: coderAttempts.at(-1)?.startedAt,
      lastError: {
        attemptId: failed.id,
        runId: b.id,
        at: failed.endedAt,
        message: LONG_ERROR.slice(0, 200),
        truncated: true,
      },
    });
    expect(byId.get('coder2')?.runs).toMatchObject({
      attempts: 1,
      passed: 1,
      rework: 0,
      agentError: 0,
      stopped: 0,
      costUsd: 0,
      costUnknown: 1,
      lastError: null,
    });
    expect(byId.get('reviewer')?.runs).toMatchObject({
      attempts: 2,
      passed: 2,
      costUsd: 0.5,
      costUnknown: 0,
      lastAt: attemptsOf('reviewer').at(-1)?.startedAt,
    });
    expect(byId.get('reviewer')?.scouts.scouts).toBe(0);
    expect(byId.get('scout')).toMatchObject({
      state: 'enabled',
      runs: { attempts: 0, costUsd: 0, costUnknown: 0 },
      scouts: { scouts: 2, costUsd: 0.3, costUnknown: 1 },
    });
    expect(byId.get('off')).toMatchObject({ state: 'disabled', runs: { attempts: 0 } });
    // The totals agree with the statistics page.
    const stats = (await call('GET', '/api/stats?range=all')).json as StatsView;
    const sum = (pick: (x: AgentSummary) => number) => agents.reduce((n, x) => n + pick(x), 0);
    expect(sum((x) => x.runs.attempts)).toBe(stats.attempts);
    expect(sum((x) => x.runs.costUsd)).toBeCloseTo(stats.cost.runsUsd, 8);
    expect(sum((x) => x.scouts.costUsd)).toBeCloseTo(stats.cost.scoutsUsd, 8);
    expect(sum((x) => x.runs.costUnknown)).toBe(stats.cost.unknownAttempts);
    expect(sum((x) => x.scouts.costUnknown)).toBe(stats.cost.unknownScouts);

    // coder2 leaves agents.yaml: still listed with its records, after the configured ones.
    await hh.close();
    h = await harness({
      home,
      repoDir,
      agents: AGENTS.replace(/\n {2}coder2:\n {4}cli: fake\n {4}model: coder2/, ''),
      config: CONFIG,
      github: gh,
    });
    const after = (await call('GET', '/api/agents')).json as AgentSummary[];
    expect(after.map((x) => [x.id, x.state])).toEqual([
      ['coder', 'enabled'],
      ['reviewer', 'enabled'],
      ['scout', 'enabled'],
      ['off', 'disabled'],
      ['broken', 'invalid'],
      ['coder2', 'removed'],
    ]);
    expect(after.at(-1)).toMatchObject({
      entry: null,
      runs: { attempts: 1, passed: 1, costUnknown: 1 },
    });
  });
});

describe('the CLIs on this machine (GET /api/config, POST /api/clis/refresh)', () => {
  /** An executable sh script at `path`. */
  function sh(path: string, body: string): string {
    writeFile(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  /** A Master whose claude-code and codex start the executables given, beside the fake agents. */
  const withBins = (claude: string, codex: string) =>
    harness({
      master: {
        adapters: [
          new ClaudeCodeAdapter(claude),
          new CodexAdapter(codex),
          new FakeAdapter(() => done()),
        ],
      },
    });

  const clis = async () => ((await call('GET', '/api/config')).json as ConfigView).clis;

  it('tells whether each CLI is there, where, which version, and checks again when asked', async () => {
    const bins = tmpDir('ares1-bins-');
    // Its version names a path under the home directory, which shows as ~.
    const claude = sh(join(bins, 'claude'), 'echo "2.1.0 (Claude Code) $HOME/.claude"');
    const codex = join(bins, 'codex');
    h = await withBins(claude, codex);
    await waitFor(() => !(h as Harness).master.cliChecks.checking, 'the first check');

    const unchecked = {
      bin: null,
      found: null,
      path: null,
      version: null,
      problem: null,
      checkedAt: null,
      checking: false,
    };
    expect(await clis()).toEqual([
      {
        cli: 'claude-code',
        readOnly: true,
        bin: claude,
        found: true,
        path: redactForGitHub(claude),
        version: '2.1.0 (Claude Code) ~/.claude',
        problem: null,
        checkedAt: expect.any(String),
        checking: false,
      },
      {
        cli: 'codex',
        readOnly: true,
        bin: codex,
        found: false,
        path: null,
        version: null,
        problem: 'not_found',
        checkedAt: expect.any(String),
        checking: false,
      },
      // The fake adapter starts no executable: nothing to check.
      { cli: 'fake', readOnly: true, ...unchecked },
    ] satisfies CliInfo[]);

    // Installed since, and the other one broken: a refresh answers once it has looked again.
    sh(codex, 'echo codex-cli 0.172.0');
    sh(claude, 'exit 1');
    const refreshed = await call('POST', '/api/clis/refresh');
    expect(refreshed.status).toBe(200);
    expect(refreshed.json).toEqual(await clis());
    expect(refreshed.json).toMatchObject([
      { cli: 'claude-code', found: true, version: null, problem: 'version_failed' },
      { cli: 'codex', found: true, version: 'codex-cli 0.172.0', problem: null },
      { cli: 'fake', found: null },
    ]);
  });

  it('lists every built-in CLI, Gemini CLI and OpenCode included, with its executable from bins', async () => {
    const bins = tmpDir('ares1-bins-');
    const gemini = sh(join(bins, 'gemini'), 'echo 0.46.0');
    const opencode = sh(join(bins, 'opencode'), 'echo opencode v2.1.2');
    h = await harness({
      master: {
        adapters: [
          // The others are not there, so that nothing on this machine is run.
          ...builtinAdapters({
            'claude-code': join(bins, 'claude'),
            'cursor-agent': join(bins, 'cursor-agent'),
            codex: join(bins, 'codex'),
            gemini,
            opencode,
          }),
          new FakeAdapter(() => done()),
        ],
      },
    });
    await waitFor(() => !(h as Harness).master.cliChecks.checking, 'the first check');
    const list = await clis();
    expect(list.map((c) => c.cli)).toEqual([
      'claude-code',
      'cursor-agent',
      'codex',
      'gemini',
      'opencode',
      'fake',
    ]);
    expect(list.find((c) => c.cli === 'opencode')).toEqual({
      cli: 'opencode',
      // The permissions its adapter gives OpenCode keep a read-only run read-only.
      readOnly: true,
      bin: opencode,
      found: true,
      path: redactForGitHub(opencode),
      version: 'opencode v2.1.2',
      problem: null,
      checkedAt: expect.any(String),
      checking: false,
    } satisfies CliInfo);
    expect(list.find((c) => c.cli === 'gemini')).toEqual({
      cli: 'gemini',
      // Gemini CLI enforces no read-only run of its own.
      readOnly: false,
      bin: gemini,
      found: true,
      path: redactForGitHub(gemini),
      version: '0.46.0',
      problem: null,
      checkedAt: expect.any(String),
      checking: false,
    } satisfies CliInfo);
    expect(list.find((c) => c.cli === 'codex')).toMatchObject({
      found: false,
      problem: 'not_found',
    });
  });

  it('opens without waiting for the check, which closing stops', async () => {
    const bins = tmpDir('ares1-bins-');
    const claude = sh(join(bins, 'claude'), 'exec sleep 30');
    h = await withBins(claude, sh(join(bins, 'codex'), 'echo codex-cli 0.172.0'));
    // Opened while --version still runs (it would take 10 seconds to be given up).
    expect((await clis())[0]).toMatchObject({ cli: 'claude-code', found: null, checking: true });
    const started = Date.now();
    await h.close();
    h = undefined;
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('refuses a refresh from another site, or from elsewhere without a login', async () => {
    h = await withBins(join(tmpDir('ares1-bins-'), 'claude'), join(tmpDir('ares1-bins-'), 'codex'));
    const refresh = (headers: Record<string, string>, from = '127.0.0.1') =>
      (h as Harness).master.app.request(
        '/api/clis/refresh',
        { method: 'POST', headers },
        { incoming: { socket: { remoteAddress: from } } },
      );
    expect((await refresh({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await refresh({}, '203.0.113.5')).status).toBe(401);
    expect((await refresh({})).status).toBe(200);
  });
});

describe('trying a repo’s commands', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** GET the repo's trial until it is over. */
  async function trialOver(repo = 'demo', timeoutMs = 10_000): Promise<RepoTrial> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await call('GET', `/api/repos/${repo}/trial`);
      if (res.status === 200 && res.json.status !== 'running') return res.json as RepoTrial;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for the trial of ${repo} to end`);
  }

  /** The entries of the Master's worktrees/ named like a trial's. */
  const trialDirs = () =>
    readdirSync((h as Harness).master.paths.worktreesDir).filter((name) =>
      name.startsWith('trial-'),
    );

  /** The entries of the Master's tmp/ named like a trial's; none while there is no tmp/. */
  const trialTmpDirs = () => {
    const root = (h as Harness).master.paths.tmpDir;
    return existsSync(root) ? readdirSync(root).filter((name) => name.startsWith('trial-')) : [];
  };

  /** The temporary directory of the trial whose worktree is `dir`: named as it is, under tmp/. */
  const tmpOf = (dir: string) => join((h as Harness).master.paths.tmpDir, basename(dir));

  /** The worktrees git knows of in `repo`, the main one included. */
  const worktrees = (repo: string) =>
    git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '));

  /** A command that waits until `go` is written in `gate`. */
  const waitForGate = (gate: string) => `while [ ! -f ${gate}/go ]; do sleep 0.02; done`;

  it('runs the registered setup and verify commands on the target branch, then deletes its worktree', async () => {
    h = await harness({ setupCommands: ['true'], verifyCommands: ['true', 'test -f README.md'] });
    // The worktree has the target branch's commit, not the branch checked out.
    git(h.repoDir, 'checkout', '-q', '-b', 'other');
    git(h.repoDir, 'rm', '-q', 'README.md');
    git(h.repoDir, 'commit', '-q', '-m', 'no readme');
    const missing = await call('GET', '/api/repos/demo/trial');
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('仓库 demo 自 Master 启动以来还没有试运行过');

    const started = await call('POST', '/api/repos/demo/trial');
    expect(started.status).toBe(202);
    expect(started.json).toMatchObject({
      repoId: h.repo.id,
      status: 'running',
      branch: 'main',
      // No image registered: this machine's shell.
      image: null,
      setupCommands: ['true'],
      verifyCommands: ['true', 'test -f README.md'],
      endedAt: null,
    } satisfies Partial<RepoTrial>);

    const over = await trialOver();
    expect(over).toMatchObject({
      repoId: h.repo.id,
      status: 'passed',
      branch: 'main',
      sha: git(h.repoDir, 'rev-parse', 'main'),
      image: null,
      error: null,
      results: [
        { kind: 'setup', command: 'true', ok: true, exitCode: 0, missingProgram: null },
        { kind: 'verify', command: 'true', ok: true, exitCode: 0, missingProgram: null },
        { kind: 'verify', command: 'test -f README.md', ok: true, exitCode: 0 },
      ],
    });
    expect(over.endedAt).toBeTruthy();
    expect(over.log).toBe(join(h.master.paths.logsDir, 'trial-demo.log'));
    expect(readFileSync(over.log as string, 'utf8')).toContain('$ test -f README.md');
    // Nothing is left of it.
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    expect(git(h.repoDir, 'branch', '--format=%(refname:short)').split('\n')).toEqual([
      'main',
      'other',
    ]);
    expect(h.master.store.listRuns()).toEqual([]);
  });

  it('tries the commands of the request instead of the registered ones and saves nothing', async () => {
    h = await harness({ setupCommands: ['true'], verifyCommands: ['false'] });
    // A verify command of the request fails: those after it are not run.
    await call('POST', '/api/repos/demo/trial', {
      verifyCommands: ['true', 'echo 检查没过 && false', 'true'],
    });
    const failed = await trialOver();
    expect(failed).toMatchObject({
      status: 'failed',
      error: null,
      setupCommands: ['true'],
      verifyCommands: ['true', 'echo 检查没过 && false', 'true'],
    });
    expect(failed.results).toHaveLength(3);
    expect(failed.results[2]).toMatchObject({
      kind: 'verify',
      command: 'echo 检查没过 && false',
      ok: false,
      exitCode: 1,
      timedOut: false,
      missingProgram: null,
    });
    expect(failed.results[2]?.outputTail).toContain('检查没过');
    expect(trialDirs()).toEqual([]);
    // The registered commands stay as they were.
    expect(h.master.store.getRepo('demo')).toMatchObject({
      setupCommands: ['true'],
      verifyCommands: ['false'],
    });

    // A setup command fails: no verify command runs. The registered verify command is tried.
    await call('POST', '/api/repos/demo/trial', { setupCommands: ['true', 'exit 4'] });
    const setup = await trialOver();
    expect(setup).toMatchObject({ status: 'failed', verifyCommands: ['false'] });
    expect(setup.results.map((r) => [r.kind, r.command, r.ok, r.exitCode])).toEqual([
      ['setup', 'true', true, 0],
      ['setup', 'exit 4', false, 4],
    ]);

    // The registered ones fail.
    expect((await call('POST', '/api/repos/demo/trial')).status).toBe(202);
    const registered = await trialOver();
    expect(registered.results.map((r) => [r.kind, r.command, r.ok])).toEqual([
      ['setup', 'true', true],
      ['verify', 'false', false],
    ]);
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
  });

  it("masks the values of the repo's variables a failing command prints, set since too", async () => {
    h = await harness({ setupCommands: [], verifyCommands: [] });
    const secret = 'sk-trial-0a1b2c3d4e5f';
    expect((await call('PUT', '/api/repos/demo/env', { env: { TOKEN: secret } })).status).toBe(200);
    const print = 'echo "token=$TOKEN seen=plain-later-9z" && exit 1';
    await call('POST', '/api/repos/demo/trial', { verifyCommands: [print] });
    const failed = await trialOver();
    expect(failed).toMatchObject({
      status: 'failed',
      error: null,
      results: [{ kind: 'verify', command: print, ok: false, exitCode: 1 }],
    });
    expect(failed.results[0]?.outputTail).toBe('token=*** seen=plain-later-9z\n');
    const log = readFileSync(failed.log as string, 'utf8');
    expect(log).toContain('token=*** seen=plain-later-9z\n');
    expect(log).not.toContain(secret);

    // A value set after the trial ran is masked in what GET answers as well.
    const later = { env: { TOKEN: null, LATER: 'plain-later-9z' } };
    expect((await call('PUT', '/api/repos/demo/env', later)).status).toBe(200);
    const got = await call('GET', '/api/repos/demo/trial');
    expect((got.json as RepoTrial).results[0]?.outputTail).toBe('token=*** seen=***\n');
    expect(got.text).not.toContain(secret);
  });

  it("takes the variables and secret files the dashboard's forms send, and the trial uses them", async () => {
    h = await harness({ setupCommands: [], verifyCommands: [] });
    const secret = 'sk-form-9c8b7a6d5e4f';
    // A variable filled in on the form's blank row, and a secret file added.
    const filled = envSetRow(envFormInit([]), 0, { name: 'API_KEY', value: secret });
    expect(envRowProblems(filled).size).toBe(0);
    const saved = await call('PUT', '/api/repos/demo/env', { env: envRequest(filled) });
    expect(saved.status).toBe(200);
    const file = { path: '.env', content: `DB_PASSWORD=${secret}-db\n` };
    expect(secretFileFormProblems(file, (saved.json as RepoView).files)).toEqual([]);
    const withFile = await call('PUT', '/api/repos/demo/files', {
      files: secretFileRequest(file),
    });
    expect(withFile.status).toBe(200);

    // Reloaded, the repo shows the name, set, and the path; never the value or the content.
    const reloaded = await call('GET', '/api/repos');
    const view = (reloaded.json as RepoView[])[0] as RepoView;
    expect(view.env).toEqual([{ name: 'API_KEY', set: true }]);
    expect(view.files).toEqual([{ path: '.env' }]);
    expect(reloaded.text).not.toContain(secret);

    // The form opened again and saved unchanged keeps the value.
    const again = envFormInit(view.env);
    expect(again.rows).toEqual([{ id: 0, name: 'API_KEY', value: '', saved: true }]);
    expect(envFormChanged(again)).toBe(false);
    expect((await call('PUT', '/api/repos/demo/env', { env: envRequest(again) })).status).toBe(200);
    expect(readRepoEnv(h.master.paths, h.repo.id)).toEqual({ API_KEY: secret });

    // The trial after it gets both.
    const check = 'test "$API_KEY" = "sk-form-9c8b7a6d5e4f" && grep -q DB_PASSWORD= .env';
    await call('POST', '/api/repos/demo/trial', { verifyCommands: [check] });
    const over = await trialOver();
    expect(over).toMatchObject({ status: 'passed', error: null });
    expect(over.results.map((r) => [r.command, r.ok])).toEqual([[check, true]]);

    // A reserved name or a path into .git is pointed out on its row and not sent.
    const reserved = envSetRow(envAddRow(again), 1, { name: 'GH_TOKEN', value: 'x' });
    expect(envRowProblems(reserved).get(1)).toContain('GH_TOKEN');
    expect(secretFileFormProblems({ path: '.git/config', content: 'x' }, view.files)[0]).toContain(
      '.git',
    );
  });

  it("writes the repo's secret files into the trial's worktree, masked in what it keeps", async () => {
    const out = tmpDir('ares1-trial-files-');
    h = await harness({
      setupCommands: ['grep -q TOKEN= .env', `ls -l .env > ${out}/mode`],
      verifyCommands: [
        'grep TOKEN= .env',
        'test -f config/local.json',
        'grep -q "^# test" README.md',
      ],
    });
    const secret = 'sk-file-7e6d5c4b3a21';
    saveRepoFiles(h.master.paths, h.repo.id, {
      '.env': `# local settings\nTOKEN=${secret}\nMODE=dev\n`,
      'config/local.json': '{"key": "json-secret-0f9e8d"}\n',
      // Committed on the target branch since it was registered: left as the repo has it.
      'README.md': 'not the readme\n',
    });
    expect((await call('POST', '/api/repos/demo/trial')).status).toBe(202);
    const over = await trialOver();
    expect(over).toMatchObject({ status: 'passed', error: null });
    expect(over.results.map((r) => [r.kind, r.command, r.ok])).toEqual([
      ['setup', 'grep -q TOKEN= .env', true],
      ['setup', `ls -l .env > ${out}/mode`, true],
      ['verify', 'grep TOKEN= .env', true],
      ['verify', 'test -f config/local.json', true],
      ['verify', 'grep -q "^# test" README.md', true],
    ]);
    // Only the owner may read it.
    expect(readFileSync(join(out, 'mode'), 'utf8')).toMatch(/^-rw-------/);
    // What the commands printed of it is masked, in the results and in the log.
    expect(over.results[2]?.outputTail).toBe('TOKEN=***\n');
    const log = readFileSync(over.log as string, 'utf8');
    expect(log).toContain('TOKEN=***\n');
    expect(log).not.toContain(secret);
    // The file not written is named in the log, without its content.
    expect(log).toContain('没有把 README.md 写进工作目录');
    expect(log).not.toContain('not the readme');
    expect(log).not.toContain('json-secret-0f9e8d');
    expect(readFileSync(join(h.repoDir, 'README.md'), 'utf8')).toBe('# test\n');
    expect(trialDirs()).toEqual([]);
  });

  it('runs nothing when a program is missing, and passes with no commands at all', async () => {
    h = await harness({ setupCommands: [], verifyCommands: [] });
    await call('POST', '/api/repos/demo/trial', {
      setupCommands: ['true'],
      verifyCommands: ['true', 'ares1-no-such-program --check', 'false'],
    });
    const missing = await trialOver();
    expect(missing).toMatchObject({ status: 'failed', error: null, log: null });
    expect(missing.results).toEqual([
      {
        kind: 'verify',
        command: 'ares1-no-such-program --check',
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        outputTail: '',
        missingProgram: 'ares1-no-such-program',
      },
    ]);
    // A setup command is found first.
    await call('POST', '/api/repos/demo/trial', {
      setupCommands: ['/nonexistent/ares1-tool install'],
    });
    expect((await trialOver()).results).toMatchObject([
      {
        kind: 'setup',
        command: '/nonexistent/ares1-tool install',
        ok: false,
        durationMs: 0,
        missingProgram: '/nonexistent/ares1-tool',
      },
    ]);

    // No command to run: it passes.
    expect((await call('POST', '/api/repos/demo/trial')).status).toBe(202);
    expect(await trialOver()).toMatchObject({
      status: 'passed',
      setupCommands: [],
      verifyCommands: [],
      results: [],
      error: null,
    });
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
  });

  it('answers 409 while the repo is trying, while another repo tries at once', async () => {
    h = await harness({ verifyCommands: [] });
    const gate = tmpDir('ares1-gate-');
    const started = await call('POST', '/api/repos/demo/trial', {
      verifyCommands: [waitForGate(gate)],
    });
    expect(started.status).toBe(202);
    // The worktree is under worktrees/, named after the repo.
    await waitFor(() => trialDirs().length === 1, 'the trial worktree');
    expect(trialDirs()[0]).toMatch(new RegExp(`^trial-${h.repo.id}-[0-9a-f]+$`));
    expect(worktrees(h.repoDir)).toHaveLength(2);

    const again = await call('POST', '/api/repos/demo/trial');
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('仓库 demo 正在试运行，等这次跑完再试');
    expect((await call('GET', '/api/repos/demo/trial')).json.status).toBe('running');

    const other = initRepo();
    expect(
      (await call('POST', '/api/repos', { name: 'other', path: other, verifyCommands: ['true'] }))
        .status,
    ).toBe(201);
    expect((await call('POST', '/api/repos/other/trial')).status).toBe(202);
    expect((await trialOver('other')).status).toBe('passed');

    writeFile(join(gate, 'go'), '');
    expect((await trialOver()).status).toBe('passed');
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    // Over: it can be tried again.
    expect((await call('POST', '/api/repos/demo/trial')).status).toBe(202);
    await trialOver();
  });

  it('kills the commands and deletes the worktree when the Master stops', async () => {
    h = await harness({ verifyCommands: [] });
    const gate = tmpDir('ares1-gate-');
    await call('POST', '/api/repos/demo/trial', { verifyCommands: ['true', waitForGate(gate)] });
    await waitFor(() => trialDirs().length === 1, 'the trial worktree');
    await waitFor(
      () => h?.master.trials.get(h.repo.id)?.results.length === 1,
      'the first command to pass',
    );
    await h.close();
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    const over = h.master.trials.get(h.repo.id);
    expect(over).toMatchObject({ status: 'failed', error: 'Master 停止了，试运行没有跑完' });
    expect(over?.results.map((r) => [r.command, r.ok])).toEqual([
      ['true', true],
      [waitForGate(gate), false],
    ]);
    expect(() => h?.master.trials.start(h.repo)).toThrow('Master 正在停止，不能试运行');
  });

  it('runs the commands without GitHub or GitLab credentials', async () => {
    vi.stubEnv('GH_TOKEN', 'gho_master');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    vi.stubEnv('GITLAB_TOKEN', 'glpat-master');
    vi.stubEnv('GLAB_TOKEN', 'glpat-glab');
    const out = tmpDir('ares1-env-');
    h = await harness({ setupCommands: [`env > ${out}/setup.env`], verifyCommands: [] });
    await call('POST', '/api/repos/demo/trial', { verifyCommands: [`env > ${out}/verify.env`] });
    expect((await trialOver()).status).toBe('passed');
    for (const file of ['setup.env', 'verify.env']) {
      const env = readEnvFile(join(out, file));
      expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_CONFIG_DIR).toBe(h.master.paths.agentGhConfigDir);
      expect(env.GITLAB_TOKEN).toBe(AGENT_GITLAB_TOKEN);
      expect(env.GLAB_TOKEN).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    }
    // The Master keeps its own.
    expect(process.env.GH_TOKEN).toBe('gho_master');
  });

  it('gives the commands and the service a temporary directory of their own under tmp/, deleted with the worktree', async () => {
    const out = tmpDir('ares1-trial-tmp-');
    const server = [
      "require('http').createServer((req, res) => res.end('ok'))",
      ".listen(Number(process.env.PORT), '127.0.0.1');",
    ].join(' ');
    h = await harness({
      setupCommands: [
        `echo "$TMPDIR" > ${out}/setup.tmp`,
        `pwd > ${out}/setup.pwd`,
        'echo left > "$TMPDIR/left.txt"',
      ],
      verifyCommands: [],
    });
    const { paths } = h.master;
    await call('POST', '/api/repos/demo/trial', {
      // What the setup commands left there is there for the verify commands.
      verifyCommands: [`echo "$TMPDIR" > ${out}/verify.tmp`, 'test -f "$TMPDIR/left.txt"'],
      serve: {
        command: `echo "$TMPDIR" > ${out}/serve.tmp; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(server)}`,
      },
    });
    const over = await trialOver();
    expect(over).toMatchObject({ status: 'passed', error: null, serviceResult: { ok: true } });
    // Under the home's tmp/, named as the trial's worktree is: not in it.
    const tmp = readFileSync(join(out, 'setup.tmp'), 'utf8').trim();
    expect(dirname(tmp)).toBe(paths.tmpDir);
    expect(basename(tmp)).toMatch(new RegExp(`^trial-${h.repo.id}-[0-9a-f]+$`));
    expect(basename(readFileSync(join(out, 'setup.pwd'), 'utf8').trim())).toBe(basename(tmp));
    // The same for every command and the service.
    expect(readFileSync(join(out, 'verify.tmp'), 'utf8').trim()).toBe(tmp);
    expect(readFileSync(join(out, 'serve.tmp'), 'utf8').trim()).toBe(tmp);
    // Deleted with the worktree as the trial ended, whatever the commands left there.
    expect(existsSync(tmp)).toBe(false);
    expect(trialTmpDirs()).toEqual([]);
    expect(trialDirs()).toEqual([]);
  });

  it('makes no temporary directory when there is nothing to run, or a program is missing', async () => {
    h = await harness({ verifyCommands: [] });
    const root = h.master.paths.tmpDir;
    expect(existsSync(root)).toBe(false);
    await call('POST', '/api/repos/demo/trial', {
      setupCommands: [],
      verifyCommands: [],
      serve: null,
    });
    expect((await trialOver()).status).toBe('passed');
    await call('POST', '/api/repos/demo/trial', {
      verifyCommands: ['ares1-no-such-program --check'],
    });
    expect((await trialOver()).results).toMatchObject([
      { missingProgram: 'ares1-no-such-program' },
    ]);
    // Not even tmp/ itself, which making one would have made.
    expect(existsSync(root)).toBe(false);
  });

  it('tells the dashboard over SSE as it goes, recording no event', async () => {
    h = await harness({ setupCommands: ['true'], verifyCommands: ['true'] });
    const res = await h.master.app.request('/api/stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    expect((await call('POST', '/api/repos/demo/trial')).status).toBe(202);
    let text = '';
    const decoder = new TextDecoder();
    while (!text.includes('"status":"passed"')) {
      const { value } = await reader.read();
      text += decoder.decode(value);
    }
    await reader.cancel();
    const notices = text
      .split('\n\n')
      .filter((msg) => msg.includes('event: notice'))
      .map((msg) => {
        const data = msg.split('\n').find((l) => l.startsWith('data: ')) ?? '';
        return JSON.parse(data.slice('data: '.length)) as LiveNotice;
      });
    const notice = (status: RepoTrial['status']): LiveNotice => ({
      type: 'repo.trial',
      repoId: (h as Harness).repo.id,
      status,
    });
    // Started, each command, over.
    expect(notices).toEqual([
      notice('running'),
      notice('running'),
      notice('running'),
      notice('passed'),
    ]);
    const events = h.master.store.listGlobalEvents({ limit: 500 });
    expect(events.filter((e) => e.type.includes('trial'))).toEqual([]);
  });

  it('fails when the target branch cannot be read, saying so in English', async () => {
    h = await harness({ verifyCommands: ['true'] });
    git(h.repoDir, 'checkout', '-q', '-b', 'gone');
    expect((await call('PATCH', '/api/repos/demo', { targetBranch: 'gone' })).status).toBe(200);
    git(h.repoDir, 'checkout', '-q', 'main');
    git(h.repoDir, 'branch', '-q', '-D', 'gone');
    setLang('en');
    await call('POST', '/api/repos/demo/trial');
    const over = await trialOver();
    expect(over).toMatchObject({ status: 'failed', branch: 'gone', sha: null, results: [] });
    // git's own output follows the colon, in whatever language git speaks here.
    expect(over.error).toMatch(/^Could not read the commit the target branch gone is at: git /);
    expect(trialDirs()).toEqual([]);

    const unknown = await call('GET', '/api/repos/demo2/trial');
    expect(unknown.status).toBe(404);
    expect(unknown.json.error).not.toMatch(/[一-鿿]/);
    // Its latest trial is there.
    const latest = await call('GET', '/api/repos/demo/trial');
    expect(latest.json.error).toBe(over.error);
  });

  it('answers 404 for an unknown repo and 400 for a body it cannot take', async () => {
    h = await harness();
    expect((await call('GET', '/api/repos/nope/trial')).status).toBe(404);
    expect((await call('POST', '/api/repos/nope/trial')).status).toBe(404);
    expect((await call('POST', '/api/repos/demo/trial', { verifyCommands: 'true' })).status).toBe(
      400,
    );
    expect((await call('POST', '/api/repos/demo/trial', { commands: ['true'] })).status).toBe(400);
    // A service is checked as PATCH checks it.
    const badServe = async (serve: unknown) => {
      const res = await call('POST', '/api/repos/demo/trial', { serve });
      expect(res.status, JSON.stringify(serve)).toBe(400);
      return res.json.error as string;
    };
    expect(await badServe({ command: 'x', readyPath: 'health' })).toContain(
      '就绪路径必须以 / 开头',
    );
    await badServe({ command: 'x', port: 3000 });
    expect(await badServe({ command: ' ' })).toContain('启动命令不能为空');
    expect(await badServe({ command: 'x', readyTimeoutSeconds: 0 })).toContain(
      '就绪超时必须是 1 到 3600 之间的整数（秒）',
    );
    await badServe('npm start');
    expect((await call('GET', '/api/repos/demo/trial')).status).toBe(404);
    expect(trialDirs()).toEqual([]);
  });

  describe('with a service', () => {
    const NODE = JSON.stringify(process.execPath);

    /**
     * A start command: an HTTP server on 127.0.0.1:$PORT answering every path, which writes its
     * pid to `pidFile` and says on which port it listens.
     */
    const server = (pidFile: string) => {
      const script = [
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "require('http').createServer((req, res) => res.end('ok'))",
        ".listen(Number(process.env.PORT), '127.0.0.1',",
        "() => console.log('listening on ' + process.env.PORT));",
      ].join(' ');
      return `exec ${NODE} -e ${JSON.stringify(script)}`;
    };

    /** A start command that writes its pid to `pidFile` and then never answers. */
    const silent = (pidFile: string) => `echo $$ > ${pidFile}; exec sleep 30`;

    /** The pid a start command wrote to `file`. */
    const pidIn = (file: string) => Number(readFileSync(file, 'utf8').trim());

    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    /** Whether a connection to 127.0.0.1:`port` is refused: nothing listens there. */
    const refused = (port: number) =>
      new Promise<boolean>((resolve) => {
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => resolve(true));
      });

    it('starts it after the setup commands, stops it once it answers, then runs the verify commands', async () => {
      h = await harness({ setupCommands: ['true'], verifyCommands: [] });
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      const serve = { command: server(pidFile), readyPath: '/health' };
      // The service is gone by the time the verify commands run.
      const gone = `! kill -0 "$(cat ${pidFile})" 2>/dev/null`;
      const started = await call('POST', '/api/repos/demo/trial', {
        verifyCommands: [gone],
        serve,
      });
      expect(started.status).toBe(202);
      expect(started.json).toMatchObject({
        serve: { ...serve, readyTimeoutSeconds: 120 },
        serviceResult: null,
      });

      const over = await trialOver();
      expect(over).toMatchObject({
        status: 'passed',
        error: null,
        serve: { ...serve, readyTimeoutSeconds: 120 },
        results: [
          { kind: 'setup', command: 'true', ok: true },
          { kind: 'verify', command: gone, ok: true },
        ],
      });
      const service = over.serviceResult as RepoTrialService;
      expect(service).toMatchObject({
        ok: true,
        reason: null,
        exitCode: null,
        url: `http://127.0.0.1:${service.port}`,
      });
      expect(service.port).toBeGreaterThan(0);
      expect(service.durationMs).toBeGreaterThanOrEqual(0);
      expect(service.outputTail).toContain(`listening on ${service.port}`);
      // Nothing is left of it.
      expect(await refused(service.port as number)).toBe(true);
      expect(alive(pidIn(pidFile))).toBe(false);
      expect(trialDirs()).toEqual([]);
      expect(worktrees(h.repoDir)).toHaveLength(1);
      // Its output is in the trial's log, between the setup and the verify commands.
      const log = readFileSync(over.log as string, 'utf8');
      const at = (text: string) => log.indexOf(text);
      expect(at('$ true')).toBeGreaterThan(-1);
      expect(at(`$ ${serve.command}`)).toBeGreaterThan(at('$ true'));
      expect(at(`[ready after `)).toBeGreaterThan(at(`$ ${serve.command}`));
      expect(at(`$ ${gone}`)).toBeGreaterThan(at('[ready after '));
      // Nothing is saved.
      expect(h.master.store.getRepo('demo').serve).toBeNull();

      // A setup command fails: the service is not started.
      rmSync(pidFile);
      await call('POST', '/api/repos/demo/trial', { setupCommands: ['exit 2'], serve });
      expect(await trialOver()).toMatchObject({ status: 'failed', serviceResult: null });
      expect(existsSync(pidFile)).toBe(false);
    });

    it('tries it when there is no command to run', async () => {
      h = await harness({ setupCommands: [], verifyCommands: [] });
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      await call('POST', '/api/repos/demo/trial', { serve: { command: server(pidFile) } });
      const over = await trialOver();
      expect(over).toMatchObject({
        status: 'passed',
        error: null,
        results: [],
        serviceResult: { ok: true, reason: null },
      });
      expect(over.log).toBe(join(h.master.paths.logsDir, 'trial-demo.log'));
      expect(alive(pidIn(pidFile))).toBe(false);
      expect(trialDirs()).toEqual([]);
      expect(worktrees(h.repoDir)).toHaveLength(1);
    });

    it("runs the commands and the service with the repo's variables, their values masked", async () => {
      vi.stubEnv('GH_TOKEN', 'gho_master');
      h = await harness({ setupCommands: [], verifyCommands: [] });
      const secret = 'sk-trial-9f8e7d6c5b4a';
      const env = { env: { FOO: 'bar', TOKEN: secret } };
      expect((await call('PUT', '/api/repos/demo/env', env)).status).toBe(200);
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      const check = `sh -c 'test "$FOO" = bar'`;
      // The variables cannot undo the isolation: still no GitHub credentials of the Master.
      const isolated = `test "$GH_TOKEN" = ${AGENT_GH_TOKEN}`;
      // Exits at once without FOO: it could not answer.
      const serve = {
        command: `echo "service token=$TOKEN"; test "$FOO" = bar || exit 3; ${server(pidFile)}`,
      };
      await call('POST', '/api/repos/demo/trial', {
        setupCommands: [check],
        verifyCommands: [check, isolated],
        serve,
      });
      const over = await trialOver();
      expect(over).toMatchObject({
        status: 'passed',
        error: null,
        results: [
          { kind: 'setup', command: check, ok: true },
          { kind: 'verify', command: check, ok: true },
          { kind: 'verify', command: isolated, ok: true },
        ],
        serviceResult: { ok: true, reason: null },
      });
      expect(over.serviceResult?.outputTail).toContain('service token=***\n');
      const log = readFileSync(over.log as string, 'utf8');
      expect(log).toContain('service token=***\n');
      expect(log).not.toContain(secret);
      const got = await call('GET', '/api/repos/demo/trial');
      expect(got.text).toContain('service token=***');
      expect(got.text).not.toContain(secret);
      expect(alive(pidIn(pidFile))).toBe(false);
      expect(trialDirs()).toEqual([]);
    });

    it('tells a service that timed out from one that exited, and still runs the verify commands', async () => {
      h = await harness({ setupCommands: [], verifyCommands: ['true'] });
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      await call('POST', '/api/repos/demo/trial', {
        serve: { command: silent(pidFile), readyTimeoutSeconds: 1 },
      });
      const timedOut = await trialOver();
      expect(timedOut).toMatchObject({
        status: 'failed',
        error: null,
        results: [{ kind: 'verify', command: 'true', ok: true }],
        serviceResult: { ok: false, reason: 'timeout', exitCode: null, url: null },
      });
      expect(timedOut.serviceResult?.durationMs).toBeGreaterThanOrEqual(1000);
      expect(alive(pidIn(pidFile))).toBe(false);

      await call('POST', '/api/repos/demo/trial', { serve: { command: 'echo boom; exit 3' } });
      const exited = await trialOver();
      expect(exited).toMatchObject({
        status: 'failed',
        error: null,
        results: [{ kind: 'verify', command: 'true', ok: true }],
        serviceResult: { ok: false, reason: 'exited', exitCode: 3, url: null },
      });
      expect(exited.serviceResult?.port).toBeGreaterThan(0);
      expect(exited.serviceResult?.outputTail).toContain('boom');
      expect(exited.serviceResult?.missingProgram).toBeNull();
      expect(readFileSync(exited.log as string, 'utf8')).toContain('boom');
      expect(trialDirs()).toEqual([]);
    });

    it("names the start command's missing program and runs nothing, as for a command", async () => {
      h = await harness({ setupCommands: ['true'], verifyCommands: ['true'] });
      const started = await call('POST', '/api/repos/demo/trial', {
        serve: { command: 'ares1-no-such-server --port "$PORT"' },
      });
      expect(started.status).toBe(202);
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', error: null, log: null, results: [] });
      expect(over.serviceResult).toEqual({
        ok: false,
        reason: 'exited',
        exitCode: null,
        url: null,
        port: null,
        durationMs: 0,
        outputTail: '',
        missingProgram: 'ares1-no-such-server',
      } satisfies RepoTrialService);
      expect(trialDirs()).toEqual([]);

      // A setup command's missing program comes first, as the trial would run it first.
      await call('POST', '/api/repos/demo/trial', {
        setupCommands: ['ares1-no-such-tool install'],
        serve: { command: 'ares1-no-such-server' },
      });
      expect(await trialOver()).toMatchObject({
        results: [{ kind: 'setup', missingProgram: 'ares1-no-such-tool' }],
        serviceResult: null,
      });
    });

    it('ends the trial with an error, running no verify command, when the Master cannot start the service', async () => {
      h = await harness({ setupCommands: [], verifyCommands: ['true'] });
      const log = JSON.stringify(join(h.master.paths.logsDir, 'trial-demo.log'));
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      // Its first line in, the trial's log turns into a directory: its output cannot go there.
      await call('POST', '/api/repos/demo/trial', {
        serve: {
          command: `echo $$ > ${pidFile}; rm ${log} && mkdir ${log} && echo after; exec sleep 30`,
        },
      });
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', results: [], serviceResult: null });
      expect(over.error).toMatch(/^Master 没能启动服务：EISDIR/);
      expect(alive(pidIn(pidFile))).toBe(false);
      expect(trialDirs()).toEqual([]);
    });

    it('tries the registered service unless the request says null', async () => {
      h = await harness({ setupCommands: [], verifyCommands: ['true'] });
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      const serve = { command: server(pidFile), readyPath: '/', readyTimeoutSeconds: 30 };
      expect((await call('PATCH', '/api/repos/demo', { serve })).status).toBe(200);

      await call('POST', '/api/repos/demo/trial', { serve: null });
      expect(await trialOver()).toMatchObject({
        status: 'passed',
        serve: null,
        serviceResult: null,
        results: [{ kind: 'verify', command: 'true', ok: true }],
      });
      expect(existsSync(pidFile)).toBe(false);

      await call('POST', '/api/repos/demo/trial', {});
      const registered = await trialOver();
      expect(registered).toMatchObject({ status: 'passed', serve, serviceResult: { ok: true } });
      expect(alive(pidIn(pidFile))).toBe(false);
      expect(trialDirs()).toEqual([]);
    });

    it('stops a service still starting when the Master stops', async () => {
      h = await harness({ setupCommands: [], verifyCommands: ['true'] });
      const pidFile = join(tmpDir('ares1-trial-serve-'), 'pid');
      await call('POST', '/api/repos/demo/trial', { serve: { command: silent(pidFile) } });
      await waitFor(() => existsSync(pidFile) && pidIn(pidFile) > 0, 'the service to start');
      const pid = pidIn(pidFile);
      await h.close();
      expect(alive(pid)).toBe(false);
      expect(trialDirs()).toEqual([]);
      expect(worktrees(h.repoDir)).toHaveLength(1);
      expect(h.master.trials.get(h.repo.id)).toMatchObject({
        status: 'failed',
        error: 'Master 停止了，试运行没有跑完',
        results: [],
        serviceResult: { ok: false, reason: 'aborted' },
      });
    });
  });

  it('deletes the trial worktrees a Master left behind, at start and with the leftover workspaces', async () => {
    h = await harness({ verifyCommands: [] });
    const { worktreesDir } = h.master.paths;
    const repoId = h.repo.id;
    // One git knows of, a plain directory, one of a repo since removed, and one not a trial's.
    const known = join(worktreesDir, `trial-${repoId}-dead01`);
    git(h.repoDir, 'worktree', 'add', '--detach', '-q', known, 'main');
    writeFile(join(worktreesDir, 'trial-junk', 'file.txt'), 'x\n');
    writeFile(join(worktreesDir, 'trial-repo-0000000000-beef', 'file.txt'), 'x\n');
    writeFile(join(worktreesDir, 'run-keep', 'file.txt'), 'x\n');
    expect(worktrees(h.repoDir)).toHaveLength(2);

    // While the repo tries, the worktrees named after it stay: one of them is in use.
    const gate = tmpDir('ares1-gate-');
    await call('POST', '/api/repos/demo/trial', { verifyCommands: [waitForGate(gate)] });
    await waitFor(() => trialDirs().length === 4, 'the trial worktree');
    await h.master.trials.sweepLeftovers();
    expect(trialDirs()).toHaveLength(2);
    expect(trialDirs()).toContain(`trial-${repoId}-dead01`);
    expect(existsSync(join(worktreesDir, 'run-keep'))).toBe(true);
    writeFile(join(gate, 'go'), '');
    expect((await trialOver()).status).toBe('passed');

    await h.master.trials.sweepLeftovers();
    expect(trialDirs()).toEqual([]);
    expect(worktrees(h.repoDir)).toHaveLength(1);
    expect(existsSync(join(worktreesDir, 'run-keep'))).toBe(true);

    // A Master that stopped in a trial: the next one deletes its worktree when it starts.
    const left = join(worktreesDir, `trial-${repoId}-dead02`);
    git(h.repoDir, 'worktree', 'add', '--detach', '-q', left, 'main');
    const { home, repoDir } = h;
    await h.close();
    h = await harness({ home, repoDir });
    await waitFor(() => !existsSync(left), 'the leftover trial worktree to go');
    await waitFor(() => worktrees(repoDir).length === 1, 'git to forget it');
  });

  it('deletes the temporary directories of trials a Master left behind under tmp/, at start and with the leftover workspaces', async () => {
    h = await harness({ verifyCommands: [] });
    const root = h.master.paths.tmpDir;
    const repoId = h.repo.id;
    const own = `trial-${repoId}-dead01`;
    // One of the repo, one not told by its name, one of a repo since removed, and a Run's.
    writeFile(join(root, own, 'file.txt'), 'x\n');
    writeFile(join(root, 'trial-junk', 'file.txt'), 'x\n');
    writeFile(join(root, 'trial-repo-0000000000-beef', 'deep', 'file.txt'), 'x\n');
    const runDir = join(root, 'run-0123456789');
    writeFile(join(runDir, 'file.txt'), 'x\n');

    // While the repo tries, those named after it stay: one of them is in use.
    const gate = tmpDir('ares1-gate-');
    await call('POST', '/api/repos/demo/trial', { verifyCommands: [waitForGate(gate)] });
    await waitFor(
      () => trialTmpDirs().length === 4 && trialDirs().length === 1,
      "the trial's temporary directory and worktree",
    );
    const inUse = trialTmpDirs().find(
      (name) => name.startsWith(`trial-${repoId}-`) && name !== own,
    );
    // Named as its worktree is.
    expect(trialDirs()).toEqual([inUse]);
    await h.master.trials.sweepLeftovers();
    expect(trialTmpDirs().sort()).toEqual([inUse, own].sort());
    // A Run's is the engine's to remove.
    expect(existsSync(runDir)).toBe(true);
    writeFile(join(gate, 'go'), '');
    expect((await trialOver()).status).toBe('passed');
    // Its own went as it ended; the sweep takes the one left.
    expect(trialTmpDirs()).toEqual([own]);
    await h.master.trials.sweepLeftovers();
    expect(trialTmpDirs()).toEqual([]);
    expect(existsSync(runDir)).toBe(true);

    // A Master that stopped in a trial: the next one deletes its directory as it starts.
    const left = join(root, `trial-${repoId}-dead02`);
    writeFile(join(left, 'file.txt'), 'x\n');
    const { home, repoDir } = h;
    await h.close();
    h = await harness({ home, repoDir });
    await waitFor(() => !existsSync(left), 'the leftover temporary directory to go');
  });

  // Root removes it all the same.
  it.skipIf(process.getuid?.() === 0)(
    'goes on to the next leftover temporary directory when one cannot be removed, naming it',
    async () => {
      h = await harness({ verifyCommands: [] });
      const root = h.master.paths.tmpDir;
      const locked = join(root, 'trial-repo-locked-beef');
      writeFile(join(locked, 'sub', 'file.txt'), 'x\n');
      writeFile(join(root, 'trial-junk', 'file.txt'), 'x\n');
      chmodSync(join(locked, 'sub'), 0o500);
      try {
        await expect(h.master.trials.sweepLeftovers()).rejects.toThrow(
          `1 个目录没删掉，下次再试：\n${locked}: `,
        );
        expect(trialTmpDirs()).toEqual(['trial-repo-locked-beef']);
      } finally {
        chmodSync(join(locked, 'sub'), 0o700);
      }
      // The next sweep removes it.
      await h.master.trials.sweepLeftovers();
      expect(trialTmpDirs()).toEqual([]);
    },
  );

  it('goes on to the next leftover worktree when one cannot be removed, naming it', async () => {
    h = await harness({ verifyCommands: [] });
    const { worktreesDir } = h.master.paths;
    const known = join(worktreesDir, `trial-${h.repo.id}-dead01`);
    git(h.repoDir, 'worktree', 'add', '--detach', '-q', known, 'main');
    const broken = join(worktreesDir, 'trial-repo-broken-beef');
    writeFile(join(broken, 'file.txt'), 'x\n');
    writeFile(join(worktreesDir, 'trial-junk', 'file.txt'), 'x\n');
    const store = h.master.store;
    const findRepo = store.findRepo.bind(store);
    const spy = vi.spyOn(store, 'findRepo').mockImplementation((id) => {
      if (id === 'repo-broken') throw new Error('database is locked');
      return findRepo(id);
    });
    try {
      // Whatever order the directories come in, the others go.
      await expect(h.master.trials.sweepLeftovers()).rejects.toThrow(
        `1 个目录没删掉，下次再试：\n${broken}: database is locked`,
      );
      expect(trialDirs()).toEqual(['trial-repo-broken-beef']);
      expect(worktrees(h.repoDir)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    // The next sweep removes it.
    await h.master.trials.sweepLeftovers();
    expect(trialDirs()).toEqual([]);
  });

  it('stops the Master all the same when the sweep under way leaves a directory behind', async () => {
    h = await harness({ verifyCommands: [] });
    const broken = join(h.master.paths.worktreesDir, 'trial-repo-broken-beef');
    writeFile(join(broken, 'file.txt'), 'x\n');
    const store = h.master.store;
    const findRepo = store.findRepo.bind(store);
    vi.spyOn(store, 'findRepo').mockImplementation((id) => {
      if (id === 'repo-broken') throw new Error('database is locked');
      return findRepo(id);
    });
    const sweep = h.master.trials.sweepLeftovers();
    // Stopping waits for the sweep, which rejects: the Master stops anyway, to the database.
    const closing = h.master.close();
    await expect(sweep).rejects.toThrow('1 个目录没删掉');
    await expect(closing).resolves.toBeUndefined();
    expect(() => store.listRepos()).toThrow();
    vi.restoreAllMocks();
  });

  it('forgets the latest trial of a repo when the repo is removed', async () => {
    h = await harness({ verifyCommands: ['true'] });
    const other = initRepo();
    const created = await call('POST', '/api/repos', {
      name: 'other',
      path: other,
      verifyCommands: ['true'],
    });
    expect(created.status).toBe(201);
    const otherId = (created.json as { id: string }).id;
    for (const repo of ['demo', 'other']) {
      expect((await call('POST', `/api/repos/${repo}/trial`)).status).toBe(202);
      expect((await trialOver(repo)).status).toBe('passed');
    }
    expect((await call('DELETE', '/api/repos/other')).status).toBe(204);
    expect(h.master.trials.get(otherId)).toBeUndefined();
    // The other repos' stay.
    expect(h.master.trials.get(h.repo.id)).toMatchObject({ status: 'passed' });

    // Removed while it runs: it still runs to its end and deletes its worktree, and is not kept.
    const third = initRepo();
    const res = await call('POST', '/api/repos', { name: 'third', path: third });
    const thirdId = (res.json as { id: string }).id;
    const gate = tmpDir('ares1-gate-');
    await call('POST', '/api/repos/third/trial', { verifyCommands: [waitForGate(gate)] });
    await waitFor(() => trialDirs().length === 1, 'the trial worktree');
    expect((await call('DELETE', '/api/repos/third')).status).toBe(204);
    expect(h.master.trials.get(thirdId)).toBeUndefined();
    writeFile(join(gate, 'go'), '');
    await waitFor(() => !h?.master.trials.trying().has(thirdId), 'the trial to end');
    expect(trialDirs()).toEqual([]);
    expect(h.master.trials.get(thirdId)).toBeUndefined();
    expect(worktrees(third)).toHaveLength(1);
  });

  describe('in a container of the registered image', () => {
    const IMAGE = 'ares1-test/tools:1';
    const SECRET = 'ares1-trial-container-secret-5f4e3d';
    const MISSING = 'ares1-no-such-program';

    /**
     * A harness whose repo registered `image` (IMAGE by default) through PATCH and the variable
     * TOKEN, config.yaml's bins.docker `docker` (the fake's by default, whose image has PATH
     * `path`). Returns the fake docker.
     */
    const inContainer = async (opts: {
      image?: string;
      docker?: string;
      path?: string;
      setupCommands?: string[];
      verifyCommands?: string[];
    }) => {
      const fake = fakeDocker(opts.path === undefined ? {} : { path: opts.path });
      h = await harness({
        setupCommands: opts.setupCommands ?? [],
        verifyCommands: opts.verifyCommands ?? [],
        config: `bins:\n  docker: ${JSON.stringify(opts.docker ?? fake.bin)}\n`,
      });
      const image = opts.image ?? IMAGE;
      const res = await call('PATCH', '/api/repos/demo', { container: { image } });
      expect(res.status).toBe(200);
      writeRepoEnv(h.master.paths, h.repo.id, { TOKEN: SECRET });
      return fake;
    };

    /**
     * The Repos page's texts about a trial: each command row's note, and the note under a command
     * that could not run for the environment.
     */
    const dashboardTexts = (trial: RepoTrial) => [
      ...trialRows(trial).map(trialRowNote),
      ...trial.results.flatMap((r) =>
        r.missingProgram ? [missingProgramNote(r.missingProgram, r.container)] : [],
      ),
    ];

    /**
     * The Repos page's texts about a trial's service: its row's note, and the one under it when it
     * could not run for the environment.
     */
    const serviceTexts = (trial: RepoTrial) => {
      const view = trialServiceView(trial);
      return [
        view.note,
        ...(view.missingProgram ? [missingProgramNote(view.missingProgram, view.container)] : []),
      ];
    };

    /** The fake docker's calls, `run` ones as `run <script>`, the others as their arguments. */
    const callsOf = (docker: FakeDocker) =>
      docker.calls().map((c) => (c.args[0] === 'run' ? `run ${c.args.at(-1)}` : c.args.join(' ')));

    /** The name of the container of the service of the trial that ran in the worktree `dir`. */
    const containerOf = (dir: string) => {
      const prefix = `trial-${(h as Harness).repo.id}-`;
      const base = dir.slice(dir.lastIndexOf('/') + 1);
      expect(base.startsWith(prefix)).toBe(true);
      return trialServiceContainerName((h as Harness).repo.id, base.slice(prefix.length));
    };

    it('runs the setup and verify commands through docker run, the variables only in an env-file', async () => {
      const docker = await inContainer({
        setupCommands: ['test -n "$TOKEN"'],
        verifyCommands: ['test "$HOME" = /tmp && test -f README.md', 'echo "token=$TOKEN"'],
      });
      const started = await call('POST', '/api/repos/demo/trial');
      expect(started.status).toBe(202);
      expect(started.json).toMatchObject({ status: 'running', image: IMAGE });
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'passed', error: null, image: IMAGE });
      expect(trialWhere(over)).toBe(`在镜像 ${IMAGE} 的容器里运行`);
      expect(trialEnvironmentProblem(over)).toBeNull();
      expect(over.results.map((r) => [r.kind, r.ok, r.missingProgram, r.container])).toEqual([
        ['setup', true, null, undefined],
        ['verify', true, null, undefined],
        ['verify', true, null, undefined],
      ]);
      const runs = docker.runs();
      expect(runs.map((r) => r.script)).toEqual([
        'test -n "$TOKEN"',
        'test "$HOME" = /tmp && test -f README.md',
        'echo "token=$TOKEN"',
      ]);
      const dirs = new Set<string>();
      for (const run of runs) {
        const { args } = run;
        expect(run.image).toBe(IMAGE);
        const dir = args[args.indexOf('-w') + 1] as string;
        dirs.add(dir);
        expect(dir).toMatch(new RegExp(`/trial-${(h as Harness).repo.id}-[0-9a-f]+$`));
        expect(args[args.indexOf('-v') + 1]).toBe(`${dir}:${dir}`);
        // The trial's temporary directory too, at its own path, and the commands' TMPDIR there.
        const tmp = tmpOf(dir);
        expect(args[args.indexOf('-v', args.indexOf('-v') + 1) + 1]).toBe(`${tmp}:${tmp}`);
        expect(run.envFile?.content).toContain(`TMPDIR=${tmp}\n`);
        expect(args[args.indexOf('--user') + 1]).toBe(
          `${process.getuid?.()}:${process.getgid?.()}`,
        );
        expect(args).toContain('--env-file');
        expect(JSON.stringify(args)).not.toContain(SECRET);
        expect(run.envFile?.content).toContain(`TOKEN=${SECRET}\n`);
        expect(run.envFile?.mode).toBe(0o600);
        expect(existsSync(run.envFile?.path as string)).toBe(false);
        // The docker CLI itself does not get the repo's variables.
        expect(run.byName).toEqual({});
      }
      // One worktree for all of them, deleted since with the temporary directory.
      expect(dirs.size).toBe(1);
      expect(trialDirs()).toEqual([]);
      expect(trialTmpDirs()).toEqual([]);
      expect(worktrees((h as Harness).repoDir)).toHaveLength(1);
      // What the container printed is masked; the log keeps the commands, not docker's arguments.
      expect(over.results[2]?.outputTail).toBe('token=***\n');
      const log = readFileSync(over.log as string, 'utf8');
      expect(log).toContain('$ test -n "$TOKEN"');
      expect(log).toContain('token=***');
      expect(log).not.toContain('--env-file');
      expect(log).not.toContain(SECRET);
      // Nothing is saved: the image stays as registered.
      expect((h as Harness).master.store.getRepo('demo').container).toEqual({ image: IMAGE });

      // The image cleared, the next trial runs in this machine's shell and says so.
      expect((await call('PATCH', '/api/repos/demo', { container: null })).status).toBe(200);
      await call('POST', '/api/repos/demo/trial', { setupCommands: [], verifyCommands: ['true'] });
      const here = await trialOver();
      expect(here).toMatchObject({ status: 'passed', image: null });
      expect(trialWhere(here)).toBe('在本机的 shell 里运行');
      expect(docker.runs()).toHaveLength(3);
    });

    it("looks for the commands' programs in the image, not in this machine's PATH", async () => {
      const docker = await inContainer({ verifyCommands: [`${MISSING} --check`] });
      await call('POST', '/api/repos/demo/trial');
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', error: null });
      // Not found before it ran: it ran in the container, exited 127, and the image lacks it.
      expect(over.results).toMatchObject([
        {
          kind: 'verify',
          command: `${MISSING} --check`,
          ok: false,
          exitCode: 127,
          missingProgram: MISSING,
          container: { kind: 'program', image: IMAGE },
        },
      ]);
      expect(docker.runs().map((r) => r.script)).toEqual([
        `${MISSING} --check`,
        expect.stringContaining(`command -v '${MISSING}'`),
      ]);
      const texts = dashboardTexts(over);
      expect(texts).toContain(`镜像里找不到 ${MISSING}`);
      expect(texts.join('\n')).toContain(`镜像 ${IMAGE} 里找不到`);
      expect(texts.join('\n')).not.toContain('PATH');
      // Docker and the image are fine: the row says what the image lacks, no note is set apart.
      expect(trialEnvironmentProblem(over)).toBeNull();
    });

    it('says the image is to blame when docker cannot run it (exit code 125)', async () => {
      const docker = await inContainer({
        image: FAKE_DOCKER_MISSING_IMAGE,
        setupCommands: ['true'],
        verifyCommands: ['true'],
      });
      await call('POST', '/api/repos/demo/trial');
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', error: null });
      expect(over.results).toMatchObject([
        {
          kind: 'setup',
          command: 'true',
          ok: false,
          exitCode: 125,
          missingProgram: FAKE_DOCKER_MISSING_IMAGE,
          container: { kind: 'image', image: FAKE_DOCKER_MISSING_IMAGE },
        },
      ]);
      expect(over.results[0]?.outputTail).toContain('pull access denied');
      // The verify commands did not run: the setup command and its probe did, `:` failing too.
      expect(over.results).toHaveLength(1);
      expect(docker.runs().map((r) => r.script)).toEqual(['true', ':']);
      expect(trialDirs()).toEqual([]);
      const texts = dashboardTexts(over).join('\n');
      expect(texts).toContain(`docker 运行不了镜像 ${FAKE_DOCKER_MISSING_IMAGE}`);
      expect(texts).toContain('退出码 125');
      expect(texts).not.toContain('PATH');
      // The dashboard says where it ran, and sets the image's problem apart from the commands.
      expect(over.image).toBe(FAKE_DOCKER_MISSING_IMAGE);
      expect(trialWhere(over)).toBe(`在镜像 ${FAKE_DOCKER_MISSING_IMAGE} 的容器里运行`);
      expect(trialEnvironmentProblem(over)).toContain(
        `运行环境的问题，不是命令写错了：docker 运行不了镜像 ${FAKE_DOCKER_MISSING_IMAGE}`,
      );
    });

    it('runs nothing when docker is not found, saying so', async () => {
      const missing = join(tmpDir('ares1-no-docker-'), 'docker');
      const docker = await inContainer({
        docker: missing,
        setupCommands: ['true'],
        verifyCommands: ['true'],
      });
      await call('POST', '/api/repos/demo/trial');
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', error: null, log: null });
      expect(over.results).toEqual([
        {
          kind: 'setup',
          command: 'true',
          ok: false,
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          outputTail: '',
          missingProgram: missing,
          container: { kind: 'docker', image: IMAGE },
        },
      ]);
      expect(docker.calls()).toEqual([]);
      expect(trialDirs()).toEqual([]);
      expect(worktrees((h as Harness).repoDir)).toHaveLength(1);
      const texts = dashboardTexts(over).join('\n');
      expect(texts).toContain(`本机找不到 docker（${missing}）`);
      expect(texts).toContain('bins.docker');
      // Nothing ran, but the trial was to run in the image, and the dashboard says why it did not.
      expect(over.image).toBe(IMAGE);
      const note = trialEnvironmentProblem(over);
      expect(note).toContain(`运行环境的问题，不是命令写错了：本机找不到 docker（${missing}）`);
      expect(note).toContain('bins.docker');

      // Without setup commands, the first verify command says so.
      await call('POST', '/api/repos/demo/trial', { setupCommands: [] });
      expect((await trialOver()).results).toMatchObject([
        { kind: 'verify', command: 'true', missingProgram: missing, container: { kind: 'docker' } },
      ]);
      expect(docker.calls()).toEqual([]);
    });

    it('starts the service in a container of the image through docker run -p, removed once it answered', async () => {
      const docker = await inContainer({ setupCommands: ['true'], verifyCommands: ['true'] });
      const out = tmpDir('ares1-trial-serve-');
      // The fake image's PATH has no node: the server is started by its path.
      const server = [
        `require('fs').writeFileSync(${JSON.stringify(join(out, 'token'))}, process.env.TOKEN ?? '');`,
        "require('http').createServer((req, res) => res.end('ok'))",
        ".listen(Number(process.env.PORT), '127.0.0.1',",
        "() => console.log('listening on ' + process.env.PORT));",
      ].join(' ');
      const command = `echo "token=$TOKEN home=$HOME"; exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(server)}`;
      const { store } = (h as Harness).master;
      expect(store.serviceContainersUsed).toBe(false);
      const started = await call('POST', '/api/repos/demo/trial', {
        serve: { command, readyPath: '/health' },
      });
      expect(started.status).toBe(202);
      const over = await trialOver();
      expect(over).toMatchObject({
        status: 'passed',
        error: null,
        results: [
          { kind: 'setup', command: 'true', ok: true },
          { kind: 'verify', command: 'true', ok: true },
        ],
        serviceResult: { ok: true, reason: null, exitCode: null, missingProgram: null },
      });
      // Marked, so that the sweep still looks for its container once the repo drops the image.
      expect(store.serviceContainersUsed).toBe(true);
      expect(over.serviceResult).not.toHaveProperty('container');
      const port = over.serviceResult?.port as number;
      const url = `http://127.0.0.1:${port}`;
      expect(over.serviceResult?.url).toBe(url);

      const runs = docker.runs();
      expect(runs.map((r) => r.script)).toEqual(['true', command, 'true']);
      const [setup, service] = runs;
      if (!setup || !service?.envFile) throw new Error('no service container with an env-file');
      // In the worktree the commands ran in, its container named with the same random word.
      const dir = service.args[service.args.indexOf('-w') + 1] as string;
      expect(setup.args[setup.args.indexOf('-w') + 1]).toBe(dir);
      const name = containerOf(dir);
      expect(name.startsWith('ares1-trial-')).toBe(true);
      expect(service.name).toBe(name);
      expect(service.image).toBe(IMAGE);
      expect(service.args.slice(0, 3)).toEqual(['run', '--rm', '--init']);
      // The trial's temporary directory mounted at its own path, the service's TMPDIR, as the
      // commands'.
      const tmp = tmpOf(dir);
      const { args } = service;
      expect(args[args.indexOf('-v', args.indexOf('-v') + 1) + 1]).toBe(`${tmp}:${tmp}`);
      expect(service.envFile.content).toContain(`TMPDIR=${tmp}\n`);
      expect(setup.envFile?.content).toContain(`TMPDIR=${tmp}\n`);
      // Published on the port it got, on 127.0.0.1 only, where it answered.
      expect(service.publish).toBe(`127.0.0.1:${port}:${port}`);
      const home = serviceContainerLabels((h as Harness).master.paths.home)['ares1.home'];
      expect(service.labels).toEqual([`ares1.home=${home}`]);
      // The repo's variables reach the container through its env-file, never docker's command
      // line or the docker CLI's environment.
      expect(service.envFile.content).toContain(`TOKEN=${SECRET}\n`);
      expect(service.envFile.content).toContain(`PORT=${port}\n`);
      expect(service.envFile.content).toContain(`ARES1_SERVICE_URL=${url}\n`);
      expect(JSON.stringify(service.args)).not.toContain(SECRET);
      expect(service.byName).toEqual({});
      expect(existsSync(service.envFile.path)).toBe(false);
      expect(readFileSync(join(out, 'token'), 'utf8')).toBe(SECRET);
      // A leftover of its name removed first; the container removed once it answered, before the
      // verify command ran.
      expect(callsOf(docker)).toEqual([
        'run true',
        `rm -f ${name}`,
        `run ${command}`,
        `rm -f ${name}`,
        'run true',
      ]);
      await expect(fetch(url)).rejects.toThrow();
      expect(over.serviceResult?.outputTail).toContain('token=*** home=/tmp\n');
      expect(over.serviceResult?.outputTail).toContain(`listening on ${port}`);
      expect(readFileSync(over.log as string, 'utf8')).not.toContain(SECRET);
      expect(trialDirs()).toEqual([]);
      expect(existsSync(tmp)).toBe(false);
      expect(worktrees((h as Harness).repoDir)).toHaveLength(1);
      expect(serviceTexts(over)).toEqual([expect.stringContaining(`已就绪：${url}`)]);
    });

    it('starts no service and runs nothing when docker is not found, saying so', async () => {
      const missing = join(tmpDir('ares1-no-docker-'), 'docker');
      const docker = await inContainer({ docker: missing, verifyCommands: ['true'] });
      // Not looked for in this machine's PATH, which has no say over the image's: only docker.
      await call('POST', '/api/repos/demo/trial', { serve: { command: `${MISSING} serve` } });
      const over = await trialOver();
      expect(over).toMatchObject({ status: 'failed', error: null, log: null, results: [] });
      expect(over.serviceResult).toEqual({
        ok: false,
        reason: 'exited',
        exitCode: null,
        url: null,
        port: null,
        durationMs: 0,
        outputTail: '',
        missingProgram: missing,
        container: { kind: 'docker', image: IMAGE },
      } satisfies RepoTrialService);
      expect(docker.calls()).toEqual([]);
      expect(trialDirs()).toEqual([]);
      const texts = serviceTexts(over);
      expect(texts[0]).toBe(`本机找不到 docker（${missing}）`);
      expect(texts.join('\n')).toContain('bins.docker');
      expect(texts.join('\n')).toContain('服务都要在它的容器里执行');
      expect(texts.join('\n')).not.toContain('PATH');

      // With a setup command first, that command says so, and the service is not started.
      await call('POST', '/api/repos/demo/trial', {
        setupCommands: ['true'],
        serve: { command: 'npm start' },
      });
      expect(await trialOver()).toMatchObject({
        status: 'failed',
        results: [
          { kind: 'setup', missingProgram: missing, container: { kind: 'docker', image: IMAGE } },
        ],
        serviceResult: null,
      });
      expect(docker.calls()).toEqual([]);
    });

    it('says the image is to blame when docker cannot run it (125) or it lacks the start command (127)', async () => {
      const docker = await inContainer({
        image: FAKE_DOCKER_MISSING_IMAGE,
        verifyCommands: ['true'],
      });
      await call('POST', '/api/repos/demo/trial', { serve: { command: 'npm start' } });
      const image = await trialOver();
      expect(image).toMatchObject({
        status: 'failed',
        error: null,
        serviceResult: {
          ok: false,
          reason: 'exited',
          exitCode: 125,
          url: null,
          missingProgram: FAKE_DOCKER_MISSING_IMAGE,
          container: { kind: 'image', image: FAKE_DOCKER_MISSING_IMAGE },
        },
      });
      expect(image.serviceResult?.outputTail).toContain('pull access denied');
      // The verify commands still run after a service that did not answer, in the same image.
      expect(image.results).toMatchObject([
        { kind: 'verify', command: 'true', exitCode: 125, container: { kind: 'image' } },
      ]);
      const [service] = docker.runs();
      if (!service) throw new Error('no service container');
      const name = containerOf(service.args[service.args.indexOf('-w') + 1] as string);
      // No probe after the service's 125, which a taken port gives too; the command's has one.
      expect(callsOf(docker)).toEqual([
        `rm -f ${name}`,
        'run npm start',
        `rm -f ${name}`,
        'run true',
        'run :',
      ]);
      const texts = serviceTexts(image);
      expect(texts[0]).toBe(`docker 运行不了镜像 ${FAKE_DOCKER_MISSING_IMAGE}`);
      expect(texts.join('\n')).toContain('退出码 125');
      expect(texts.join('\n')).not.toContain('PATH');
      expect(trialDirs()).toEqual([]);

      // An image docker runs, without the program the start command runs first: it exited 127
      // in the container, and a look in the image did not find it.
      const set = await call('PATCH', '/api/repos/demo', { container: { image: IMAGE } });
      expect(set.status).toBe(200);
      await call('POST', '/api/repos/demo/trial', {
        verifyCommands: [],
        serve: { command: `${MISSING} serve` },
      });
      const program = await trialOver();
      expect(program).toMatchObject({
        status: 'failed',
        error: null,
        results: [],
        serviceResult: {
          ok: false,
          reason: 'exited',
          exitCode: 127,
          missingProgram: MISSING,
          container: { kind: 'program', image: IMAGE },
        },
      });
      const programTexts = serviceTexts(program);
      expect(programTexts[0]).toBe(`镜像里找不到 ${MISSING}`);
      expect(programTexts.join('\n')).toContain(`镜像 ${IMAGE} 里找不到`);
      expect(programTexts.join('\n')).not.toContain('PATH');
      expect(trialDirs()).toEqual([]);
    });

    it("removes the service's container when the Master stops while it starts", async () => {
      const docker = await inContainer({ verifyCommands: ['true'] });
      await call('POST', '/api/repos/demo/trial', { serve: { command: 'exec sleep 30' } });
      await waitFor(() => docker.runs().length > 0, 'the service container');
      const stopping = h as Harness;
      await stopping.close();
      const [service] = docker.runs();
      if (!service) throw new Error('no service container');
      const name = containerOf(service.args[service.args.indexOf('-w') + 1] as string);
      expect(callsOf(docker)).toEqual([`rm -f ${name}`, 'run exec sleep 30', `rm -f ${name}`]);
      expect(stopping.master.trials.get(stopping.repo.id)).toMatchObject({
        status: 'failed',
        error: 'Master 停止了，试运行没有跑完',
        results: [],
        serviceResult: { ok: false, reason: 'aborted' },
      });
      expect(trialDirs()).toEqual([]);
    });

    it('says what kept the service from running in the container in English', async () => {
      const fake = await inContainer({ image: FAKE_DOCKER_MISSING_IMAGE });
      // After the Master opened, which takes its language from config.yaml.
      setLang('en');
      const texts: string[] = [];
      /** The trial of `command` once over, its JSON, its log and the dashboard's texts kept. */
      const tried = async (command: string) => {
        await call('POST', '/api/repos/demo/trial', { serve: { command } });
        const trial = await trialOver();
        texts.push(JSON.stringify(trial), ...serviceTexts(trial));
        if (trial.log) texts.push(readFileSync(trial.log, 'utf8'));
        return trial;
      };

      expect((await tried('npm start')).serviceResult).toMatchObject({
        container: { kind: 'image', image: FAKE_DOCKER_MISSING_IMAGE },
      });
      expect(texts.join('\n')).toContain(
        `docker could not run a container of the image ${FAKE_DOCKER_MISSING_IMAGE}`,
      );

      expect((await call('PATCH', '/api/repos/demo', { container: { image: IMAGE } })).status).toBe(
        200,
      );
      expect((await tried(`${MISSING} serve`)).serviceResult).toMatchObject({
        container: { kind: 'program', image: IMAGE },
      });
      expect(texts.join('\n')).toContain(`\`${MISSING}\` is not found in the image ${IMAGE}`);

      // docker gone from where bins.docker says.
      rmSync(fake.bin);
      expect((await tried('npm start')).serviceResult).toMatchObject({
        container: { kind: 'docker', image: IMAGE },
      });
      expect(texts.join('\n')).toContain(`docker (${fake.bin}) is not found on this machine`);
      expect(texts.join('\n')).toContain('and its service run in containers of it');

      for (const text of texts) expect(text).not.toMatch(/\p{Script=Han}/u);
    });

    it('says what kept the commands from running in the container in English', async () => {
      const fake = await inContainer({
        image: FAKE_DOCKER_MISSING_IMAGE,
        setupCommands: ['true'],
        verifyCommands: [`${MISSING} --check`],
      });
      // After the Master opened, which takes its language from config.yaml.
      setLang('en');
      const texts: string[] = [];
      /** The trial once over, its JSON, its log and the dashboard's texts about it kept. */
      const tried = async () => {
        await call('POST', '/api/repos/demo/trial');
        const trial = await trialOver();
        texts.push(JSON.stringify(trial), ...dashboardTexts(trial));
        if (trial.log) texts.push(readFileSync(trial.log, 'utf8'));
        return trial;
      };

      const image = await tried();
      expect(image.results).toMatchObject([{ container: { kind: 'image' } }]);
      expect(texts.join('\n')).toContain(
        `docker could not run a container of the image ${FAKE_DOCKER_MISSING_IMAGE}`,
      );

      expect((await call('PATCH', '/api/repos/demo', { container: { image: IMAGE } })).status).toBe(
        200,
      );
      const program = await tried();
      expect(program.results).toMatchObject([
        { kind: 'setup', ok: true },
        { kind: 'verify', container: { kind: 'program', image: IMAGE } },
      ]);
      expect(texts.join('\n')).toContain(`\`${MISSING}\` is not found in the image ${IMAGE}`);

      // docker gone from where bins.docker says.
      rmSync(fake.bin);
      const docker = await tried();
      expect(docker.results).toMatchObject([{ kind: 'setup', container: { kind: 'docker' } }]);
      expect(texts.join('\n')).toContain(`docker (${fake.bin}) is not found on this machine`);

      for (const text of texts) expect(text).not.toMatch(/\p{Script=Han}/u);
    });
  });
});

describe('GET /api/repos/:id/remotes', () => {
  it("lists the remotes of the repo's clone, their URLs without user names or passwords", async () => {
    const repoDir = initRepo();
    git(repoDir, 'remote', 'add', 'mirror', '/srv/mirror.git');
    git(repoDir, 'remote', 'add', 'origin', 'https://me:ghp_secret@example.com/me/demo.git');
    git(repoDir, 'remote', 'add', 'upstream', 'alice@example.com:team/demo.git');
    // Pushed elsewhere: the URL it fetches from is the one listed.
    git(repoDir, 'remote', 'set-url', '--push', 'origin', 'https://me:pw@example.com/push.git');
    h = await harness({ repoDir });

    const res = await call('GET', `/api/repos/${h.repo.id}/remotes`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { name: 'mirror', url: '/srv/mirror.git' },
      { name: 'origin', url: 'https://example.com/me/demo.git' },
      { name: 'upstream', url: 'example.com:team/demo.git' },
    ] satisfies RepoGitRemote[]);
    expect(res.text).not.toMatch(/ghp_secret|alice|me:|push\.git/);
    // By name as well.
    expect((await call('GET', '/api/repos/demo/remotes')).json).toEqual(res.json);
    // Saves nothing.
    expect(git(repoDir, 'remote', 'get-url', 'origin')).toBe(
      'https://me:ghp_secret@example.com/me/demo.git',
    );

    // A clone without remotes has none.
    const empty = initRepo();
    expect((await call('POST', '/api/repos', { name: 'empty', path: empty })).status).toBe(201);
    expect(await call('GET', '/api/repos/empty/remotes')).toMatchObject({ status: 200, json: [] });
  });

  it("answers 404 for no such repo, 409 when its clone's remotes cannot be read", async () => {
    h = await harness();
    expect((await call('GET', '/api/repos/nowhere/remotes')).status).toBe(404);
    const dir = initRepo();
    expect((await call('POST', '/api/repos', { name: 'gone', path: dir })).status).toBe(201);
    rmSync(dir, { recursive: true, force: true });
    const res = await call('GET', '/api/repos/gone/remotes');
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/^读不到仓库 gone 的 git 远端：/);
    setLang('en');
    const en = await call('GET', '/api/repos/gone/remotes');
    expect(en.status).toBe(409);
    // git's own output, if any, follows the colon, in whatever language git speaks here.
    expect(en.json.error).toMatch(/^Could not read the git remotes of repo gone: /);
  });
});

describe("a repo's targetHealth", () => {
  it('is ok without events, broken after repo.target_broken, ok again after repo.target_fixed', async () => {
    h = await harness();
    const { store } = h.master;
    const other = initRepo();
    expect((await call('POST', '/api/repos', { name: 'other', path: other })).status).toBe(201);
    const health = async () =>
      Object.fromEntries(
        ((await call('GET', '/api/repos')).json as RepoView[]).map((r) => [r.name, r.targetHealth]),
      );
    expect(await health()).toEqual({ demo: { status: 'ok' }, other: { status: 'ok' } });

    const broken = store.event(null, 'repo.target_broken', {
      repo: 'demo',
      commit: 'abc1234def',
      phase: 'verify',
      command: 'npm test',
      outputTail: '1 failing',
    });
    expect(await health()).toEqual({
      demo: {
        status: 'broken',
        commit: 'abc1234def',
        phase: 'verify',
        command: 'npm test',
        outputTail: '1 failing',
        since: broken.ts,
      },
      // Another repo's event leaves it alone.
      other: { status: 'ok' },
    } satisfies Record<string, TargetHealth>);
    // Every answer that is a RepoView has it too.
    const patched = await call('PATCH', `/api/repos/${h.repo.id}`, { verifyCommands: ['true'] });
    expect(patched.status).toBe(200);
    expect((patched.json as RepoView).targetHealth).toMatchObject({ status: 'broken' });

    store.event(null, 'repo.target_fixed', {
      repo: 'demo',
      commit: 'fed4321cba',
      brokenAt: broken.ts,
    });
    expect(await health()).toEqual({ demo: { status: 'ok' }, other: { status: 'ok' } });
  });
});

describe("a repo's targetCi", () => {
  const config = (push: boolean) => `
github:
  repos:
    demo:
      template: dev
      push: ${push}
backlog:
  repos:
    local:
      template: dev
`;
  const ci = async () =>
    Object.fromEntries(
      ((await call('GET', '/api/repos')).json as RepoView[]).map((r) => [r.name, r.targetCi]),
    );
  const lint = { name: 'lint', url: 'https://github.com/me/demo/runs/1', conclusion: 'FAILURE' };

  it("is null before it is read, then the latest repo.target_ci's of a repo that pushes", async () => {
    h = await harness({ config: config(true), github: new FakeGitHub() });
    const { store } = h.master;
    const local = initRepo();
    expect((await call('POST', '/api/repos', { name: 'local', path: local })).status).toBe(201);
    expect(await ci()).toEqual({ demo: null, local: null });

    const red = store.event(null, 'repo.target_ci', {
      repo: 'demo',
      commit: 'abc1234def',
      state: 'failed',
      failed: [lint],
    });
    // A repo of the local backlog has no code host: whatever an event says of it is not shown.
    store.event(null, 'repo.target_ci', {
      repo: 'local',
      commit: 'abc1234def',
      state: 'passed',
      failed: [],
    });
    expect(await ci()).toEqual({
      demo: { commit: 'abc1234def', state: 'failed', failed: [lint], at: red.ts },
      local: null,
    } satisfies Record<string, TargetCi | null>);
    // Every answer that is a RepoView has it too.
    const patched = await call('PATCH', `/api/repos/${h.repo.id}`, { verifyCommands: ['true'] });
    expect(patched.status).toBe(200);
    expect((patched.json as RepoView).targetCi).toMatchObject({ state: 'failed' });

    const green = store.event(null, 'repo.target_ci', {
      repo: 'demo',
      commit: 'fed4321cba',
      state: 'passed',
      failed: [],
      platform: 'gitlab',
    });
    expect((await ci()).demo).toEqual({
      commit: 'fed4321cba',
      state: 'passed',
      failed: [],
      at: green.ts,
    });
  });

  it('is null for a repo that does not push, whose code need not be on GitHub', async () => {
    h = await harness({ config: config(false), github: new FakeGitHub() });
    h.master.store.event(null, 'repo.target_ci', {
      repo: 'demo',
      commit: 'abc1234def',
      state: 'failed',
      failed: [lint],
    });
    expect((await ci()).demo).toBeNull();
  });
});

describe("a repo's targetRepair", () => {
  const template = TemplateSchema.parse({ id: 'dev', stages: [{ id: 'code', agent: 'coder' }] });
  const repairs = async () =>
    Object.fromEntries(
      ((await call('GET', '/api/repos')).json as RepoView[]).map((r) => [r.name, r.targetRepair]),
    );
  const breakTarget = (store: Store, repo = 'demo') =>
    store.event(null, 'repo.target_broken', {
      repo,
      commit: 'abc1234def',
      phase: 'verify',
      command: 'npm test',
      outputTail: '1 failing',
    });
  const fixTarget = (store: Store, brokenAt: string, repo = 'demo') =>
    store.event(null, 'repo.target_fixed', { repo, commit: 'fed4321cba', brokenAt });
  const fileRepair = (store: Store, brokenAt: string, extra: Record<string, unknown>) =>
    store.event(null, 'repo.target_repair_filed', {
      repo: 'demo',
      brokenAt,
      commit: 'abc1234def',
      phase: 'verify',
      command: 'npm test',
      ...extra,
    });
  const issue = { number: 7, url: 'https://github.com/me/demo/issues/7' };

  it('is null while the branch is ok and before a requirement is filed for this time broken', async () => {
    h = await harness();
    const { store } = h.master;
    const other = initRepo();
    expect((await call('POST', '/api/repos', { name: 'other', path: other })).status).toBe(201);
    expect(await repairs()).toEqual({ demo: null, other: null });

    const first = breakTarget(store);
    expect(await repairs()).toEqual({ demo: null, other: null });
    fileRepair(store, first.ts, { source: 'github', issue, auto: false });
    expect((await repairs()).demo).toMatchObject({ issue });
    // Fixed: the requirement is not shown, though nobody closed it yet.
    fixTarget(store, first.ts);
    expect(await repairs()).toEqual({ demo: null, other: null });
    // Broken again: the requirement of the earlier time broken is not this one's.
    breakTarget(store);
    expect(await repairs()).toEqual({ demo: null, other: null });
  });

  it('says an issue waits for a human until a Run is created from it, and names the Run', async () => {
    h = await harness();
    const { store } = h.master;
    const broken = breakTarget(store);
    fileRepair(store, broken.ts, { source: 'github', issue, auto: false });
    expect((await repairs()).demo).toEqual({
      source: 'github',
      issue,
      proposalId: null,
      auto: false,
      waiting: true,
      runId: null,
    } satisfies TargetRepairState);
    // Another repo's Run, an issue of the same number on GitLab, and a Run that does not fix the
    // target branch are not its Run.
    const runOf = (extra: Partial<Run>) =>
      store.createRun({
        repoId: h?.repo.id ?? '',
        templateId: 'dev',
        template,
        goal: 'g',
        overrides: {},
        ...extra,
      });
    const onHost = { ...issue, repo: 'me/demo', auto: false };
    runOf({ fixesTarget: true, issue: { ...onHost, platform: 'gitlab' } });
    runOf({ fixesTarget: false, issue: onHost });
    expect((await repairs()).demo).toMatchObject({ waiting: true, runId: null });

    // A human labeled it ares1:ready.
    const run = runOf({ fixesTarget: true, issue: onHost });
    expect((await repairs()).demo).toEqual({
      source: 'github',
      issue,
      proposalId: null,
      auto: false,
      waiting: false,
      runId: run.id,
    } satisfies TargetRepairState);
    // Every answer that is a RepoView has it too.
    const patched = await call('PATCH', `/api/repos/${h.repo.id}`, { verifyCommands: ['true'] });
    expect((patched.json as RepoView).targetRepair).toMatchObject({ runId: run.id });

    // Closed by the Master as no longer needed: gone, as it is once the branch is fixed.
    store.event(null, 'repo.target_repair_closed', {
      repo: 'demo',
      brokenAt: broken.ts,
      commit: 'fed4321cba',
      issue,
      runId: run.id,
    });
    expect((await repairs()).demo).toBeNull();
  });

  it('says an issue accepted at once does not wait, and its auto-accepted Run', async () => {
    h = await harness();
    const { store } = h.master;
    const broken = breakTarget(store);
    const onGitLab = { number: 3, url: 'https://gitlab.com/me/demo/-/issues/3' };
    fileRepair(store, broken.ts, { source: 'gitlab', issue: onGitLab, auto: true });
    expect((await repairs()).demo).toEqual({
      source: 'gitlab',
      issue: onGitLab,
      proposalId: null,
      auto: true,
      waiting: false,
      runId: null,
    } satisfies TargetRepairState);
    const run = store.createRun({
      repoId: h.repo.id,
      templateId: 'dev',
      template,
      goal: 'g',
      overrides: {},
      fixesTarget: true,
      issue: { ...onGitLab, repo: 'me/demo', platform: 'gitlab', auto: true },
    });
    expect((await repairs()).demo).toMatchObject({ auto: true, waiting: false, runId: run.id });
  });

  it('follows a local proposal: pending waits, accepted names its Run, rejected waits no more', async () => {
    h = await harness();
    const { store } = h.master;
    const broken = breakTarget(store);
    const proposal = (title: string) =>
      store.createProposal({
        repoId: h?.repo.id ?? '',
        scoutId: null,
        author: 'master',
        title,
        category: 'bug',
        size: 'S',
        risk: 'low',
        why: 'w',
        evidence: [],
        what: 'x',
        acceptance: [],
        targetRepair: {
          brokenAt: broken.ts,
          commit: 'abc1234def',
          phase: 'verify',
          command: 'npm test',
        },
      });
    const p = proposal('修复目标分支');
    fileRepair(store, broken.ts, { source: 'backlog', proposalId: p.id, auto: false });
    expect((await repairs()).demo).toEqual({
      source: 'backlog',
      issue: null,
      proposalId: p.id,
      auto: false,
      waiting: true,
      runId: null,
    } satisfies TargetRepairState);

    const run = store.createRun({
      repoId: h.repo.id,
      templateId: 'dev',
      template,
      goal: 'g',
      overrides: {},
      fixesTarget: true,
    });
    store.updateProposal(p.id, { status: 'accepted', runId: run.id, auto: false });
    expect((await repairs()).demo).toMatchObject({ waiting: false, auto: false, runId: run.id });

    store.updateProposal(p.id, { status: 'rejected', runId: null });
    expect((await repairs()).demo).toMatchObject({ waiting: false, runId: null });

    // Filed under auto-accept: pending only until the backlog accepts it, which it does at once.
    const second = proposal('又一条');
    fileRepair(store, broken.ts, { source: 'backlog', proposalId: second.id, auto: true });
    expect((await repairs()).demo).toMatchObject({
      proposalId: second.id,
      auto: true,
      waiting: false,
    });
    store.event(null, 'repo.target_repair_closed', {
      repo: 'demo',
      brokenAt: broken.ts,
      commit: 'fed4321cba',
      proposalId: second.id,
    });
    expect((await repairs()).demo).toBeNull();
  });
});

describe('POST /api/agents, PUT and DELETE /api/agents/:id', () => {
  const AGENTS = `# the agents of the tests
agents:
  # writes the code
  coder:
    cli: fake
    model: coder        # the first coder

  coder2:
    cli: fake
    model: coder2

  # reviews it
  reviewer:
    cli: fake
    model: reviewer
`;
  const agentsText = () => readFileSync(join((h as Harness).home, 'agents.yaml'), 'utf8');
  const leftovers = () => readdirSync((h as Harness).home).filter((f) => f.endsWith('.tmp'));
  const changes = () =>
    (h as Harness).master.store.listGlobalEventsOfType('agents.changed').map((e) => e.data);
  const listed = async () =>
    ((await call('GET', '/api/agents')).json as AgentSummary[]).map((a) => [a.id, a.state]);

  it('adds, changes, disables and deletes agents, keeping the rest of agents.yaml, in use at once', async () => {
    const t = await harness({ agents: AGENTS });
    h = t;

    const created = await call('POST', '/api/agents', {
      id: 'coder3',
      cli: 'fake',
      model: 'coder2',
      tags: ['coding'],
    });
    expect(created.status).toBe(201);
    const saved = created.json as AgentSaved;
    expect(saved.agents.find((a) => a.id === 'coder3')?.entry?.config).toMatchObject({
      cli: 'fake',
      model: 'coder2',
      tags: ['coding'],
      tier: 'mid',
    });
    expect(saved).toMatchObject({
      reloaded: true,
      uses: { templates: [], scouts: [] },
      notice: null,
      warnings: [],
    });
    expect(agentsText()).toBe(
      `${AGENTS}\n  coder3:\n    cli: fake\n    model: coder2\n    tags: [coding]\n`,
    );
    expect(await listed()).toEqual([
      ['coder', 'enabled'],
      ['coder2', 'enabled'],
      ['reviewer', 'enabled'],
      ['coder3', 'enabled'],
    ]);

    // The coding stage's agent changed: the next Run's coder runs with the new model at once.
    const changed = await call('PUT', '/api/agents/coder', { cli: 'fake', model: 'coder2' });
    expect(changed.status).toBe(200);
    expect((changed.json as AgentSaved).uses).toEqual({
      templates: [{ repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] }],
      scouts: [],
    });
    expect(agentsText()).toContain(
      '  coder:\n    cli: fake\n    model: coder2       # the first coder\n',
    );
    const run = t.run();
    await t.waitStatus(run.id, 'waiting_approval');
    expect(t.fake.calls[0]).toMatchObject({ model: 'coder2' });

    // Disabling one a template uses is saved, telling what stops with it.
    const disabled = await call('PUT', '/api/agents/reviewer', {
      cli: 'fake',
      model: 'reviewer',
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    expect((disabled.json as AgentSaved).notice).toBe(
      'Agent reviewer 已停用；重新启用它之前，用到它的模板和需求来源都会停用：模板 dev（workflows/dev.yaml）的阶段 review',
    );
    expect(await listed()).toContainEqual(['reviewer', 'disabled']);
    expect(agentsText()).toContain(
      '  # reviews it\n  reviewer:\n    cli: fake\n    model: reviewer\n    enabled: false\n',
    );

    // Deleting one a template uses is refused with the templates and stages.
    const refused = await call('DELETE', '/api/agents/coder');
    expect(refused.status).toBe(409);
    expect(refused.json as AgentInUse).toEqual({
      error:
        'Agent coder 还在用，不能删除：模板 dev（workflows/dev.yaml）的阶段 implement。先让这些地方换用别的 Agent，或者只停用它（enabled: false）',
      uses: {
        templates: [{ repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] }],
        scouts: [],
      },
    });
    expect((await call('DELETE', '/api/agents/reviewer')).status).toBe(409);

    const before = agentsText();
    const deleted = await call('DELETE', '/api/agents/coder3');
    expect(deleted.status).toBe(200);
    expect((deleted.json as AgentSaved).agents.map((a) => a.id)).toEqual([
      'coder',
      'coder2',
      'reviewer',
    ]);
    expect(agentsText()).toBe(
      before.replace('\n  coder3:\n    cli: fake\n    model: coder2\n    tags: [coding]\n', ''),
    );
    expect(await listed()).toEqual([
      ['coder', 'enabled'],
      ['coder2', 'enabled'],
      ['reviewer', 'disabled'],
    ]);
    expect(leftovers()).toEqual([]);
    expect(changes()).toEqual([
      { agent: 'coder3', action: 'created' },
      { agent: 'coder', action: 'updated' },
      { agent: 'reviewer', action: 'updated' },
      { agent: 'coder3', action: 'deleted' },
    ]);
  });

  it('tells when the configuration fails to load again after agents.yaml is saved', async () => {
    const t = await harness({ agents: AGENTS });
    h = t;
    const watcher = t.master.configWatcher;
    const configFile = join(t.home, 'config.yaml');
    const config = readFileSync(configFile, 'utf8');
    const reload = watcher.reload.bind(watcher);
    // config.yaml broken between the check of the edited file and the reload.
    const spy = vi.spyOn(watcher, 'reload').mockImplementationOnce(() => {
      writeFile(configFile, 'backlog: [\n');
      return reload();
    });
    let res: Awaited<ReturnType<typeof call>>;
    try {
      res = await call('POST', '/api/agents', { id: 'coder3', cli: 'fake', model: 'coder3' });
    } finally {
      spy.mockRestore();
    }
    // Saved all the same, and recorded: agents.yaml changed.
    expect(res.status).toBe(201);
    const saved = res.json as AgentSaved;
    expect(saved.reloaded).toBe(false);
    expect(saved.warnings).toEqual([
      expect.stringMatching(
        /^agents\.yaml 已经保存，但重新加载配置失败了，Master 仍在用上一份有效配置；配置能加载之后这次改动才生效：/,
      ),
    ]);
    expect(agentsText()).toContain('  coder3:\n');
    expect(changes()).toEqual([{ agent: 'coder3', action: 'created' }]);
    // The agents are those of the configuration still in use, without the new one.
    expect(saved.agents.map((a) => a.id)).not.toContain('coder3');
    // Once config.yaml loads again, the change is in use.
    writeFile(configFile, config);
    expect(watcher.reload()).toBe(true);
    expect(await listed()).toContainEqual(['coder3', 'enabled']);
  });

  it("refuses wrong bodies and entries in the Master's language, leaving agents.yaml as it was", async () => {
    const script = () => done('');
    h = await harness({
      agents: AGENTS,
      master: { adapters: [new FakeAdapter(script), new FakeAdapter(script, 'cursor-agent')] },
    });
    const rejected = async (method: string, path: string, body: unknown) => {
      const res = await call(method, path, body);
      expect(res.status).toBe(400);
      const json = res.json as AgentRejected;
      expect(json.error).toMatch(/^设置有问题，agents\.yaml 没有改动：/);
      for (const problem of json.problems) expect(json.error).toContain(problem);
      return json.problems;
    };

    // What the body may not be.
    expect(
      await rejected('POST', '/api/agents', { id: 'Big Coder', cli: 'fake', model: 'x' }),
    ).toEqual(['id: Agent 的 id 要以小写字母开头，只能包含小写字母、数字、- 和 _']);
    expect(await rejected('POST', '/api/agents', { id: 'new', cli: 'fake' })).toEqual([
      expect.stringMatching(/^model: /),
    ]);
    expect(
      await rejected('PUT', '/api/agents/coder', { cli: 'fake', model: 'x', color: 'red' }),
    ).toEqual([expect.stringMatching(/^\(body\): .*color/)]);
    expect(
      await rejected('PUT', '/api/agents/coder', { cli: 'fake', model: 'x', effort: 'huge' }),
    ).toEqual([expect.stringMatching(/^effort: /)]);
    // What the loading rules find in the entry.
    expect(
      await rejected('POST', '/api/agents', {
        id: 'grok',
        cli: 'cursor-agent',
        model: 'grok',
        effort: 'high',
      }),
    ).toEqual([
      'cursor-agent 的 effort 包含在模型名里（如 grok-4.7-high），请写进 model，不要配置 effort 字段',
    ]);
    expect(await rejected('POST', '/api/agents', { id: 'new', cli: 'codex', model: 'x' })).toEqual([
      '不支持的 cli：codex（可用：fake、cursor-agent）',
    ]);
    expect(await rejected('POST', '/api/agents', { id: 'coder', cli: 'fake', model: 'x' })).toEqual(
      ['Agent coder 已经存在：换一个 id，或者用 PUT /api/agents/coder 修改它'],
    );
    const missing = await call('PUT', '/api/agents/ghost', { cli: 'fake', model: 'x' });
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: 'agents.yaml 里没有 Agent ghost' });
    expect((await call('DELETE', '/api/agents/ghost')).status).toBe(404);

    expect(agentsText()).toBe(AGENTS);
    expect(leftovers()).toEqual([]);
    expect(changes()).toEqual([]);
  });

  it('tells in English when the Master is in English', async () => {
    h = await harness({ agents: AGENTS, config: 'language: en\n' });
    const res = await call('POST', '/api/agents', { id: 'new', cli: 'claude-code', model: 'x' });
    expect(res.status).toBe(400);
    expect(res.json as AgentRejected).toEqual({
      error:
        'The settings have problems; agents.yaml was left as it was: Unsupported cli: claude-code (available: fake)',
      problems: ['Unsupported cli: claude-code (available: fake)'],
    });
    const refused = await call('DELETE', '/api/agents/coder');
    expect(refused.status).toBe(409);
    expect((refused.json as AgentInUse).error).toBe(
      'Agent coder is in use and cannot be deleted: stage implement of template dev (workflows/dev.yaml). Have these use another agent first, or only disable it (enabled: false)',
    );
    expect((refused.json as AgentInUse).error).not.toMatch(/[一-鿿]/);
  });
});

describe('POST /api/agents/:id/trial', () => {
  afterEach(() => vi.unstubAllEnvs());

  const AGENTS = `${TEST_AGENTS_YAML}
  off:
    cli: fake
    model: off
    enabled: false
`;
  const trial = (agentId: string) => call('POST', `/api/agents/${agentId}/trial`);
  const trialed = () =>
    (h as Harness).master.store.listGlobalEventsOfType('agent.trialed').map((e) => e.data);
  const lastCall = () => {
    const input = (h as Harness).fake.calls.at(-1);
    if (!input) throw new Error('the fake agent was never started');
    return input;
  };

  /** A manual release for a fake script that waits. */
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  it('runs a tiny task in an empty temporary directory, deleted after, and answers how it went', async () => {
    h = await harness({ agents: AGENTS });
    const seen: string[][] = [];
    h.scripts.coder = (ctx) => {
      seen.push(readdirSync(ctx.input.workdir));
      ctx.input.onEvent?.({ type: 'model', model: 'coder-full-id' });
      return { finalMessage: '{"ok": true}', structured: { ok: true }, costUsd: 0.02 };
    };
    const res = await trial('coder');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      durationMs: expect.any(Number),
      costUsd: 0.02,
      model: 'coder-full-id',
    } satisfies AgentTrialResult);

    const input = lastCall();
    expect(input.permission).toBe('safe');
    expect(input.readOnly).toBe(true);
    expect(input.timeoutMs).toBe(AGENT_TRIAL_TIMEOUT_MS);
    expect(input.prompt).toContain('{"ok": true}');
    expect(seen).toEqual([[]]);
    const dir = dirname(input.workdir);
    expect(dirname(dir)).toBe(tmpdir());
    expect(existsSync(dir)).toBe(false);

    const recorded = { agent: 'coder', ok: true, kind: null, costUsd: 0.02 };
    expect(trialed()).toEqual([{ ...recorded, durationMs: res.json.durationMs }]);
    // A global event, on the Events page.
    const events = (await call('GET', '/api/events')).json as EventRow[];
    expect(events.find((e) => e.type === 'agent.trialed')).toMatchObject({
      runId: null,
      data: recorded,
    });
    // Its cost is on the statistics page, apart from Runs and scouts.
    const stats = (await call('GET', '/api/stats?range=today')).json as StatsView;
    expect(stats.cost).toMatchObject({ runsUsd: 0, scoutsUsd: 0, trialsUsd: 0.02 });
  });

  it('tells why a trial failed, its message without the home directory or secret values', async () => {
    h = await harness({ agents: AGENTS });
    const secret = 'demo-secret-value-1234';
    writeRepoEnv(h.master.paths, h.repo.id, { DEMO_SECRET: secret });
    const cases: [FakeOutcome, AgentTrialKind, string][] = [
      [
        {
          status: 'failed',
          error: `Invalid API key in ${homedir()}/.claude (${secret}) · Please run /login`,
        },
        'auth',
        'Invalid API key in ~/.claude',
      ],
      [
        { status: 'failed', error: 'You have hit your limit', errorKind: 'rate_limited' },
        'rate_limited',
        'You have hit your limit',
      ],
      [
        { status: 'failed', error: 'Unable to connect to API', errorKind: 'unreachable' },
        'unreachable',
        'Unable to connect to API',
      ],
      [{ status: 'timeout' }, 'timeout', '3 分钟内没有答完'],
      [
        { status: 'failed', error: 'spawn claude ENOENT', notInstalled: true },
        'not_installed',
        'spawn claude ENOENT',
      ],
      [{ status: 'failed', error: 'something else broke' }, 'failed', 'something else broke'],
    ];
    for (const [outcome, kind, said] of cases) {
      h.scripts.coder = () => outcome;
      const res = await trial('coder');
      expect(res.status).toBe(200);
      const result = res.json as AgentTrialResult;
      expect(result).toMatchObject({ ok: false, kind });
      // Not for a CLI whose executable was missing at spawn: nothing was started.
      expect(result.model).toBe(kind === 'not_installed' ? undefined : 'coder');
      expect(result.message).toContain(said);
      expect(result.message).not.toContain(secret);
      expect(result.message).not.toContain(homedir());
    }
    expect(trialed().map((e) => [e.agent, e.ok, e.kind])).toEqual(
      cases.map(([, kind]) => ['coder', false, kind]),
    );
  });

  it('tells an agent whose CLI the check found missing as not installed, starting nothing', async () => {
    const missing = join(tmpDir('ares1-bins-'), 'claude');
    const fake = new FakeAdapter(() => done());
    h = await harness({
      agents: `${AGENTS}
  claude:
    cli: claude-code
    model: sonnet
`,
      master: { adapters: [new ClaudeCodeAdapter(missing), fake] },
    });
    await waitFor(() => !(h as Harness).master.cliChecks.checking, 'the first check');
    const res = await trial('claude');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: false, kind: 'not_installed', costUsd: 0 });
    expect((res.json as AgentTrialResult).message).toContain('在本机找不到 CLI claude-code');
    expect(fake.calls).toEqual([]);
    expect(trialed()).toEqual([
      {
        agent: 'claude',
        ok: false,
        kind: 'not_installed',
        costUsd: 0,
        durationMs: expect.any(Number),
      },
    ]);
  });

  it('refuses a second trial of an agent while one goes on (409), not one of another agent', async () => {
    h = await harness({ agents: AGENTS });
    const { open, opened } = gate();
    h.scripts.coder = async () => {
      await opened;
      return { structured: { ok: true } };
    };
    const first = trial('coder');
    await waitFor(() => (h as Harness).fake.calls.length === 1, 'the first trial to start');

    const second = await trial('coder');
    expect(second.status).toBe(409);
    expect(second.json).toEqual({ error: 'Agent coder 正在试跑，等这次跑完再试' });
    // Another agent is tried meanwhile.
    h.scripts.coder2 = () => ({ structured: { ok: true } });
    expect((await trial('coder2')).json).toMatchObject({ ok: true });

    open();
    expect(await first).toMatchObject({ status: 200, json: { ok: true } });
    // Over: it can be tried again.
    expect((await trial('coder')).json).toMatchObject({ ok: true });
    expect(trialed().map((e) => e.agent)).toEqual(['coder2', 'coder', 'coder']);
    expect(h.fake.calls).toHaveLength(3);
  });

  it('answers 404 for an agent not in agents.yaml and 409 for a disabled one, starting nothing', async () => {
    h = await harness({ agents: AGENTS });
    const missing = await trial('ghost');
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: 'agents.yaml 里没有 Agent ghost' });
    const off = await trial('off');
    expect(off.status).toBe(409);
    expect(off.json).toEqual({ error: 'Agent off 已停用，启用后才能试跑' });
    expect(h.fake.calls).toEqual([]);
    expect(trialed()).toEqual([]);
  });

  it('refuses in English when the Master is in English', async () => {
    h = await harness({ agents: AGENTS, config: 'language: en\n' });
    expect(await trial('ghost')).toMatchObject({
      status: 404,
      json: { error: 'agents.yaml has no agent ghost' },
    });
    const off = await trial('off');
    expect(off).toMatchObject({
      status: 409,
      json: { error: 'Agent off is disabled; enable it to try it' },
    });
    h.scripts.coder = () => ({ status: 'timeout' });
    const timedOut = (await trial('coder')).json as AgentTrialResult;
    expect(timedOut).toMatchObject({ ok: false, kind: 'timeout' });
    expect(timedOut.message).toBe('No answer within 3 minutes');
  });

  it('gives the agent no code host credentials and none of the repos’ variables', async () => {
    h = await harness({ agents: AGENTS });
    const secret = 'demo-secret-value-1234';
    writeRepoEnv(h.master.paths, h.repo.id, { DEMO_SECRET: secret });
    vi.stubEnv('GH_TOKEN', 'gho_master');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_master');
    vi.stubEnv('GITLAB_TOKEN', 'glpat-master');
    vi.stubEnv('GLAB_TOKEN', 'glpat-glab');
    h.scripts.coder = () => ({ structured: { ok: true } });
    expect((await trial('coder')).json).toMatchObject({ ok: true });
    const env = lastCall().env ?? {};
    expect(env.GH_TOKEN).toBe(AGENT_GH_TOKEN);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBe(h.master.paths.agentGhConfigDir);
    expect(env.GITLAB_TOKEN).toBe(AGENT_GITLAB_TOKEN);
    expect(env.GLAB_TOKEN).toBeUndefined();
    expect(env.DEMO_SECRET).toBeUndefined();
    expect(Object.values(env)).not.toContain(secret);
    // No bin directory of ares1-run in front.
    expect(env.PATH).toBe(process.env.PATH);
    // The Master keeps its own.
    expect(process.env.GH_TOKEN).toBe('gho_master');
  });

  it('is stopped when the Master closes, recorded, and its directory deleted', async () => {
    h = await harness({ agents: AGENTS });
    const master = h.master;
    // Never answers on its own: only stopping ends it.
    h.scripts.coder = () => new Promise<FakeOutcome>(() => {});
    const recorded: EventRow[] = [];
    master.store.bus.on('event', (e) => {
      if (e.type === 'agent.trialed') recorded.push(e);
    });
    const pending = trial('coder');
    await waitFor(() => (h as Harness).fake.calls.length === 1, 'the trial to start');
    const dir = dirname(lastCall().workdir);
    expect(existsSync(dir)).toBe(true);

    const started = Date.now();
    await h.close();
    h = undefined;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(dir)).toBe(false);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: false,
      kind: 'failed',
      message: 'Master 停止了，试跑被中止',
    });
    expect(recorded.map((e) => e.data)).toMatchObject([
      { agent: 'coder', ok: false, kind: 'failed' },
    ]);
  });
});

describe('PUT /api/repos/:id/source', () => {
  const AGENTS = `${TEST_AGENTS_YAML}
  scout:
    cli: fake
    model: scout
  off:
    cli: fake
    model: scout
    enabled: false
`;
  const configText = () => readFileSync(join((h as Harness).home, 'config.yaml'), 'utf8');
  const put = (body: unknown, repo = 'demo') => call('PUT', `/api/repos/${repo}/source`, body);

  /** The repo names under each source's `repos` in config.yaml, as the file has them. */
  function sources(): Record<'github' | 'gitlab' | 'backlog', string[]> {
    const doc = (parseYaml(configText()) ?? {}) as Record<string, { repos?: object } | null>;
    const names = (key: string) => Object.keys(doc[key]?.repos ?? {});
    return { github: names('github'), gitlab: names('gitlab'), backlog: names('backlog') };
  }

  /** The repos a source's status lists. */
  const listed = async (path: string) =>
    ((await call('GET', path)).json as { repos: { name: string }[] }).repos.map((r) => r.name);

  /** Files a save left in the Master home: none should be. */
  const leftovers = () => readdirSync((h as Harness).home).filter((f) => f.endsWith('.tmp'));

  it('moves a repo between sources, keeping what else config.yaml has', async () => {
    const t = await harness({
      agents: AGENTS,
      github: new FakeGitHub(),
      gitlab: new FakeGitLab('grp/demo'),
    });
    h = t;
    t.scripts.scout = () => ({ structured: { gaps: [], proposals: [] } });
    // The config.yaml written on first start, with its many comments.
    const comments = configText()
      .split('\n')
      .filter((line) => line.trimStart().startsWith('#'));
    expect(comments.length).toBeGreaterThan(10);
    expect((await call('GET', '/api/config')).json.repoSources).toEqual({});

    // From no source to the local backlog, with a scout: by id.
    const backlog = await put(
      { platform: 'backlog', template: 'dev', scout: { agent: 'scout', auto: false } },
      t.repo.id,
    );
    expect(backlog.status).toBe(200);
    // What the form starts from the next time: as saved, with the defaults filled in.
    const defaults = {
      template: 'dev',
      scout: null,
      auto_accept: { max_risk: 'none', max_size: 'L', max_per_day: null },
      auto_merge: false,
      max_run_attempts: 3,
      daily_budget_usd: null,
    };
    expect((backlog.json as ConfigView).repoSources).toEqual({
      demo: {
        source: 'backlog',
        settings: {
          ...defaults,
          scout: {
            agent: 'scout',
            fallback_agents: [],
            auto: false,
            interval_minutes: 0,
            max_proposals: 5,
          },
          push: false,
          remote: 'origin',
        },
      },
    });
    expect(sources()).toEqual({ github: [], gitlab: [], backlog: ['demo'] });
    expect(parseYaml(configText()).backlog.repos.demo).toEqual({
      template: 'dev',
      scout: { agent: 'scout', auto: false },
    });
    const text = configText();
    for (const line of comments) expect(text).toContain(line);
    expect(leftovers()).toEqual([]);
    expect(await listed('/api/backlog')).toEqual(['demo']);
    // In use at once: a scout by hand goes through the local backlog.
    const scout = await call('POST', '/api/scouts', { repo: 'demo' });
    expect(scout.status).toBe(201);
    expect(scout.json as Scout).toMatchObject({ agentId: 'scout', issuesRepo: '' });
    const scoutId: string = scout.json.id;
    await waitFor(
      () => t.master.store.getScout(scoutId).status !== 'running' && !t.master.scouting.running,
      'the scout to finish',
    );
    expect(t.master.store.getScout(scoutId).status).toBe('completed');

    // To GitHub: gone from backlog.repos.
    const github = await put({ platform: 'github', template: 'dev', push: true });
    expect(github.status).toBe(200);
    expect((github.json as ConfigView).repoSources).toEqual({
      demo: {
        source: 'github',
        issuesRepo: null,
        settings: { ...defaults, push: true, deliver: 'push', watch_ci: false },
      },
    });
    expect(sources()).toEqual({ github: ['demo'], gitlab: [], backlog: [] });
    expect(await listed('/api/github')).toEqual(['demo']);
    expect(await listed('/api/backlog')).toEqual([]);

    // From GitHub to GitLab: only gitlab.repos has it.
    const gitlab = await put({ platform: 'gitlab', issues_repo: 'grp/demo', template: 'dev' });
    expect(gitlab.status).toBe(200);
    expect((gitlab.json as ConfigView).repoSources).toEqual({
      demo: {
        source: 'gitlab',
        host: 'gitlab.com',
        issuesRepo: 'grp/demo',
        settings: { ...defaults, push: false, deliver: 'push', watch_ci: false },
      },
    });
    expect(sources()).toEqual({ github: [], gitlab: ['demo'], backlog: [] });
    expect(await listed('/api/gitlab')).toEqual(['demo']);
    expect(await listed('/api/github')).toEqual([]);

    // No source at all.
    const none = await put({ platform: 'none' });
    expect(none.status).toBe(200);
    expect((none.json as ConfigView).repoSources).toEqual({});
    expect(sources()).toEqual({ github: [], gitlab: [], backlog: [] });
    expect(await listed('/api/gitlab')).toEqual([]);
    const after = configText();
    for (const line of comments) expect(after).toContain(line);
    // The answer is GET /api/config as it is now.
    const { loadedAt: _a, ...answered } = none.json as ConfigView;
    const { loadedAt: _b, ...current } = (await call('GET', '/api/config')).json as ConfigView;
    expect(answered).toEqual(current);
  });

  it('moves a repo of gitea.repos to another source, leaving no entry of the same name', async () => {
    const t = await harness({
      agents: AGENTS,
      config: [
        '# mine',
        'gitea:',
        '  url: https://codeberg.org',
        '  repos:',
        '    demo: { issues_repo: org/demo, template: dev }   # on Codeberg',
        '    other: { issues_repo: org/other, template: dev }',
        '',
      ].join('\n'),
      gitea: new FakeGitea(),
      github: new FakeGitHub(),
    });
    h = t;
    expect((await call('GET', '/api/config')).json.repoSources.demo).toMatchObject({
      source: 'gitea',
      url: 'https://codeberg.org',
      issuesRepo: 'org/demo',
    });
    expect(await listed('/api/gitea')).toEqual(['demo', 'other']);

    const moved = await put({ platform: 'backlog', template: 'dev' });
    expect(moved.status).toBe(200);
    expect((moved.json as ConfigView).repoSources.demo).toMatchObject({ source: 'backlog' });
    const doc = parseYaml(configText());
    expect(doc.gitea).toEqual({
      url: 'https://codeberg.org',
      repos: { other: { issues_repo: 'org/other', template: 'dev' } },
    });
    expect(doc.backlog.repos).toEqual({ demo: { template: 'dev' } });
    // No problem of a name in two sources, and Gitea no longer lists it.
    const errors = Object.keys((moved.json as ConfigView).errors);
    expect(errors.filter((key) => key.endsWith('.demo'))).toEqual([]);
    expect(await listed('/api/gitea')).toEqual(['other']);
    expect(configText()).toContain('# mine');
  });

  it('moves a repo to gitea.repos, keeping the comments of config.yaml', async () => {
    const t = await harness({
      agents: AGENTS,
      config: [
        '# mine',
        '',
        '# my Gitea',
        'gitea:',
        '  url: https://codeberg.org   # Codeberg',
        '  token_env: MY_GITEA_PAT     # the token',
        '  repos:',
        '    other: { issues_repo: org/other, template: dev }   # stays',
        '',
        '# issues on GitHub',
        'github:',
        '  repos:',
        '    demo:',
        '      template: dev   # its Runs',
        '',
      ].join('\n'),
      gitea: new FakeGitea(),
      github: new FakeGitHub(),
    });
    h = t;
    expect(await listed('/api/github')).toEqual(['demo']);

    const moved = await put({
      platform: 'gitea',
      issues_repo: 'org/demo',
      template: 'dev',
      push: true,
      scout: { agent: 'scout', auto: false },
    });
    expect(moved.status).toBe(200);
    expect((moved.json as ConfigView).repoSources.demo).toEqual({
      source: 'gitea',
      url: 'https://codeberg.org',
      issuesRepo: 'org/demo',
      settings: {
        template: 'dev',
        scout: {
          agent: 'scout',
          fallback_agents: [],
          auto: false,
          interval_minutes: 0,
          max_proposals: 5,
        },
        auto_accept: { max_risk: 'none', max_size: 'L', max_per_day: null },
        auto_merge: false,
        max_run_attempts: 3,
        daily_budget_usd: null,
        push: true,
        deliver: 'push',
        watch_ci: false,
      },
    });
    const errors = Object.keys((moved.json as ConfigView).errors);
    expect(errors.filter((key) => key.endsWith('.demo'))).toEqual([]);
    const doc = parseYaml(configText());
    expect(doc.gitea).toEqual({
      url: 'https://codeberg.org',
      token_env: 'MY_GITEA_PAT',
      repos: {
        other: { issues_repo: 'org/other', template: 'dev' },
        demo: {
          issues_repo: 'org/demo',
          template: 'dev',
          scout: { agent: 'scout', auto: false },
          push: true,
        },
      },
    });
    expect(doc.github).toEqual({ repos: {} });
    const text = configText();
    for (const comment of ['# mine', '# my Gitea', '# Codeberg', '# the token', '# stays']) {
      expect(text).toContain(comment);
    }
    expect(text).toContain('# issues on GitHub');
    expect(leftovers()).toEqual([]);
    // In use at once: Gitea lists it, GitHub no longer.
    expect((await listed('/api/gitea')).sort()).toEqual(['demo', 'other']);
    expect(await listed('/api/github')).toEqual([]);

    // A Gitea pull request without push is refused, as loading would disable the repo.
    const before = configText();
    const pr = await put({
      platform: 'gitea',
      issues_repo: 'org/demo',
      template: 'dev',
      deliver: 'pr',
    });
    expect(pr.status).toBe(400);
    expect((pr.json as RepoSourceRejected).problems).toEqual([
      'deliver: pr 要求 push: true：开 PR 要先把 Run 的分支推送到 Gitea，PR 合并后还要从 Gitea 拉取目标分支',
    ]);
    expect(configText()).toBe(before);
    // With push it is saved and in effect.
    const byPr = await put({
      platform: 'gitea',
      issues_repo: 'org/demo',
      template: 'dev',
      push: true,
      deliver: 'pr',
    });
    expect(byPr.status).toBe(200);
    expect((byPr.json as ConfigView).repoSources.demo).toMatchObject({
      source: 'gitea',
      settings: { push: true, deliver: 'pr' },
    });
    expect(parseYaml(configText()).gitea.repos.demo).toEqual({
      issues_repo: 'org/demo',
      template: 'dev',
      push: true,
      deliver: 'pr',
    });
    // watch_ci is taken: the Master reads Gitea's CI, so the entry is in effect with it.
    const watching = await put({
      platform: 'gitea',
      issues_repo: 'org/demo',
      template: 'dev',
      push: true,
      scout: { agent: 'scout', auto: false },
      watch_ci: true,
    });
    expect(watching.status).toBe(200);
    const watched = watching.json as ConfigView;
    expect(watched.repoSources.demo).toMatchObject({
      source: 'gitea',
      settings: { push: true, deliver: 'push', watch_ci: true },
    });
    expect(Object.keys(watched.errors).filter((key) => key.endsWith('.demo'))).toEqual([]);
    expect(
      Object.values(watched.warnings)
        .flat()
        .filter((w) => w.includes('demo')),
    ).toEqual([]);
    expect(parseYaml(configText()).gitea.repos.demo).toEqual({
      issues_repo: 'org/demo',
      template: 'dev',
      scout: { agent: 'scout', auto: false },
      push: true,
      watch_ci: true,
    });
    for (const comment of ['# mine', '# my Gitea', '# Codeberg', '# the token', '# stays']) {
      expect(configText()).toContain(comment);
    }
    // deliver: push and watch_ci: false are the defaults, and taken.
    const defaults = await put({
      platform: 'gitea',
      issues_repo: 'org/demo',
      template: 'dev',
      push: true,
      scout: { agent: 'scout', auto: false },
      deliver: 'push',
      watch_ci: false,
    });
    expect(defaults.status).toBe(200);
    expect(parseYaml(configText()).gitea.repos.demo).toMatchObject({
      deliver: 'push',
      watch_ci: false,
    });
    expect(before).not.toBe(configText());
  });

  it('refuses Gitea while config.yaml has no gitea section, leaving the file as it was', async () => {
    h = await harness({ agents: AGENTS, config: '# mine\n' });
    const before = configText();
    const res = await put({ platform: 'gitea', issues_repo: 'org/demo', template: 'dev' });
    expect(res.status).toBe(400);
    const problems = (res.json as RepoSourceRejected).problems;
    expect(problems.join('\n')).toContain('gitea.url');
    expect(configText()).toBe(before);
    expect(leftovers()).toEqual([]);
    expect((await call('GET', '/api/gitea')).json).toMatchObject({ enabled: false, host: null });
    // A body without issues_repo is refused as it is.
    const bare = await put({ platform: 'gitea', template: 'dev' });
    expect(bare.status).toBe(400);
    expect((bare.json as RepoSourceRejected).problems).toEqual([
      expect.stringMatching(/^issues_repo: /),
    ]);
  });

  it('refuses wrong settings with the problems, leaving config.yaml as it was', async () => {
    h = await harness({
      agents: AGENTS,
      config: '# mine\nbacklog:\n  repos: {}   # none yet\n',
    });
    const before = configText();
    const rejected = async (body: unknown) => {
      const res = await put(body);
      expect(res.status).toBe(400);
      const json = res.json as RepoSourceRejected;
      expect(json.error).toMatch(/^设置有问题，config\.yaml 没有改动：/);
      for (const problem of json.problems) expect(json.error).toContain(problem);
      return json.problems;
    };

    // What the loading rules find.
    expect(await rejected({ platform: 'backlog', template: 'nope' })).toEqual([
      '模板 nope 不存在或无效',
    ]);
    expect(
      await rejected({ platform: 'backlog', template: 'dev', scout: { agent: 'off' } }),
    ).toEqual(['侦察用的 Agent off 不存在或未启用']);
    expect(await rejected({ platform: 'github', template: 'dev', deliver: 'pr' })).toEqual([
      expect.stringMatching(/^deliver: pr 要求 push: true/),
    ]);
    // What the body may not be.
    expect(await rejected({ platform: 'gitlab', template: 'dev' })).toEqual([
      expect.stringMatching(/^issues_repo: /),
    ]);
    expect(await rejected({ platform: 'github', template: 'dev', remote: 'origin' })).toEqual([
      expect.stringMatching(/^\(body\): .*remote/),
    ]);
    // A local backlog repo has no platform CI to watch.
    expect(await rejected({ platform: 'backlog', template: 'dev', watch_ci: true })).toEqual([
      expect.stringMatching(/^\(body\): .*watch_ci/),
    ]);
    expect(await rejected({ platform: 'github', template: 'dev', watch_ci: 'yes' })).toEqual([
      expect.stringMatching(/^watch_ci: /),
    ]);
    expect(
      await rejected({ platform: 'backlog', template: 'dev', push: true, remote: '-x' }),
    ).toEqual(['remote: 远端名 "-x" 不合法：不能以 - 或 . 开头']);
    expect(await rejected({ platform: 'github', template: 'dev', reviewers: 2 })).toEqual([
      expect.stringMatching(/^\(body\): .*reviewers/),
    ]);
    expect(await rejected({ platform: 'github', template: 'dev', deliver: 'mr' })).toEqual([
      expect.stringMatching(/^deliver: /),
    ]);
    expect(await rejected({ platform: 'svn' })).toEqual([expect.stringMatching(/^platform: /)]);
    expect(await rejected('backlog')).toHaveLength(1);

    expect(configText()).toBe(before);
    expect(leftovers()).toEqual([]);
    expect(h.master.config.master.backlog?.repos).toEqual({});
  });

  it("saves a GitHub or GitLab repo's watch_ci, warning of it without push", async () => {
    h = await harness({
      agents: AGENTS,
      github: new FakeGitHub(),
      gitlab: new FakeGitLab('grp/demo'),
    });
    const settings = async () => {
      const { json } = (await call('GET', '/api/config')) as { json: ConfigView };
      const view = json.repoSources.demo;
      return { watchCi: view && view.source !== 'backlog' ? view.settings.watch_ci : undefined };
    };
    const warnings = async () =>
      ((await call('GET', '/api/config')).json as ConfigView).warnings['config.yaml'] ?? [];

    const github = await put({ platform: 'github', template: 'dev', push: true, watch_ci: true });
    expect(github.status).toBe(200);
    expect(parseYaml(configText()).github.repos.demo).toEqual({
      template: 'dev',
      push: true,
      watch_ci: true,
    });
    expect(await settings()).toEqual({ watchCi: true });
    expect(h.master.config.master.github?.repos.demo?.watch_ci).toBe(true);
    expect(await warnings()).toEqual([]);

    // Left out, it is left out of the file, and off.
    expect((await put({ platform: 'github', template: 'dev', push: true })).status).toBe(200);
    expect(parseYaml(configText()).github.repos.demo).toEqual({ template: 'dev', push: true });
    expect(await settings()).toEqual({ watchCi: false });

    // Without push it is saved all the same, with a warning that it does nothing.
    const gitlab = await put({
      platform: 'gitlab',
      issues_repo: 'grp/demo',
      template: 'dev',
      watch_ci: true,
    });
    expect(gitlab.status).toBe(200);
    expect(parseYaml(configText()).gitlab.repos.demo).toEqual({
      issues_repo: 'grp/demo',
      template: 'dev',
      watch_ci: true,
    });
    expect(await settings()).toEqual({ watchCi: true });
    expect(await warnings()).toEqual([
      expect.stringMatching(/^仓库 demo 开了 watch_ci，但没开 push: true/),
    ]);
  });

  it("saves a Gitea repo's watch_ci, keeping it on when the form sends it back", async () => {
    h = await harness({
      agents: AGENTS,
      config: `# mine
gitea:
  url: https://codeberg.org   # Codeberg
  repos:
    demo:
      issues_repo: me/demo
      template: dev
      push: true
      watch_ci: true   # read the CI
`,
    });
    const view = async () => (await call('GET', '/api/config')).json as ConfigView;
    // Written by hand, it loads with no problem, and is in effect.
    const loaded = await view();
    expect(loaded.repoSources.demo).toMatchObject({
      source: 'gitea',
      settings: { push: true, watch_ci: true },
    });
    expect(loaded.errors).toEqual({});
    expect(loaded.warnings).toEqual({});

    // What the dashboard's form sends for it keeps watch_ci on, and the comments.
    const sent = await put({
      platform: 'gitea',
      issues_repo: 'me/demo',
      template: 'dev',
      scout: null,
      push: true,
      watch_ci: true,
    });
    expect(sent.status).toBe(200);
    expect(parseYaml(configText()).gitea.repos.demo).toEqual({
      issues_repo: 'me/demo',
      template: 'dev',
      push: true,
      watch_ci: true,
    });
    expect(h.master.config.master.gitea?.repos.demo?.watch_ci).toBe(true);
    for (const comment of ['# mine', '# Codeberg', '# read the CI']) {
      expect(configText()).toContain(comment);
    }

    // Without push it is saved all the same, with a warning that it does nothing.
    expect(
      (
        await put({
          platform: 'gitea',
          issues_repo: 'me/demo',
          template: 'dev',
          watch_ci: true,
        })
      ).status,
    ).toBe(200);
    expect((await view()).warnings['config.yaml']).toEqual([
      expect.stringMatching(
        /^仓库 demo 开了 watch_ci，但没开 push: true：Master 只读 push: true 的仓库的目标分支在 Gitea 上的 CI/,
      ),
    ]);

    // Left out, it is left out of the file, and off.
    expect(
      (await put({ platform: 'gitea', issues_repo: 'me/demo', template: 'dev', push: true }))
        .status,
    ).toBe(200);
    expect(parseYaml(configText()).gitea.repos.demo).toEqual({
      issues_repo: 'me/demo',
      template: 'dev',
      push: true,
    });
    expect(h.master.config.master.gitea?.repos.demo?.watch_ci).toBe(false);
  });

  it("saves a local backlog repo's push and remote, refusing a remote its clone lacks", async () => {
    const repoDir = initRepo();
    const bare = tmpDir('ares1-remote-');
    git(bare, 'init', '-q', '--bare', '-b', 'main');
    git(repoDir, 'remote', 'add', 'upstream', bare);
    const t = await harness({ agents: AGENTS, repoDir });
    h = t;
    // The remotes of the repo registered after the Master started.
    await t.master.repoWorkflows.refresh();
    const defaults = {
      template: 'dev',
      scout: null,
      auto_accept: { max_risk: 'none', max_size: 'L', max_per_day: null },
      auto_merge: false,
      max_run_attempts: 3,
      daily_budget_usd: null,
    };
    // The config.yaml written on first start, with its comments.
    const comments = () =>
      configText()
        .split('\n')
        .filter((line) => line.trimStart().startsWith('#'));
    const commented = comments();
    expect(commented.length).toBeGreaterThan(10);

    const saved = await put({
      platform: 'backlog',
      template: 'dev',
      push: true,
      remote: 'upstream',
    });
    expect(saved.status).toBe(200);
    const view = saved.json as ConfigView;
    expect(view.repoSources).toEqual({
      demo: { source: 'backlog', settings: { ...defaults, push: true, remote: 'upstream' } },
    });
    expect(Object.keys(view.errors)).not.toContain(backlogConfigKey('demo'));
    expect(parseYaml(configText()).backlog.repos.demo).toEqual({
      template: 'dev',
      push: true,
      remote: 'upstream',
    });
    expect(comments()).toEqual(commented);
    expect(t.master.config.master.backlog?.repos.demo).toMatchObject({
      push: true,
      remote: 'upstream',
    });
    expect(((await call('GET', '/api/config')).json as ConfigView).repoSources).toEqual(
      view.repoSources,
    );
    // Put in use at once: the next round pushes the target branch to the remote named.
    await t.master.backlog.poll();
    const head = git(t.repoDir, 'rev-parse', 'main');
    expect(git(bare, 'rev-parse', 'refs/heads/main')).toBe(head);
    const status = (await call('GET', '/api/backlog')).json as BacklogStatus;
    expect(status.repos).toEqual([
      expect.objectContaining({
        name: 'demo',
        push: true,
        remote: 'upstream',
        remoteSync: {
          lastPull: { at: expect.any(String), commit: null },
          lastPush: { at: expect.any(String), commit: head },
          diverged: null,
          error: null,
        },
      }),
    ]);

    // A remote the clone does not have, as config.yaml's loading tells it; a name git would not
    // take, as the body's. config.yaml stays as it was.
    const before = configText();
    const missing = await put({ platform: 'backlog', template: 'dev', push: true });
    expect(missing.status).toBe(400);
    expect((missing.json as RepoSourceRejected).problems).toEqual([
      `push: true 要推送到远端 origin 并从它拉取，但 ${t.repo.path} 的 git 仓库没有这个远端（它现有的远端：upstream）。用 git remote add origin <地址> 加上它，或者把 remote 改成已有的远端名`,
    ]);
    const invalid = await put({
      platform: 'backlog',
      template: 'dev',
      push: true,
      remote: 'up/stream',
    });
    expect(invalid.status).toBe(400);
    expect((invalid.json as RepoSourceRejected).problems).toEqual([
      'remote: 远端名 "up/stream" 不合法：只能包含英文字母、数字和 . _ -',
    ]);
    expect(configText()).toBe(before);
    expect(leftovers()).toEqual([]);
    expect(t.master.config.master.backlog?.repos.demo).toMatchObject({ remote: 'upstream' });

    // Without push no remote is checked, and the one named is kept.
    const off = await put({ platform: 'backlog', template: 'dev', remote: 'gone' });
    expect(off.status).toBe(200);
    expect((off.json as ConfigView).repoSources).toEqual({
      demo: { source: 'backlog', settings: { ...defaults, push: false, remote: 'gone' } },
    });
    expect(parseYaml(configText()).backlog.repos.demo).toEqual({ template: 'dev', remote: 'gone' });
  });

  it('refuses to touch a config.yaml that does not load, and a repo not registered', async () => {
    h = await harness({ agents: AGENTS });
    expect(
      (await put({ platform: 'backlog', template: 'dev' }, 'nowhere')).json as { error: string },
    ).toEqual({ error: expect.stringContaining('nowhere') });
    expect((await put({ platform: 'none' }, 'nowhere')).status).toBe(404);

    const broken = 'port: [\n';
    writeFile(join(h.home, 'config.yaml'), broken);
    expect(h.master.configWatcher.reload()).toBe(false);
    const res = await put({ platform: 'backlog', template: 'dev' });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/^配置现在加载不了，改好之后才能在看板上设置需求来源：/);
    expect(configText()).toBe(broken);
    expect(leftovers()).toEqual([]);
  });

  it('tells the problems in English', async () => {
    h = await harness({ agents: AGENTS, config: 'language: en\n' });
    // After the Master took config.yaml's language.
    setLang('en');
    const missing = await put({ platform: 'backlog', template: 'nope' });
    expect(missing).toMatchObject({
      status: 400,
      json: {
        error:
          'The settings have problems; config.yaml was left as it was: Template nope does not exist or is invalid',
        problems: ['Template nope does not exist or is invalid'],
      },
    });
    const invalid = await put({ platform: 'backlog', template: 'dev', push: true, remote: '-x' });
    expect(invalid.status).toBe(400);
    expect((invalid.json as RepoSourceRejected).problems).toEqual([
      'remote: "-x" is not a valid remote name: it may not start with - or .',
    ]);
    // The repo's remotes read: it has none.
    await h.master.repoWorkflows.refresh();
    const pushed = await put({ platform: 'backlog', template: 'dev', push: true });
    expect(pushed.status).toBe(400);
    expect((pushed.json as RepoSourceRejected).problems).toEqual([
      `push: true pushes to and pulls from the remote origin, but the git repo at ${h.repo.path} has no such remote (it has no remote yet). Add it with git remote add origin <url>, or set remote to one it has`,
    ]);

    writeFile(join(h.home, 'config.yaml'), 'language: en\nport: abc\n');
    expect(h.master.configWatcher.reload()).toBe(false);
    const conflict = await put({ platform: 'backlog', template: 'dev' });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toMatch(/^The configuration does not load as it is now/);
    expect(JSON.stringify([missing.json, invalid.json, pushed.json, conflict.json])).not.toMatch(
      /[一-鿿]/,
    );
  });
});

describe('requests a web page could send (Host, Origin, Content-Type)', () => {
  const CONFIG = `
backlog:
  repos:
    demo:
      template: dev
`;
  const REQUIREMENT = { repo: 'demo', title: '导出 CSV', what: '在 Run 列表页加导出按钮' };

  /** A request through the app, with the headers given and no others. */
  async function send(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{ status: number; json: { error?: string } | null }> {
    const res = await (h as Harness).master.app.request(path, { method, headers, body });
    const text = await res.text();
    const isJson = res.headers.get('content-type')?.includes('application/json');
    return { status: res.status, json: isJson && text ? JSON.parse(text) : null };
  }

  /** A real HTTP request to the listening Master, with the headers given (Host included). */
  function http(
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const counts = () => ({
    proposals: (h as Harness).master.store.listProposals().length,
    runs: (h as Harness).master.store.listRuns().length,
  });

  it('tells loopback hosts and origins from others', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:4870',
      'localhost',
      'LocalHost:4871',
      '[::1]',
      '[::1]:4870',
    ]) {
      expect(isLoopbackHostHeader(host), host).toBe(true);
    }
    for (const host of [
      '',
      'evil.example',
      'evil.example:4870',
      'localhost.evil.example',
      '127.0.0.1.nip.io:4870',
      'evil.example@127.0.0.1',
      '127.0.0.1:abc',
      '127.0.0.2',
      '0.0.0.0',
      '[::2]:4870',
      'localhost/',
    ]) {
      expect(isLoopbackHostHeader(host), host).toBe(false);
    }
    for (const origin of [
      'http://127.0.0.1:4870',
      'http://localhost:4871',
      'http://[::1]:4870',
      'http://localhost',
    ]) {
      expect(isLoopbackOrigin(origin), origin).toBe(true);
    }
    for (const origin of [
      'null',
      'https://evil.example',
      'http://evil.example:4870',
      'https://127.0.0.1:4870',
      'file://',
      'http://127.0.0.1:4870/',
      'http://localhost.evil.example',
    ]) {
      expect(isLoopbackOrigin(origin), origin).toBe(false);
    }
    // The dashboard opened from elsewhere: its page is at the address the request names, behind a
    // TLS proxy in https while the request reaching the Master is http.
    for (const [origin, host] of [
      ['http://100.64.0.1:4870', '100.64.0.1:4870'],
      ['https://ares.example.com', 'ares.example.com'],
      ['https://ares.example.com', 'Ares.Example.com:443'],
      ['https://ares.example.com:8443', 'ares.example.com:8443'],
      ['http://[fd7a:115c::1]:4870', '[fd7a:115c::1]:4870'],
    ]) {
      expect(isSameOrigin(origin as string, host as string), origin).toBe(true);
    }
    for (const [origin, host] of [
      ['https://evil.example', 'ares.example.com'],
      ['http://ares.example.com:4870', 'ares.example.com:4871'],
      ['http://ares.example.com', 'evil.example@ares.example.com'],
      ['http://ares.example.com/', 'ares.example.com'],
      ['http://Ares.example.com', 'ares.example.com'],
      ['null', 'ares.example.com'],
      ['file://', 'ares.example.com'],
      ['ftp://ares.example.com', 'ares.example.com'],
      ['http://ares.example.com', ''],
    ]) {
      expect(isSameOrigin(origin as string, host as string), `${origin} ${host}`).toBe(false);
    }
  });

  it('refuses a write from another site, keeping nothing of it', async () => {
    h = await harness({ config: CONFIG });
    const json = { 'content-type': 'application/json' };
    const before = counts();
    const res = await send(
      'POST',
      '/api/proposals',
      { ...json, origin: 'https://evil.example' },
      JSON.stringify(REQUIREMENT),
    );
    expect(res).toEqual({
      status: 403,
      json: {
        error: '拒绝跨站请求：来源 https://evil.example 不是本机的页面，也不是 Master 的看板',
      },
    });
    // A write with no body, and a sandboxed page's origin, are refused all the same.
    const run = h.run();
    expect(
      (await send('POST', `/api/runs/${run.id}/cancel`, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect(
      (await send('PUT', '/api/working', { ...json, origin: 'null' }, '{"on":false}')).status,
    ).toBe(403);
    expect(counts()).toEqual({ proposals: before.proposals, runs: before.runs + 1 });
    expect(h.master.store.getRun(run.id).status).not.toBe('cancelled');
    expect(h.master.store.working).toBe(true);
    expect(h.master.store.listGlobalEventsOfType('proposal.created')).toEqual([]);
    // Reading carries no Origin check: the browser keeps another site from reading the answer.
    expect((await send('GET', '/api/runs', { origin: 'https://evil.example' })).status).toBe(200);
  });

  it('refuses a body that is not JSON', async () => {
    h = await harness({ config: CONFIG });
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
      const headers: Record<string, string> = type ? { 'content-type': type } : {};
      expect(await send('POST', '/api/proposals', headers, JSON.stringify(REQUIREMENT))).toEqual({
        status: 415,
        json: { error: '请求体要用 JSON：Content-Type 必须是 application/json' },
      });
    }
    expect(counts()).toEqual({ proposals: 0, runs: 0 });
    // JSON with its charset is JSON.
    const kept = await send(
      'POST',
      '/api/proposals',
      { 'content-type': 'Application/JSON; charset=utf-8' },
      JSON.stringify({ ...REQUIREMENT, start: false }),
    );
    expect(kept.status).toBe(201);
    // A write without a body needs no Content-Type.
    const run = h.run();
    expect((await send('POST', `/api/runs/${run.id}/cancel`, {})).status).toBe(200);
    expect(h.master.store.getRun(run.id).status).toBe('cancelled');
  });

  it('refuses a Host that is not this machine, reads included', async () => {
    h = await harness({ config: CONFIG });
    for (const path of ['/api/runs', '/api/health', '/api/stream', '/']) {
      expect(await send('GET', path, { host: 'evil.example:4870' }), path).toEqual({
        status: 403,
        json: {
          error:
            '拒绝请求：Host 头 evil.example:4870 不是本机地址，从本机直接访问时只接受 127.0.0.1、localhost 或 [::1]',
        },
      });
    }
    expect(
      (
        await send(
          'POST',
          '/api/proposals',
          { host: 'evil.example:4870', 'content-type': 'application/json' },
          JSON.stringify(REQUIREMENT),
        )
      ).status,
    ).toBe(403);
    expect(counts()).toEqual({ proposals: 0, runs: 0 });
    for (const host of ['127.0.0.1:4870', 'localhost:4871', '[::1]:4870']) {
      expect((await send('GET', '/api/runs', { host })).status, host).toBe(200);
    }
  });

  it('lets the dashboard, its dev server and curl in', async () => {
    h = await harness({ config: CONFIG });
    const json = { 'content-type': 'application/json' };
    // The dashboard served by the Master, and by its dev server: the proxy keeps their Host.
    const pages = [
      { host: '127.0.0.1:4870', origin: 'http://127.0.0.1:4870' },
      { host: 'localhost:4871', origin: 'http://localhost:4871' },
    ];
    for (const page of pages) {
      const written = await send(
        'POST',
        '/api/proposals',
        { ...json, ...page },
        JSON.stringify({ ...REQUIREMENT, start: false }),
      );
      expect(written.status, page.origin).toBe(201);
    }
    // curl and scripts send no Origin.
    expect(
      (await send('POST', '/api/proposals', json, JSON.stringify({ ...REQUIREMENT, start: false })))
        .status,
    ).toBe(201);
    expect(counts()).toEqual({ proposals: 3, runs: 0 });
    expect((await send('GET', '/api/health', {})).status).toBe(200);
  });

  it('applies over real HTTP, where every write has a body stream', async () => {
    h = await harness({ config: CONFIG });
    await h.master.listen(0);
    const port = h.master.port;
    // The health check of scripts/keepalive.sh and scripts/self-upgrade.sh.
    const health = await http(port, 'GET', '/api/health', {});
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toMatchObject({ ok: true });
    expect((await http(port, 'GET', '/api/runs', { host: 'evil.example:4870' })).status).toBe(403);
    // curl -X POST with no data: no body, so no Content-Type needed.
    const run = h.run();
    const cancelled = await http(port, 'POST', `/api/runs/${run.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    // The dashboard's fetch of a write with no body sends Content-Length: 0.
    const fetched = await http(port, 'POST', '/api/backlog/poll', {
      origin: `http://127.0.0.1:${port}`,
      'content-length': '0',
    });
    expect(fetched.status).toBe(200);
    const plain = await http(
      port,
      'POST',
      '/api/proposals',
      { 'content-type': 'text/plain' },
      JSON.stringify(REQUIREMENT),
    );
    expect(plain.status).toBe(415);
    const chunked = await http(
      port,
      'POST',
      '/api/proposals',
      { 'transfer-encoding': 'chunked' },
      JSON.stringify(REQUIREMENT),
    );
    expect(chunked.status).toBe(415);
    const foreign = await http(
      port,
      'POST',
      '/api/proposals',
      { 'content-type': 'application/json', origin: 'https://evil.example' },
      JSON.stringify(REQUIREMENT),
    );
    expect(foreign.status).toBe(403);
    expect(counts()).toEqual({ proposals: 0, runs: 1 });
    const written = await http(
      port,
      'POST',
      '/api/proposals',
      { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      JSON.stringify({ ...REQUIREMENT, start: false }),
    );
    expect(written.status).toBe(201);
  });

  it('answers in English', async () => {
    h = await harness({ config: `language: en\n${CONFIG}` });
    const refused = [
      await send('GET', '/api/runs', { host: 'evil.example' }),
      await send(
        'POST',
        '/api/proposals',
        { 'content-type': 'application/json', origin: 'https://evil.example' },
        JSON.stringify(REQUIREMENT),
      ),
      await send('POST', '/api/proposals', { 'content-type': 'text/plain' }, '{}'),
    ];
    expect(refused.map((r) => [r.status, r.json?.error])).toEqual([
      [
        403,
        'Request refused: the Host header evil.example is not this machine; straight from this machine, only 127.0.0.1, localhost or [::1] are accepted',
      ],
      [
        403,
        "Cross-site request refused: the origin https://evil.example is neither a page on this machine nor the Master's dashboard",
      ],
      [415, 'The request body must be JSON: Content-Type must be application/json'],
    ]);
    expect(JSON.stringify(refused)).not.toMatch(/[一-鿿]/);
  });
});

describe('logging in to the API from elsewhere than this machine', () => {
  /** An address of the documentation range: a remote client. */
  const REMOTE = '203.0.113.5';
  const CJK = /[　-〿一-鿿＀-￯]/;

  /** Every response body and Set-Cookie header the tests got, to look for the token in. */
  const seen: string[] = [];
  afterEach(() => {
    seen.length = 0;
  });

  interface Sent {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    /** The peer address of the connection; default a remote one. */
    from?: string;
  }

  /**
   * A request of the API as though over a connection from `sent.from`. `target` is a path, or a
   * whole URL for another Host or scheme.
   */
  async function send(target: string, sent: Sent = {}) {
    const headers: Record<string, string> = { ...sent.headers };
    if (sent.body !== undefined) headers['content-type'] = 'application/json';
    const res = await (h as Harness).master.app.request(
      target,
      {
        method: sent.method ?? 'GET',
        headers,
        body: sent.body === undefined ? undefined : JSON.stringify(sent.body),
      },
      { incoming: { socket: { remoteAddress: sent.from ?? REMOTE } } },
    );
    const text = await res.text();
    const cookie = res.headers.get('set-cookie');
    seen.push(text, cookie ?? '');
    const isJson = res.headers.get('content-type')?.includes('application/json');
    return {
      status: res.status,
      headers: res.headers,
      cookie,
      json: isJson && text ? JSON.parse(text) : null,
      text,
    };
  }

  /** The `name=value` of a Set-Cookie header, to send back as a Cookie header. */
  const cookieOf = (setCookie: string | null) => ({
    cookie: (setCookie ?? '').split(';')[0] ?? '',
  });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  const token = () => ensureApiToken(homePaths((h as Harness).home)).token;
  const loginEvents = () => (h as Harness).master.store.listGlobalEventsOfType('api.login_failed');

  async function login(value: string, sent: Sent = {}) {
    return send('/api/session', { method: 'POST', body: { token: value }, ...sent });
  }

  it('asks a remote request of the API for a login, and serves the dashboard to it', async () => {
    const web = tmpDir('ares1-web-');
    writeFile(join(web, 'index.html'), '<div id="root"></div>');
    h = await harness({ webDir: web });
    token();

    for (const path of ['/api/runs', '/api/stream', '/api/config', '/api/nope', '/api']) {
      const res = await send(path);
      expect(res.status, path).toBe(401);
      expect(res.json, path).toEqual({
        error: '需要登录：在看板输入访问令牌，或在请求里带上 Authorization: Bearer <令牌>',
        login: true,
        reason: 'login',
      });
    }
    expect(
      (await send('/api/repos', { method: 'POST', body: { name: 'x', path: '/x' } })).status,
    ).toBe(401);
    // The dashboard's files need no login: it shows its login page itself.
    for (const path of ['/', '/runs/abc']) {
      const page = await send(path);
      expect(page.status, path).toBe(200);
      expect(page.text, path).toContain('root');
    }
    expect(await send('/api/session')).toMatchObject({
      status: 200,
      json: { local: false, loggedIn: false } satisfies SessionView,
    });

    // From this machine, as ever.
    const runs = await send('/api/runs', { from: '127.0.0.1' });
    expect(runs.status).toBe(200);
    expect(runs.json).toEqual([]);
    expect((await send('/api/runs', { from: '::1' })).status).toBe(200);
    expect((await send('/api/runs', { from: '::ffff:127.0.0.1' })).status).toBe(200);
    expect((await send('http://127.0.0.1:4870/api/runs', { from: '127.0.0.1' })).status).toBe(200);
    expect(await send('/api/session', { from: '127.0.0.1' })).toMatchObject({
      status: 200,
      json: { local: true, loggedIn: false } satisfies SessionView,
    });
    // A proxy on this machine forwards for others, under the name it was reached by too; a name
    // other than the loopback's straight from this machine is no page of it (DNS rebinding), and
    // is refused before any login.
    for (const headers of [
      { 'x-forwarded-for': '198.51.100.7' },
      { forwarded: 'for=198.51.100.7' },
      { 'x-real-ip': '198.51.100.7' },
      { host: 'ares.example.com', 'x-forwarded-for': '198.51.100.7' },
    ] as Record<string, string>[]) {
      expect((await send('/api/runs', { from: '127.0.0.1', headers })).status).toBe(401);
    }
    expect((await send('http://evil.example/api/runs', { from: '127.0.0.1' })).status).toBe(403);
    expect((await send('http://evil.example:4870/api/stream', { from: '127.0.0.1' })).status).toBe(
      403,
    );
    // From elsewhere, the request names the Master by whatever address reached it.
    expect((await send('http://100.64.0.1:4870/api/runs')).status).toBe(401);
    // Nothing counted against anybody: no token was given.
    expect(loginEvents()).toEqual([]);
  });

  it('tells how to make a token while there is none', async () => {
    h = await harness();
    const paths = homePaths(h.home);
    expect(readApiToken(paths)).toBeNull();
    const noToken =
      '还没有访问令牌：请配置 config.yaml 的 listen，或在本机调用 POST /api/session/rotate 生成令牌';
    expect((await send('/api/runs')).json).toEqual({
      error: noToken,
      login: true,
      reason: 'no_token',
    });
    const wrong = await login('x'.repeat(43));
    expect(wrong.status).toBe(401);
    expect(wrong.json).toEqual({ error: noToken, login: true, reason: 'no_token' });
    expect(wrong.cookie).toBeNull();
    expect((await send('/api/runs', { headers: bearer('x'.repeat(43)) })).status).toBe(429);
    // Still none: nothing but rotate makes one before config.yaml's listen does.
    expect(readApiToken(paths)).toBeNull();
  });

  it('logs in with the token for a session cookie, and out again', async () => {
    h = await harness();
    const value = token();

    const res = await login(value);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    const setCookie = res.cookie ?? '';
    expect(setCookie).toMatch(/^ares1_session=[A-Za-z0-9_-]{43}; /);
    const attributes = setCookie.split('; ').slice(1);
    expect(attributes).toEqual(
      expect.arrayContaining(['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=2592000']),
    );
    expect(attributes).not.toContain('Secure');

    const headers = cookieOf(setCookie);
    const runs = await send('/api/runs', { headers });
    expect(runs.status).toBe(200);
    expect(runs.json).toEqual([]);
    const stream = await (h as Harness).master.app.request(
      '/api/stream',
      { headers },
      { incoming: { socket: { remoteAddress: REMOTE } } },
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();
    expect((await send('/api/session', { headers })).json).toEqual({
      local: false,
      loggedIn: true,
    } satisfies SessionView);
    // Another source address with the same cookie: the cookie is the login.
    expect((await send('/api/runs', { headers, from: '198.51.100.9' })).status).toBe(200);
    // A made-up session id is no login.
    expect(
      (await send('/api/runs', { headers: { cookie: `ares1_session=${'a'.repeat(43)}` } })).status,
    ).toBe(401);

    const out = await send('/api/session', { method: 'DELETE', headers });
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ ok: true });
    expect(out.cookie).toMatch(/^ares1_session=; /);
    expect(out.cookie).toContain('Max-Age=0');
    expect((await send('/api/runs', { headers })).status).toBe(401);
    expect((await send('/api/session', { headers })).json).toEqual({
      local: false,
      loggedIn: false,
    });

    expect(seen.join('\n')).not.toContain(value);
    expect(JSON.stringify(h.master.store.listGlobalEvents())).not.toContain(value);
  });

  it('marks the cookie Secure when the browser came over https', async () => {
    h = await harness();
    const value = token();
    const proxied = await login(value, {
      from: '127.0.0.1',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': REMOTE },
    });
    expect(proxied.status).toBe(200);
    expect(proxied.cookie?.split('; ')).toContain('Secure');
    const direct = await send('https://ares1.example/api/session', {
      method: 'POST',
      body: { token: value },
    });
    expect(direct.status).toBe(200);
    expect(direct.cookie?.split('; ')).toContain('Secure');
    expect((await login(value, { headers: { 'x-forwarded-proto': 'http' } })).cookie).not.toContain(
      'Secure',
    );
  });

  it('takes the token as a bearer token, and counts a wrong one', async () => {
    // A clock that stands still: the lockout's wait comes out whole.
    const clock = Date.parse('2026-12-01T00:00:00Z');
    h = await harness({ master: { now: () => clock } });
    const value = token();
    const ok = await send('/api/runs', { headers: bearer(value) });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual([]);
    expect((await send('/api/session', { headers: bearer(value) })).json).toEqual({
      local: false,
      loggedIn: true,
    });

    const wrong = await send('/api/runs', { headers: bearer(`${value}x`) });
    expect(wrong.status).toBe(401);
    expect(wrong.json).toEqual({ error: '访问令牌不对', login: true, reason: 'wrong_token' });
    expect(loginEvents().map((e) => e.data)).toEqual([{ address: REMOTE, failures: 1 }]);
    // Locked out for a while, even with the right token now.
    const locked = await send('/api/runs', { headers: bearer(value) });
    expect(locked.status).toBe(429);
    expect(locked.json).toEqual({ error: '访问令牌输错太多次，请 1 秒后再试', retryAfterMs: 1000 });
    expect(locked.headers.get('retry-after')).toBe('1');
    // Another scheme is no token: no login, nothing counted.
    expect(
      (await send('/api/runs', { headers: { authorization: 'Basic eDp5' }, from: '198.51.100.9' }))
        .status,
    ).toBe(401);
    expect(loginEvents()).toHaveLength(1);

    expect(seen.join('\n')).not.toContain(value);
    expect(JSON.stringify(h.master.store.listGlobalEvents())).not.toContain(value);
  });

  it('locks a source address out for longer after each wrong token', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    h = await harness({ master: { now: () => clock } });
    const value = token();

    expect((await login('wrong')).status).toBe(401);
    expect(loginEvents().map((e) => e.data)).toEqual([{ address: REMOTE, failures: 1 }]);
    const locked = await login(value);
    expect(locked.status).toBe(429);
    expect(locked.json).toEqual({ error: '访问令牌输错太多次，请 1 秒后再试', retryAfterMs: 1000 });
    expect(locked.headers.get('retry-after')).toBe('1');
    expect(locked.cookie).toBeNull();
    // A lockout is no failure of its own.
    expect(loginEvents()).toHaveLength(1);
    // Another address is not locked out.
    expect((await login(value, { from: '198.51.100.9' })).status).toBe(200);

    clock += 1000;
    expect((await login('wrong')).status).toBe(401);
    expect((await login(value)).json).toMatchObject({ retryAfterMs: 2000 });
    clock += 2000;
    // A wrong bearer token counts as a wrong login.
    expect((await send('/api/runs', { headers: bearer('wrong') })).status).toBe(401);
    const longer = await send('/api/runs', { headers: bearer(value) });
    expect(longer.status).toBe(429);
    expect(longer.json).toMatchObject({ retryAfterMs: 4000 });
    expect(longer.headers.get('retry-after')).toBe('4');
    // Counted each time, recorded at the first of the streak only so far.
    expect(loginEvents().map((e) => e.data)).toEqual([{ address: REMOTE, failures: 1 }]);
    expect(loginEvents().every((e) => e.runId === null)).toBe(true);

    // Through a proxy on this machine, by the address it forwards for.
    const proxied = { from: '127.0.0.1', headers: { 'x-forwarded-for': REMOTE } };
    expect((await login(value, proxied)).status).toBe(429);

    clock += 4000;
    expect((await login(value)).status).toBe(200);
    // The right token forgives the failures: the next wrong one is the first again.
    expect((await login('wrong')).status).toBe(401);
    expect(loginEvents().at(-1)?.data).toEqual({ address: REMOTE, failures: 1 });
    expect(seen.join('\n')).not.toContain(value);
    expect(JSON.stringify(h.master.store.listGlobalEvents())).not.toContain(value);
  });

  it('checks the login body without sending what it holds back', async () => {
    h = await harness();
    token();
    const secret = 'hunter2-not-a-token';
    for (const body of [
      {},
      { token: 42 },
      { token: 'x'.repeat(1025) },
      { token: 'x', [secret]: secret },
      [secret],
    ]) {
      const res = await send('/api/session', { method: 'POST', body });
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(res.json).toEqual({
        error: '请求体应为 {"token": "访问令牌"}，令牌是不超过 1024 个字符的字符串',
      });
    }
    expect(seen.join('\n')).not.toContain(secret);
    expect(loginEvents()).toEqual([]);
  });

  it('answers whether the Master runs to all, and what it runs to this machine and logins', async () => {
    h = await harness();
    const value = token();
    expect(await send('/api/health')).toMatchObject({ status: 200, json: { ok: true } });
    expect((await send('/api/health')).json).toEqual({ ok: true });
    const local = (await send('/api/health', { from: '127.0.0.1' })).json as HealthView;
    expect(local).toMatchObject({ ok: true, working: true, activeRuns: [] });
    expect(local).toHaveProperty('version');

    const { cookie } = await login(value);
    expect((await send('/api/health', { headers: cookieOf(cookie) })).json).toEqual(local);
    expect((await send('/api/health', { headers: bearer(value) })).json).toEqual(local);
    // A wrong bearer token is no login here rather than a failure: the brief answer, nothing
    // counted or recorded, and no lockout after.
    for (let i = 0; i < 3; i++) {
      const brief = await send('/api/health', { headers: bearer('wrong') });
      expect(brief.status).toBe(200);
      expect(brief.json).toEqual({ ok: true });
    }
    expect(await send('/api/session', { headers: bearer('wrong') })).toMatchObject({
      status: 200,
      json: { local: false, loggedIn: false } satisfies SessionView,
    });
    const out = await send('/api/session', { method: 'DELETE', headers: bearer('wrong') });
    expect(out).toMatchObject({ status: 200, json: { ok: true } });
    expect(loginEvents()).toEqual([]);
    expect((await send('/api/runs', { headers: bearer(value) })).status).toBe(200);
  });

  it('answers the health check of an address locked out after wrong tokens', async () => {
    // A clock that stands still: the lockout's wait comes out whole.
    const clock = Date.parse('2026-12-01T00:00:00Z');
    h = await harness({ master: { now: () => clock } });
    const value = token();
    expect((await send('/api/runs', { headers: bearer('wrong') })).status).toBe(401);
    expect((await send('/api/runs', { headers: bearer(value) })).status).toBe(429);
    expect(loginEvents()).toHaveLength(1);
    // Locked out, yet the health check and the session answer, whatever token comes with them.
    for (const headers of [{}, bearer('wrong'), bearer(value)]) {
      const health = await send('/api/health', { headers });
      expect(health.status).toBe(200);
      expect(health.json).toMatchObject({ ok: true });
      expect((await send('/api/session', { headers })).status).toBe(200);
    }
    // A wrong one there added nothing to the lockout: still the 1 s of the first failure.
    expect((await send('/api/runs', { headers: bearer(value) })).json).toMatchObject({
      retryAfterMs: 1000,
    });
    expect(loginEvents()).toHaveLength(1);
  });

  it('records the first wrong token of a streak and the one a human is told of', async () => {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    h = await harness({ master: { now: () => clock } });
    const value = token();
    const other = '198.51.100.9';
    for (let i = 0; i < 8; i++) {
      // Each one waited out, then wrong again: at login, or as a bearer token.
      const wrong =
        i % 2 === 0 ? await login('wrong') : await send('/api/runs', { headers: bearer('wrong') });
      expect(wrong.status).toBe(401);
      clock += 15 * 60_000;
    }
    expect((await login('wrong', { from: other })).status).toBe(401);
    expect(loginEvents().map((e) => e.data)).toEqual([
      { address: REMOTE, failures: 1 },
      { address: REMOTE, failures: 5 },
      { address: other, failures: 1 },
    ]);
    // A login that succeeds starts a new streak, recorded from its first again.
    expect((await login(value)).status).toBe(200);
    expect((await login('wrong')).status).toBe(401);
    expect(loginEvents().at(-1)?.data).toEqual({ address: REMOTE, failures: 1 });
    expect(loginEvents()).toHaveLength(4);
  });

  it('takes a token written into its file by hand at once, and the old one no more', async () => {
    h = await harness();
    const paths = homePaths(h.home);
    const old = token();
    expect((await send('/api/runs', { headers: bearer(old) })).status).toBe(200);
    const fresh = 'F'.repeat(43);
    writeFile(apiTokenFile(paths), `${fresh}\n`);
    expect((await send('/api/runs', { headers: bearer(fresh) })).status).toBe(200);
    expect((await login(fresh, { from: '198.51.100.9' })).status).toBe(200);
    const stale = await send('/api/runs', { headers: bearer(old), from: '198.51.100.10' });
    expect(stale.status).toBe(401);
    expect(stale.json).toMatchObject({ reason: 'wrong_token' });
    // Emptied by hand: no token at all.
    writeFile(apiTokenFile(paths), '');
    expect((await send('/api/runs', { from: '198.51.100.11' })).json).toMatchObject({
      reason: 'no_token',
    });
  });

  it('tells where the Master listens and where the token is kept, never the token', async () => {
    h = await harness();
    const paths = homePaths(h.home);
    const port = h.master.config.master.port;

    // From this machine, before the Master listens and before any token: config.yaml's address.
    const before = await send('/api/access', { from: '127.0.0.1' });
    expect(before.status).toBe(200);
    expect(before.json).toEqual({
      listen: '127.0.0.1',
      port,
      remote: false,
      tokenRequired: true,
      tokenFile: apiTokenFile(paths),
      tokenExists: false,
      local: true,
    } satisfies AccessView);

    // From elsewhere: a login first, like the rest of the API.
    expect(await send('/api/access')).toMatchObject({
      status: 401,
      json: { login: true, reason: 'no_token' },
    });
    const value = token();
    expect(await send('/api/access')).toMatchObject({
      status: 401,
      json: { login: true, reason: 'login' },
    });
    const { cookie } = await login(value);
    const headers = cookieOf(cookie);
    const remote = await send('/api/access', { headers });
    expect(remote.status).toBe(200);
    expect(remote.json).toEqual({
      ...before.json,
      tokenExists: true,
      local: false,
    } satisfies AccessView);
    expect((await send('/api/access', { headers: bearer(value) })).json).toMatchObject({
      local: false,
    });
    // Through a proxy on this machine: not this machine's own, so offered no new token.
    const proxied = await send('http://localhost/api/access', {
      from: '127.0.0.1',
      headers: { ...headers, 'x-forwarded-for': REMOTE },
    });
    expect(proxied.json).toMatchObject({ local: false, tokenExists: true });

    // A token file holding no valid token counts as none.
    writeFile(apiTokenFile(paths), 'short\n');
    expect((await send('/api/access', { from: '127.0.0.1' })).json).toMatchObject({
      tokenExists: false,
    });
    writeFile(apiTokenFile(paths), `${value}\n`);

    // Once the token is replaced, the old session gets a 401 here too; this machine sees it still.
    expect((await send('/api/session/rotate', { method: 'POST', from: '127.0.0.1' })).status).toBe(
      200,
    );
    expect(await send('/api/access', { headers })).toMatchObject({
      status: 401,
      json: { login: true, reason: 'login' },
    });
    expect((await send('/api/access', { from: '127.0.0.1' })).json).toMatchObject({
      tokenExists: true,
      local: true,
    });

    const fresh = readApiToken(paths) ?? '';
    const all = seen.join('\n');
    for (const secret of [value, fresh]) expect(all).not.toContain(secret);
  });

  it('tells the listen of config.yaml until the Master listens, then where it does', async () => {
    h = await harness({ config: 'listen: 0.0.0.0\n' });
    expect((await send('/api/access', { from: '127.0.0.1' })).json).toMatchObject({
      listen: '0.0.0.0',
      port: h.master.config.master.port,
      remote: true,
    });
    // The CLI's --listen wins over config.yaml's.
    await h.master.listen(0, '127.0.0.1');
    expect((await send('/api/access', { from: '127.0.0.1' })).json).toMatchObject({
      listen: '127.0.0.1',
      port: h.master.port,
      remote: false,
    });
  });

  it('replaces the token from this machine only, ending every login', async () => {
    h = await harness();
    const paths = homePaths(h.home);
    const old = token();
    const { cookie } = await login(old);
    const headers = cookieOf(cookie);

    for (const sent of [
      {},
      { headers },
      { headers: bearer(old) },
      { from: '127.0.0.1', headers: { 'x-forwarded-for': REMOTE } },
      { from: '127.0.0.1', headers: { ...headers, 'x-forwarded-for': REMOTE } },
    ] satisfies Sent[]) {
      const res = await send('http://localhost/api/session/rotate', { method: 'POST', ...sent });
      expect(res.status).toBe(403);
      expect(res.json).toEqual({
        error: '只能在 Master 所在的机器上换访问令牌：从回环地址直接访问，不经过代理',
      });
    }
    expect(
      (await send('http://evil.example/api/session/rotate', { method: 'POST', from: '127.0.0.1' }))
        .status,
    ).toBe(403);
    expect(readApiToken(paths)).toBe(old);
    expect((await send('/api/runs', { headers })).status).toBe(200);

    const rotated = await send('/api/session/rotate', { method: 'POST', from: '127.0.0.1' });
    expect(rotated.status).toBe(200);
    expect(rotated.json).toEqual({ ok: true, file: apiTokenFile(paths) } satisfies TokenRotated);
    const fresh = readApiToken(paths) ?? '';
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fresh).not.toBe(old);
    expect(statSync(apiTokenFile(paths)).mode & 0o777).toBe(0o600);

    expect((await send('/api/runs', { headers })).status).toBe(401);
    expect((await send('/api/runs', { headers: bearer(old), from: '198.51.100.9' })).status).toBe(
      401,
    );
    expect((await login(old, { from: '198.51.100.10' })).status).toBe(401);
    expect((await send('/api/runs', { headers: bearer(fresh) })).status).toBe(200);
    const again = await login(fresh);
    expect(again.status).toBe(200);
    expect((await send('/api/runs', { headers: cookieOf(again.cookie) })).status).toBe(200);

    // It makes the first token too.
    rmSync(apiTokenFile(paths));
    expect((await send('/api/session/rotate', { method: 'POST', from: '127.0.0.1' })).status).toBe(
      200,
    );
    const made = readApiToken(paths) ?? '';
    expect(made).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const all = seen.join('\n');
    for (const value of [old, fresh, made]) {
      expect(all).not.toContain(value);
      expect(JSON.stringify(h.master.store.listGlobalEvents())).not.toContain(value);
    }
  });

  it('ends the open streams of a login that ended', async () => {
    h = await harness();
    const value = token();
    const first = cookieOf((await login(value)).cookie);
    const second = cookieOf((await login(value, { from: '198.51.100.9' })).cookie);

    /** GET /api/stream as `send` would, and whether it ended within `ms`, read to its end. */
    const open = async (headers: Record<string, string>, from = REMOTE) => {
      const res = await (h as Harness).master.app.request(
        '/api/stream',
        { headers },
        { incoming: { socket: { remoteAddress: from } } },
      );
      expect(res.status).toBe(200);
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const ended = (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })();
      return {
        endsWithin: (ms: number) =>
          Promise.race([ended, new Promise<false>((r) => setTimeout(() => r(false), ms))]),
        cancel: () => reader.cancel(),
      };
    };
    const byFirst = await open(first);
    const bySecond = await open(second, '198.51.100.9');
    const byBearer = await open(bearer(value));

    // A logout ends the streams of that session only.
    expect((await send('/api/session', { method: 'DELETE', headers: first })).status).toBe(200);
    expect(await byFirst.endsWithin(2000)).toBe(true);
    expect(await bySecond.endsWithin(50)).toBe(false);
    expect(await byBearer.endsWithin(50)).toBe(false);

    // A new token ends every login's, but not this machine's, which needs none.
    const fromHere = await open({}, '127.0.0.1');
    expect((await send('/api/session/rotate', { method: 'POST', from: '127.0.0.1' })).status).toBe(
      200,
    );
    expect(await bySecond.endsWithin(2000)).toBe(true);
    expect(await byBearer.endsWithin(2000)).toBe(true);
    expect(await fromHere.endsWithin(50)).toBe(false);
    await fromHere.cancel();
    // Connecting again with them is asked for a login.
    expect((await send('/api/stream', { headers: second })).status).toBe(401);
  });

  it('takes writes from the dashboard opened elsewhere, and from no other site', async () => {
    h = await harness({ config: 'backlog:\n  repos:\n    demo:\n      template: dev\n' });
    const value = token();
    const requirement = {
      repo: 'demo',
      title: '导出 CSV',
      what: '在 Run 列表页加导出按钮',
      start: false,
    };
    // Its page is at the address the request names: the Origin is the Host.
    const page = { host: '100.64.0.1:4870', origin: 'http://100.64.0.1:4870' };
    const loggedIn = await login(value, { headers: page });
    expect(loggedIn.status).toBe(200);
    const headers = { ...cookieOf(loggedIn.cookie), ...page };
    expect(
      (await send('/api/proposals', { method: 'POST', headers, body: requirement })).status,
    ).toBe(201);
    // Behind a TLS proxy on this machine that passes the Host on.
    const proxied: Sent = {
      from: '127.0.0.1',
      headers: {
        ...cookieOf(loggedIn.cookie),
        host: 'ares.example.com',
        origin: 'https://ares.example.com',
        'x-forwarded-for': REMOTE,
        'x-forwarded-proto': 'https',
      },
    };
    expect(
      (await send('/api/proposals', { method: 'POST', body: requirement, ...proxied })).status,
    ).toBe(201);
    expect(h.master.store.listProposals()).toHaveLength(2);

    // Another site's page is refused, with the login's cookie or without, and so is a body that is
    // not JSON; a login from another site is refused before its token is looked at.
    const foreign = { ...headers, origin: 'https://evil.example' };
    expect(
      (await send('/api/proposals', { method: 'POST', headers: foreign, body: requirement }))
        .status,
    ).toBe(403);
    expect((await send('/api/runs/x/cancel', { method: 'POST', headers: foreign })).status).toBe(
      403,
    );
    const plain = await (h as Harness).master.app.request(
      '/api/proposals',
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'text/plain' },
        body: JSON.stringify(requirement),
      },
      { incoming: { socket: { remoteAddress: REMOTE } } },
    );
    expect(plain.status).toBe(415);
    expect((await login('wrong', { headers: { origin: 'https://evil.example' } })).status).toBe(
      403,
    );
    expect(h.master.store.listProposals()).toHaveLength(2);
    expect(loginEvents()).toEqual([]);
  });

  it('tells about logins in English', async () => {
    h = await harness({ config: 'language: en\n' });
    // After the Master took config.yaml's language.
    setLang('en');
    const noToken = await send('/api/runs');
    expect(noToken.json).toEqual({
      error:
        'There is no access token yet: set listen in config.yaml, or call POST /api/session/rotate on this machine to make one',
      login: true,
      reason: 'no_token',
    });
    token();
    const needed = await send('/api/runs');
    const wrong = await login('wrong');
    const locked = await login('wrong');
    const forbidden = await send('/api/session/rotate', { method: 'POST' });
    const invalid = await send('/api/session', {
      method: 'POST',
      body: { token: 1 },
      from: '198.51.100.9',
    });
    expect([needed.status, wrong.status, locked.status, forbidden.status, invalid.status]).toEqual([
      401, 401, 429, 403, 400,
    ]);
    expect(locked.json.error).toBe('Too many wrong access tokens; try again in 1 second');
    for (const res of [noToken, needed, wrong, locked, forbidden, invalid]) {
      expect(res.json.error).not.toMatch(CJK);
    }
  });
});
