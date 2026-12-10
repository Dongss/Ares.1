import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GiteaClient,
  GiteaError,
  giteaAuthor,
  giteaGitEnv,
  giteaReviewVerdict,
} from '../src/gitea/client.js';
import { GhCli } from '../src/github/client.js';
import { LABELS, labelDefs } from '../src/github/issues.js';
import { GlabCli } from '../src/gitlab/client.js';
import type { HostCheck, HostReview, ReviewState } from '../src/host/code-host.js';
import { type CodeHostConfig, CodeHostFactory } from '../src/host/factory.js';
import { setLang } from '../src/i18n.js';
import { git, initRepo, tmpDir, writeFile } from './helpers.js';

/** The Gitea the client talks to, and the token it reads from GITEA_TOKEN. */
const BASE = 'https://gitea.example.com';
const TOKEN = 'gt-0123456789abcdef-secret';
const REPO = 'acme/widgets';
const API = '/repos/acme/widgets';

const CJK = /[一-鿿]/;

/** What the fake Gitea answers a request of `method` (GET when not given) to `path` with. */
interface Route {
  method?: string;
  /** The path under /api/v1, with its query, exactly as the client asks for it. */
  path: string;
  status?: number;
  /** The answer as JSON. */
  json?: unknown;
  /** The answer as it is, instead. */
  text?: string;
  /** X-Total-Count. */
  total?: number;
  /** The request fails with this instead of an answer, as fetch fails on the network. */
  throws?: Error;
  /** Answer every matching request, not only the first. */
  keep?: boolean;
}

/** A request the client sent. */
interface Sent {
  method: string;
  url: string;
  /** Under /api/v1, with its query. */
  path: string;
  /** By their names in lower case. */
  headers: Record<string, string>;
  body: unknown;
}

/**
 * A fetch standing in for Gitea at `base`: it records every request and answers it from `routes`,
 * the first that matches, removed once used unless it has `keep`; 501 for a request none matches.
 */
function fakeGitea(routes: Route[], base = BASE) {
  const left = [...routes];
  const sent: Sent[] = [];
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const prefix = `${base}/api/v1`;
    const path = url.startsWith(prefix) ? url.slice(prefix.length) : url;
    sent.push({
      method,
      url,
      path,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const i = left.findIndex((r) => r.path === path && (r.method ?? 'GET') === method);
    const route = left[i];
    if (!route) return new Response(`fake gitea: no answer for ${method} ${path}`, { status: 501 });
    if (!route.keep) left.splice(i, 1);
    if (route.throws) throw route.throws;
    const headers = new Headers();
    if (route.total !== undefined) headers.set('X-Total-Count', String(route.total));
    const status = route.status ?? 200;
    const body = route.text ?? (route.json === undefined ? '' : JSON.stringify(route.json));
    return new Response(status === 204 ? null : body, { status, headers });
  }) as typeof fetch;
  return { fetch: fetchFn, sent, left };
}

/** A client of the fake Gitea, with the token of GITEA_TOKEN. */
function client(
  routes: Route[],
  opts: { base?: string; account?: string; tokenEnv?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const gitea = fakeGitea(routes, opts.base ?? BASE);
  const cli = new GiteaClient({
    url: opts.base ?? BASE,
    tokenEnv: opts.tokenEnv ?? 'GITEA_TOKEN',
    account: opts.account,
    fetch: gitea.fetch,
    ...(opts.env ? { env: opts.env } : {}),
  });
  return { cli, ...gitea };
}

/** The GiteaError a promise rejects with. */
async function giteaError(promise: Promise<unknown>): Promise<GiteaError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GiteaError);
  return err as GiteaError;
}

/** A label as Gitea gives it. */
function label(id: number, name: string, color = 'ededed', description = '') {
  return { id, name, color, description, exclusive: false, url: `${BASE}/labels/${id}` };
}

/** A user as Gitea gives it. */
function user(login: string, id = 7) {
  return { id, login, full_name: '', email: `${login}@example.com` };
}

/** An issue as Gitea gives it. */
function rawIssue(number: number, more: Record<string, unknown> = {}) {
  return {
    id: 1000 + number,
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    state: 'open',
    labels: [],
    html_url: `${BASE}/${REPO}/issues/${number}`,
    user: user('acme'),
    pull_request: null,
    comments: 0,
    ...more,
  };
}

/** A comment as Gitea gives it. */
function rawComment(id: number, login = 'acme', body = `Comment ${id}`) {
  return { id, body, user: user(login, id + 100), html_url: `${BASE}/c/${id}` };
}

/** The permission route Gitea answers for `login` on the repo. */
function permission(login: string, level: string): Route {
  return {
    path: `${API}/collaborators/${login}/permission`,
    json: { permission: level, role_name: level, user: user(login) },
  };
}

// Environment variables a test changed, with their values before; restored after each test.
const savedEnv = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  setEnv('GITEA_TOKEN', TOKEN);
  for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
    setEnv(name, undefined);
  }
  setEnv('GIT_ASKPASS', undefined);
  setEnv('SSH_ASKPASS', undefined);
  // Nor may the git config of whoever runs the tests rewrite the remotes the tests read.
  const empty = join(tmpDir('ares1-gitconfig-'), 'config');
  writeFile(empty, '');
  setEnv('GIT_CONFIG_GLOBAL', empty);
  setEnv('GIT_CONFIG_NOSYSTEM', '1');
});

afterEach(() => {
  vi.useRealTimers();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  setLang('zh');
});

describe('GiteaClient requests', () => {
  it('sends the token in the Authorization header alone, never in the URL', async () => {
    const { cli, sent } = client([{ path: '/user', json: user('ares1-bot') }]);

    expect(await cli.viewer()).toBe('ares1-bot');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${BASE}/api/v1/user`);
    expect(sent[0]?.headers.authorization).toBe(`token ${TOKEN}`);
    for (const request of sent) expect(request.url).not.toContain(TOKEN);
  });

  it('talks to a Gitea served under a path, whatever trailing slash it was given with', async () => {
    const gitea = fakeGitea(
      [{ path: `${API}/issues/3/labels`, json: [label(1, 'bug')] }],
      'https://example.com/gitea',
    );
    const cli = new GiteaClient({
      url: 'https://example.com/gitea/',
      tokenEnv: 'GITEA_TOKEN',
      fetch: gitea.fetch,
    });

    expect(await cli.getLabels(REPO, 3)).toEqual(['bug']);
    expect(gitea.sent.map((s) => s.url)).toEqual([
      `https://example.com/gitea/api/v1${API}/issues/3/labels`,
    ]);
  });

  it('reads the token from the variable it is told of, at every request', async () => {
    const env: NodeJS.ProcessEnv = { CODEBERG_TOKEN: 'first-token' };
    const { cli, sent } = client([{ path: '/user', json: user('ares1-bot'), keep: true }], {
      tokenEnv: 'CODEBERG_TOKEN',
      env,
    });

    await cli.viewer();
    env.CODEBERG_TOKEN = 'second-token\n';
    await cli.viewer();
    expect(sent.map((s) => s.headers.authorization)).toEqual([
      'token first-token',
      'token second-token',
    ]);
  });

  it('fails before any request when the token variable is not set, naming the variable only', async () => {
    for (const env of [{}, { CODEBERG_TOKEN: '' }, { CODEBERG_TOKEN: '  ' }]) {
      const { cli, sent } = client([], { tokenEnv: 'CODEBERG_TOKEN', env });
      const err = await giteaError(cli.viewer());
      expect(err.message).toBe(
        '没有 Gitea 的 API 令牌：环境变量 CODEBERG_TOKEN 没有设置（config.yaml 的 gitea.token_env）',
      );
      expect(sent).toEqual([]);
    }
  });

  it('throws a GiteaError when Gitea answers no JSON, or fields it cannot read', async () => {
    const { cli } = client([
      { path: '/user', text: '<html>proxy</html>' },
      { path: '/user', json: { login: 42 } },
      { path: `${API}/issues/7`, json: { number: 7, title: 'x', labels: 'bug', user: null } },
    ]);

    expect((await giteaError(cli.viewer())).message).toBe(
      'Gitea API GET /user 返回的不是 JSON：<html>proxy</html>',
    );
    expect((await giteaError(cli.viewer())).message).toBe(
      'Gitea API GET /user 返回的数据无法识别（login）：{"login":42}',
    );
    const err = await giteaError(cli.getIssue(REPO, 7));
    expect(err.message).toMatch(
      /^Gitea API GET \/repos\/acme\/widgets\/issues\/7 返回的数据无法识别（state, labels, html_url）/,
    );
  });

  it('reports the status and what Gitea wrote when it refuses a request', async () => {
    const { cli } = client([
      { method: 'POST', path: `${API}/issues/4/comments`, status: 403, json: { message: 'no' } },
    ]);

    const err = await giteaError(cli.comment(REPO, 4, 'hello'));
    expect(err.message).toBe(
      'Gitea API POST /repos/acme/widgets/issues/4/comments 失败：HTTP 403: {"message":"no"}',
    );
    expect(err.status).toBe(403);
  });

  it('masks the token in every error, whatever carries it', async () => {
    const cause = new Error(`connect ECONNREFUSED for token ${TOKEN}`);
    const { cli } = client([
      { path: '/user', status: 401, text: `bad token ${TOKEN}` },
      { path: '/user', throws: new TypeError('fetch failed', { cause }) },
      { path: '/user', text: `not json ${TOKEN}` },
      { path: '/user', json: { login: TOKEN.length, echo: TOKEN } },
    ]);

    const messages = [
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
    ];
    expect(messages[0]).toBe('Gitea API GET /user 失败：HTTP 401: bad token ***');
    expect(messages[1]).toBe(
      'Gitea API GET /user 失败：fetch failed: connect ECONNREFUSED for token ***',
    );
    for (const message of messages) {
      expect(message).not.toContain(TOKEN);
      expect(message).toContain('***');
    }
  });

  it('rejects a repo that is no owner/name before any request', async () => {
    const { cli, sent } = client([]);
    const repos = [
      'widgets',
      'acme/widgets/more',
      'acme/x?y',
      '/acme/widgets',
      '../widgets',
      'acme/.',
    ];
    for (const repo of repos) {
      const message = `Gitea 仓库应写作 owner/name：${repo}`;
      expect((await giteaError(cli.getIssue(repo, 1))).message).toBe(message);
      expect((await giteaError(cli.listIssues(repo, { state: 'open', limit: 5 }))).message).toBe(
        message,
      );
    }
    expect(sent).toEqual([]);
  });
});

describe('GiteaClient viewer', () => {
  it('checks the token is the configured account, whatever the case', async () => {
    const { cli } = client([{ path: '/user', json: user('Ares1-Bot') }], { account: 'ares1-bot' });
    expect(await cli.viewer()).toBe('Ares1-Bot');

    const other = client([{ path: '/user', json: user('alice') }], { account: 'ares1-bot' });
    expect((await giteaError(other.cli.viewer())).message).toBe(
      'Gitea 令牌（GITEA_TOKEN）属于账号 alice，不是配置的 ares1-bot',
    );
  });
});

describe('giteaAuthor', () => {
  it('trusts write, admin and owner, naming the permission in capitals', () => {
    expect(giteaAuthor('alice', 'write')).toEqual({
      author: 'alice',
      trusted: true,
      role: 'WRITE',
    });
    expect(giteaAuthor('alice', 'admin')).toEqual({
      author: 'alice',
      trusted: true,
      role: 'ADMIN',
    });
    expect(giteaAuthor('alice', 'owner')).toEqual({
      author: 'alice',
      trusted: true,
      role: 'OWNER',
    });
    expect(giteaAuthor('alice', 'read')).toEqual({ author: 'alice', trusted: false, role: 'READ' });
    expect(giteaAuthor('alice', 'none')).toEqual({ author: 'alice', trusted: false, role: 'NONE' });
    expect(giteaAuthor('alice', null)).toEqual({ author: 'alice', trusted: false, role: 'NONE' });
  });

  it('trusts no deleted account, whatever the permission', () => {
    expect(giteaAuthor(null, 'admin')).toEqual({ author: null, trusted: false, role: 'NONE' });
    expect(giteaAuthor('', 'write')).toEqual({ author: null, trusted: false, role: 'NONE' });
  });
});

describe('GiteaClient trust', () => {
  it('trusts the owner without asking, write and admin by their permission, nobody else', async () => {
    const issue = rawIssue(5, { user: user('acme') });
    const { cli, sent } = client([
      { path: `${API}/issues/5`, json: issue },
      {
        path: `${API}/issues/5/comments?page=1&limit=50`,
        total: 6,
        json: [
          rawComment(1, 'ACME'),
          rawComment(2, 'writer'),
          rawComment(3, 'admin-user'),
          rawComment(4, 'reader'),
          rawComment(5, 'nobody'),
          rawComment(6, 'gone'),
        ],
      },
      permission('writer', 'write'),
      permission('admin-user', 'admin'),
      permission('reader', 'read'),
      permission('nobody', 'none'),
      { path: `${API}/collaborators/gone/permission`, status: 404, json: { message: 'not found' } },
    ]);

    expect(await cli.getIssue(REPO, 5)).toMatchObject({
      author: 'acme',
      trusted: true,
      role: 'OWNER',
    });
    const comments = await cli.listComments(REPO, 5);
    expect(comments.map((c) => [c.author, c.trusted, c.role])).toEqual([
      ['ACME', true, 'OWNER'],
      ['writer', true, 'WRITE'],
      ['admin-user', true, 'ADMIN'],
      ['reader', false, 'READ'],
      ['nobody', false, 'NONE'],
      ['gone', false, 'NONE'],
    ]);
    // The owner was never asked about.
    expect(sent.filter((s) => s.path.includes('/collaborators/acme'))).toEqual([]);
  });

  it("takes Gitea's stand-in for a deleted account for no author", async () => {
    const { cli, sent } = client([
      { path: `${API}/issues/6`, json: rawIssue(6, { user: user('Ghost', -1) }) },
    ]);
    expect(await cli.getIssue(REPO, 6)).toMatchObject({ author: null, trusted: false });
    expect(sent).toHaveLength(1);
  });

  it('keeps what it learned of a permission for five minutes, per repo', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    const issue = rawIssue(8, { user: user('writer') });
    const { cli, sent } = client([
      { path: `${API}/issues/8`, json: issue, keep: true },
      { path: '/repos/acme/other/issues/8', json: issue },
      permission('writer', 'write'),
      {
        ...permission('writer', 'write'),
        path: '/repos/acme/other/collaborators/writer/permission',
      },
      permission('writer', 'read'),
    ]);
    const asked = () => sent.filter((s) => s.path.includes('/permission')).map((s) => s.path);

    expect((await cli.getIssue(REPO, 8)).trusted).toBe(true);
    vi.setSystemTime(new Date('2026-12-10T10:04:59Z'));
    expect((await cli.getIssue(REPO, 8)).trusted).toBe(true);
    // Another repo is asked about on its own.
    expect((await cli.getIssue('acme/other', 8)).trusted).toBe(true);
    expect(asked()).toEqual([
      `${API}/collaborators/writer/permission`,
      '/repos/acme/other/collaborators/writer/permission',
    ]);

    // Five minutes later it asks again, and goes by the new answer.
    vi.setSystemTime(new Date('2026-12-10T10:05:01Z'));
    expect((await cli.getIssue(REPO, 8)).trusted).toBe(false);
    expect(asked()).toHaveLength(3);
  });

  it('fails when the permission cannot be read, never taking the author for untrusted', async () => {
    const { cli } = client([
      { path: `${API}/issues/9`, json: rawIssue(9, { user: user('alice') }) },
      {
        path: `${API}/collaborators/alice/permission`,
        status: 403,
        json: { message: 'admins only' },
      },
      { path: `${API}/issues/9`, json: rawIssue(9, { user: user('alice') }) },
      { path: `${API}/collaborators/alice/permission`, status: 500, text: 'oops' },
    ]);

    const forbidden = await giteaError(cli.getIssue(REPO, 9));
    expect(forbidden.message).toBe(
      'Gitea API GET /repos/acme/widgets/collaborators/alice/permission 失败：HTTP 403: {"message":"admins only"}',
    );
    expect((await giteaError(cli.getIssue(REPO, 9))).status).toBe(500);
  });
});

describe('GiteaClient issues', () => {
  it('listIssues asks for issues only, of the state and label, and leaves pull requests out', async () => {
    const ready = { labels: [label(2, LABELS.ready)] };
    const { cli, sent } = client([
      {
        path: `${API}/issues?state=open&type=issues&labels=ares1%3Aready&page=1&limit=10`,
        total: 4,
        json: [
          rawIssue(12, ready),
          rawIssue(11, { ...ready, pull_request: { merged: false } }),
          // Gitea drops a label it does not know from the query and lists everything.
          rawIssue(10),
          rawIssue(9, ready),
        ],
      },
    ]);

    const issues = await cli.listIssues(REPO, { state: 'open', label: LABELS.ready, limit: 10 });
    expect(issues.map((i) => i.number)).toEqual([12, 9]);
    expect(issues[0]).toEqual({
      author: 'acme',
      trusted: true,
      role: 'OWNER',
      number: 12,
      title: 'Issue 12',
      body: 'Body 12',
      state: 'open',
      stateReason: null,
      labels: [LABELS.ready],
      url: `${BASE}/${REPO}/issues/12`,
      comments: [],
    });
    // Without comments asked for, none are read.
    expect(sent).toHaveLength(1);
  });

  it('listIssues gives the newest first, at most the limit and never more than 100', async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => rawIssue(from - i, { state: 'closed' }));
    const { cli, sent } = client([
      {
        path: `${API}/issues?state=closed&type=issues&page=1&limit=50`,
        total: 150,
        json: page(150, 50),
      },
      {
        path: `${API}/issues?state=closed&type=issues&page=2&limit=50`,
        total: 150,
        json: page(100, 50),
      },
      {
        path: `${API}/issues?state=closed&type=issues&page=1&limit=1`,
        total: 150,
        json: page(150, 1),
      },
    ]);

    const many = await cli.listIssues(REPO, { state: 'closed', limit: 500 });
    expect(many).toHaveLength(100);
    expect(many[0]?.number).toBe(150);
    expect(many.at(-1)?.number).toBe(51);
    expect(many[0]?.stateReason).toBe('completed');
    const one = await cli.listIssues(REPO, { state: 'closed', limit: 0 });
    expect(one.map((i) => i.number)).toEqual([150]);
    expect(sent.map((s) => s.path)).toEqual([
      `${API}/issues?state=closed&type=issues&page=1&limit=50`,
      `${API}/issues?state=closed&type=issues&page=2&limit=50`,
      `${API}/issues?state=closed&type=issues&page=1&limit=1`,
    ]);
  });

  it("listIssues with comments reads each issue's latest 100 comments, oldest first", async () => {
    const comments = (ids: number[]) => ids.map((id) => rawComment(id));
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const { cli } = client([
      {
        path: `${API}/issues?state=open&type=issues&page=1&limit=5`,
        total: 2,
        json: [rawIssue(2), rawIssue(1)],
      },
      { path: `${API}/issues/2/comments?page=1&limit=50`, total: 2, json: comments([31, 30]) },
      // A Gitea that gives every comment at once, whatever the page.
      { path: `${API}/issues/1/comments?page=1&limit=50`, json: comments(range(1, 120)) },
      { path: `${API}/issues/1/comments?page=2&limit=50`, json: comments(range(1, 120)) },
    ]);

    const issues = await cli.listIssues(REPO, { state: 'open', limit: 5, comments: true });
    expect(issues[0]?.comments.map((c) => c.body)).toEqual(['Comment 30', 'Comment 31']);
    const first = issues[1]?.comments ?? [];
    expect(first).toHaveLength(100);
    expect(first[0]?.body).toBe('Comment 21');
    expect(first.at(-1)?.body).toBe('Comment 120');
  });

  it('listIssues reads the comments of a few issues at a time, keeping their order', async () => {
    const numbers = Array.from({ length: 10 }, (_, i) => 10 - i);
    const routes = (failing?: number): Route[] => [
      {
        path: `${API}/issues?state=open&type=issues&page=1&limit=20`,
        total: numbers.length,
        json: numbers.map((n) => rawIssue(n)),
      },
      ...numbers.map((n) =>
        n === failing
          ? { path: `${API}/issues/${n}/comments?page=1&limit=50`, status: 500, text: 'oops' }
          : {
              path: `${API}/issues/${n}/comments?page=1&limit=50`,
              total: 1,
              json: [rawComment(n * 10)],
            },
      ),
    ];
    // Answers take a while, so that reads overlap as they would over the network; the failing
    // one's comes at once.
    const slow = (failing?: number) => {
      const gitea = fakeGitea(routes(failing));
      const seen = { underWay: 0, most: 0 };
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        seen.underWay++;
        seen.most = Math.max(seen.most, seen.underWay);
        try {
          if (!String(input).includes(`/issues/${failing}/`)) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return await gitea.fetch(input, init);
        } finally {
          seen.underWay--;
        }
      }) as typeof fetch;
      const cli = new GiteaClient({ url: BASE, tokenEnv: 'GITEA_TOKEN', fetch: fetchFn });
      return { cli, seen, sent: gitea.sent };
    };

    const { cli, seen } = slow();
    const issues = await cli.listIssues(REPO, { state: 'open', limit: 20, comments: true });
    expect(issues.map((i) => [i.number, i.comments.map((c) => c.body)])).toEqual(
      numbers.map((n) => [n, [`Comment ${n * 10}`]]),
    );
    // Not one by one, nor all ten at once.
    expect(seen.most).toBeGreaterThan(1);
    expect(seen.most).toBeLessThanOrEqual(6);

    // One issue's comments that cannot be read fail the whole, as one by one they did, and no
    // other issue's are asked for after that.
    const failing = slow(10);
    const err = await giteaError(
      failing.cli.listIssues(REPO, { state: 'open', limit: 20, comments: true }),
    );
    expect(err.status).toBe(500);
    // The reads under way then are let finish.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(failing.sent.length).toBeGreaterThan(2);
    expect(failing.sent.length).toBeLessThan(1 + numbers.length);
  });

  it('getIssue tells closed as not planned by ares1:not-planned, any other closed as completed', async () => {
    const { cli } = client([
      {
        path: `${API}/issues/1`,
        json: rawIssue(1, { state: 'closed', labels: [label(9, LABELS.notPlanned)] }),
      },
      { path: `${API}/issues/2`, json: rawIssue(2, { state: 'closed' }) },
      { path: `${API}/issues/3`, json: rawIssue(3, { labels: [label(9, LABELS.notPlanned)] }) },
    ]);

    expect(await cli.getIssue(REPO, 1)).toMatchObject({
      state: 'closed',
      stateReason: 'not_planned',
    });
    expect(await cli.getIssue(REPO, 2)).toMatchObject({
      state: 'closed',
      stateReason: 'completed',
    });
    expect(await cli.getIssue(REPO, 3)).toMatchObject({ state: 'open', stateReason: null });
  });

  it('listNotPlannedIssues pages through the closed issues with ares1:not-planned, with their comments', async () => {
    const notPlanned = { state: 'closed', labels: [label(9, LABELS.notPlanned)] };
    const query = `${API}/issues?state=closed&type=issues&labels=ares1%3Anot-planned`;
    const { cli, sent } = client([
      {
        path: `${query}&page=1&limit=2`,
        total: 5,
        json: [rawIssue(20, notPlanned), rawIssue(19, { state: 'closed' })],
      },
      { path: `${query}&page=2&limit=2`, total: 5, json: [rawIssue(18, notPlanned), rawIssue(17)] },
      { path: `${query}&page=3&limit=2`, total: 5, json: [rawIssue(16, notPlanned)] },
      { path: `${API}/issues/20/comments?page=1&limit=50`, total: 0, json: [] },
      { path: `${API}/issues/18/comments?page=1&limit=50`, total: 1, json: [rawComment(4)] },
    ]);

    const issues = await cli.listNotPlannedIssues(REPO, { limit: 2 });
    expect(issues.map((i) => [i.number, i.stateReason])).toEqual([
      [20, 'not_planned'],
      [18, 'not_planned'],
    ]);
    expect(issues[1]?.comments.map((c) => c.body)).toEqual(['Comment 4']);
    // Enough after two pages: the third is never asked for.
    expect(sent.filter((s) => s.path.startsWith(query))).toHaveLength(2);

    const none = client([]);
    expect(await none.cli.listNotPlannedIssues(REPO, { limit: 0 })).toEqual([]);
    expect(none.sent).toEqual([]);
  });

  it('listNotPlannedIssues stops one page past what the limit needs', async () => {
    const query = `${API}/issues?state=closed&type=issues&labels=ares1%3Anot-planned`;
    const { cli, sent } = client([
      { path: `${query}&page=1&limit=1`, total: 9, json: [rawIssue(9, { state: 'closed' })] },
      { path: `${query}&page=2&limit=1`, total: 9, json: [rawIssue(8, { state: 'closed' })] },
    ]);
    expect(await cli.listNotPlannedIssues(REPO, { limit: 1 })).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it('comment, editIssue and createIssue send their text as it is', async () => {
    const { cli, sent } = client([
      { method: 'POST', path: `${API}/issues/4/comments`, status: 201, json: rawComment(1) },
      { method: 'PATCH', path: `${API}/issues/4`, status: 201, json: rawIssue(4) },
      {
        path: `${API}/labels?page=1&limit=50`,
        total: 2,
        json: [label(1, LABELS.proposal), label(2, 'bug')],
      },
      {
        method: 'POST',
        path: `${API}/labels`,
        status: 201,
        json: label(3, LABELS.iteration, 'aaaaaa'),
      },
      {
        method: 'POST',
        path: `${API}/issues`,
        status: 201,
        json: rawIssue(42, { html_url: `${BASE}/${REPO}/issues/42` }),
      },
    ]);

    await cli.comment(REPO, 4, 'hello <!-- ares1 -->');
    await cli.editIssue(REPO, 4, { body: 'new body' });
    const created = await cli.createIssue(REPO, {
      title: 'Proposal',
      body: 'text',
      labels: [LABELS.proposal, LABELS.iteration, LABELS.proposal],
    });
    expect(created).toEqual({ number: 42, url: `${BASE}/${REPO}/issues/42` });

    const iteration = labelDefs().find((d) => d.name === LABELS.iteration);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['POST', `${API}/issues/4/comments`, { body: 'hello <!-- ares1 -->' }],
      ['PATCH', `${API}/issues/4`, { body: 'new body' }],
      ['GET', `${API}/labels?page=1&limit=50`, undefined],
      // A label the repo lacks is created as labelDefs describes it, then set by its id.
      [
        'POST',
        `${API}/labels`,
        {
          name: LABELS.iteration,
          color: `#${iteration?.color}`,
          description: iteration?.description,
        },
      ],
      ['POST', `${API}/issues`, { title: 'Proposal', body: 'text', labels: [1, 3] }],
    ]);
  });

  it('createIssue fails when Gitea returns no number or link', async () => {
    const { cli } = client([{ method: 'POST', path: `${API}/issues`, status: 201, json: {} }]);
    const err = await giteaError(cli.createIssue(REPO, { title: 't', body: 'b', labels: [] }));
    expect(err.message).toBe(
      'Gitea API POST /repos/acme/widgets/issues 返回的数据无法识别（number, html_url）：{}',
    );
  });
});

describe('GiteaClient labels', () => {
  it('ensureLabels creates the missing labels and updates the ones that differ', async () => {
    const defs = [
      { name: 'ares1:ready', color: '0e8a16', description: 'Ready' },
      { name: 'ares1:running', color: 'fbca04', description: 'Running' },
      { name: 'ares1:failed', color: 'd73a4a', description: 'Failed' },
      { name: 'ares1:auto', color: 'bfd4f2', description: 'Auto' },
    ];
    const { cli, sent } = client([
      {
        path: `${API}/labels?page=1&limit=50`,
        total: 3,
        json: [
          // Gitea gives colors without #, before 1.18 with it, in either case.
          label(1, 'ares1:ready', '0E8A16', 'Ready'),
          label(2, 'ares1:running', '#fbca04', 'Running'),
          label(3, 'ares1:failed', 'ff0000', 'Failed'),
        ],
      },
      { method: 'PATCH', path: `${API}/labels/3`, json: label(3, 'ares1:failed') },
      { method: 'POST', path: `${API}/labels`, status: 201, json: label(4, 'ares1:auto') },
    ]);

    await cli.ensureLabels(REPO, defs);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['GET', `${API}/labels?page=1&limit=50`, undefined],
      ['PATCH', `${API}/labels/3`, { color: '#d73a4a', description: 'Failed' }],
      ['POST', `${API}/labels`, { name: 'ares1:auto', color: '#bfd4f2', description: 'Auto' }],
    ]);
  });

  it('ensureLabels reads every page of labels before creating any', async () => {
    const many = Array.from({ length: 50 }, (_, i) => label(i + 1, `l${i + 1}`));
    const { cli, sent } = client([
      { path: `${API}/labels?page=1&limit=50`, total: 51, json: many },
      {
        path: `${API}/labels?page=2&limit=50`,
        total: 51,
        json: [label(51, 'ares1:ready', 'abcdef')],
      },
    ]);
    await cli.ensureLabels(REPO, [{ name: 'ares1:ready', color: 'abcdef', description: '' }]);
    expect(sent).toHaveLength(2);

    // Nothing asked for, nothing read.
    const none = client([]);
    await none.cli.ensureLabels(REPO, []);
    expect(none.sent).toEqual([]);
  });

  it("setLabels replaces the issue's labels by their ids, an empty list removing them all", async () => {
    const { cli, sent } = client([
      // The issue carries its organization's label "team", which the repo's list lacks.
      { path: `${API}/issues/7/labels`, json: [label(90, 'team'), label(2, LABELS.ready)] },
      {
        path: `${API}/labels?page=1&limit=50`,
        total: 2,
        json: [label(2, LABELS.ready), label(5, LABELS.running)],
      },
      { method: 'PUT', path: `${API}/issues/7/labels`, json: [] },
      { method: 'DELETE', path: `${API}/issues/7/labels`, status: 204 },
    ]);

    await cli.setLabels(REPO, 7, ['team', LABELS.running]);
    await cli.setLabels(REPO, 7, []);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['GET', `${API}/issues/7/labels`, undefined],
      ['GET', `${API}/labels?page=1&limit=50`, undefined],
      ['PUT', `${API}/issues/7/labels`, { labels: [90, 5] }],
      ['DELETE', `${API}/issues/7/labels`, undefined],
    ]);
  });

  it('setLabels reads no repo labels when the issue has them all, and creates a missing one first', async () => {
    const { cli, sent } = client([
      { path: `${API}/issues/7/labels`, json: [label(2, LABELS.ready)], keep: true },
      { method: 'PUT', path: `${API}/issues/7/labels`, json: [], keep: true },
      { path: `${API}/labels?page=1&limit=50`, total: 0, json: [] },
      { method: 'POST', path: `${API}/labels`, status: 201, json: label(8, 'custom') },
    ]);

    await cli.setLabels(REPO, 7, [LABELS.ready]);
    await cli.setLabels(REPO, 7, ['custom']);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['GET', `${API}/issues/7/labels`, undefined],
      ['PUT', `${API}/issues/7/labels`, { labels: [2] }],
      ['GET', `${API}/issues/7/labels`, undefined],
      ['GET', `${API}/labels?page=1&limit=50`, undefined],
      // Not one of the Master's: plain.
      ['POST', `${API}/labels`, { name: 'custom', color: '#ededed', description: '' }],
      ['PUT', `${API}/issues/7/labels`, { labels: [8] }],
    ]);
  });

  it('getLabels reads the names of the labels of the issue', async () => {
    const { cli } = client([
      { path: `${API}/issues/3/labels`, json: [label(1, 'bug'), label(2, LABELS.ready)] },
    ]);
    expect(await cli.getLabels(REPO, 3)).toEqual(['bug', LABELS.ready]);
  });
});

describe('GiteaClient close', () => {
  it('marks an issue closed as not planned with ares1:not-planned before closing it', async () => {
    const { cli, sent } = client([
      { path: `${API}/issues/3/labels`, json: [label(2, LABELS.ready)] },
      { path: `${API}/labels?page=1&limit=50`, total: 1, json: [label(9, LABELS.notPlanned)] },
      { method: 'POST', path: `${API}/issues/3/labels`, json: [] },
      { method: 'PATCH', path: `${API}/issues/3`, status: 201, json: rawIssue(3) },
    ]);

    await cli.close(REPO, 3, 'not_planned');
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['GET', `${API}/issues/3/labels`, undefined],
      ['GET', `${API}/labels?page=1&limit=50`, undefined],
      ['POST', `${API}/issues/3/labels`, { labels: [9] }],
      ['PATCH', `${API}/issues/3`, { state: 'closed' }],
    ]);
  });

  it('removes ares1:not-planned from an issue closed as completed, and only then', async () => {
    const { cli, sent } = client([
      { path: `${API}/issues/3/labels`, json: [label(9, LABELS.notPlanned)] },
      { method: 'DELETE', path: `${API}/issues/3/labels/9`, status: 204 },
      { method: 'PATCH', path: `${API}/issues/3`, status: 201, json: rawIssue(3), keep: true },
      { path: `${API}/issues/3/labels`, json: [] },
      { path: `${API}/issues/3/labels`, json: [label(9, LABELS.notPlanned)] },
    ]);

    await cli.close(REPO, 3, 'completed');
    await cli.close(REPO, 3, 'completed');
    // Already marked: closed as it is.
    await cli.close(REPO, 3, 'not_planned');
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ['GET', `${API}/issues/3/labels`],
      ['DELETE', `${API}/issues/3/labels/9`],
      ['PATCH', `${API}/issues/3`],
      ['GET', `${API}/issues/3/labels`],
      ['PATCH', `${API}/issues/3`],
      ['GET', `${API}/issues/3/labels`],
      ['PATCH', `${API}/issues/3`],
    ]);
  });

  it('leaves the issue open when the label cannot be set', async () => {
    const { cli, sent } = client([
      { path: `${API}/issues/3/labels`, json: [] },
      { path: `${API}/labels?page=1&limit=50`, total: 1, json: [label(9, LABELS.notPlanned)] },
      { method: 'POST', path: `${API}/issues/3/labels`, status: 500, text: 'oops' },
    ]);
    await giteaError(cli.close(REPO, 3, 'not_planned'));
    expect(sent.filter((s) => s.method === 'PATCH')).toEqual([]);
  });
});

/** A branch of a pull request as Gitea gives it, of `repo`: the repo itself, or a fork. */
function prBranch(ref: string, sha: string, repo = REPO) {
  const [owner = '', name = ''] = repo.split('/');
  return {
    label: ref,
    ref,
    sha,
    repo_id: 1,
    repo: { id: 1, name, full_name: repo, owner: user(owner) },
  };
}

/** A pull request as Gitea gives it: open, from ares1/run-{number} of the repo into main. */
function rawPull(number: number, more: Record<string, unknown> = {}) {
  return {
    id: 2000 + number,
    number,
    title: `Pull ${number}`,
    body: `Body ${number}`,
    state: 'open',
    user: user('ares1-bot'),
    html_url: `${BASE}/${REPO}/pulls/${number}`,
    mergeable: true,
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
    head: prBranch(`ares1/run-${number}`, `head-${number}`),
    base: prBranch('main', 'base-sha'),
    ...more,
  };
}

/** A review of a pull request as Gitea gives it; `login` null for one asked of a team. */
function rawReview(
  id: number,
  login: string | null,
  state: string,
  more: Record<string, unknown> = {},
) {
  return {
    id,
    user: login === null ? null : user(login, 300 + id),
    team: login === null ? { id: 1, name: 'reviewers' } : null,
    state,
    body: `Review ${id}`,
    commit_id: `commit-${id}`,
    stale: false,
    official: true,
    dismissed: false,
    comments_count: 0,
    submitted_at: '2026-12-10T10:00:00Z',
    html_url: `${BASE}/${REPO}/pulls/7#issuecomment-${id}`,
    ...more,
  };
}

/** A comment of a review on a line, as Gitea gives it: on line `id` of the new file. */
function rawReviewComment(id: number, login: string, more: Record<string, unknown> = {}) {
  return {
    id,
    body: `Line comment ${id}`,
    user: user(login, 500 + id),
    resolver: null,
    pull_request_review_id: 1,
    path: 'src/app.ts',
    commit_id: 'head-7',
    original_commit_id: 'head-7',
    diff_hunk: '@@ -1 +1 @@',
    position: id,
    original_position: 0,
    html_url: `${BASE}/${REPO}/pulls/7/files#issuecomment-${id}`,
    ...more,
  };
}

/** The path of the first page of the statuses of commit `sha`. */
function statusPage(sha: string): string {
  return `${API}/commits/${sha}/status?page=1&limit=50`;
}

/**
 * The routes of a pull request and of the one page of its reviews; while it is open, of its head
 * commit's statuses too: `statuses`, none unless given.
 */
function pullRoutes(
  pull: { number: number; state: string; head: { sha: string } },
  reviews: unknown[] = [],
  statuses: unknown[] | null = null,
): Route[] {
  return [
    { path: `${API}/pulls/${pull.number}`, json: pull },
    { path: `${API}/pulls/${pull.number}/reviews?page=1&limit=50`, json: reviews },
    ...(pull.state === 'open'
      ? [{ path: statusPage(pull.head.sha), total: statuses?.length ?? 0, json: { statuses } }]
      : []),
  ];
}

/** Routes giving no line comments for the reviews of pull request 7. */
function noReviewComments(...ids: number[]): Route[] {
  return ids.map((id) => ({ path: `${API}/pulls/7/reviews/${id}/comments`, json: [] }));
}

/** A review as the client gives it, for `giteaReviewVerdict`. */
function hostReview(author: string | null, state: ReviewState): HostReview {
  return { author, trusted: true, role: 'WRITE', state, body: '', commit: 'c', submittedAt: null };
}

describe('GiteaClient pull requests', () => {
  it("findOpenChangeRequest pages through the open pull requests for the branch's, not a fork's", async () => {
    const page = (n: number) => `${API}/pulls?state=open&page=${n}&limit=50`;
    const { cli, sent } = client([
      {
        path: page(1),
        total: 4,
        json: [
          rawPull(9),
          rawPull(8, { head: prBranch('ares1/run-1', 'fork-sha', 'mallory/widgets') }),
          rawPull(6, { head: { ...prBranch('ares1/run-1', 'gone-sha'), repo: null } }),
        ],
      },
      {
        path: page(2),
        total: 4,
        json: [
          rawPull(3, {
            head: prBranch('ares1/run-1', 'own-sha', 'Acme/Widgets'),
            mergeable: false,
          }),
        ],
      },
    ]);

    expect(await cli.findOpenChangeRequest(REPO, 'ares1/run-1')).toEqual({
      number: 3,
      url: `${BASE}/${REPO}/pulls/3`,
      state: 'open',
      mergeable: false,
      mergeCommit: null,
      headRefName: 'ares1/run-1',
      baseRefName: 'main',
    });
    expect(sent.map((s) => s.path)).toEqual([page(1), page(2)]);
  });

  it('findOpenChangeRequest stops at the page it finds the pull request on, and finds none of a fork', async () => {
    const page = (n: number) => `${API}/pulls?state=open&page=${n}&limit=50`;
    const found = client([{ path: page(1), total: 120, json: [rawPull(5), rawPull(4)] }]);
    expect((await found.cli.findOpenChangeRequest(REPO, 'ares1/run-4'))?.number).toBe(4);
    expect(found.sent).toHaveLength(1);

    const none = client([
      {
        path: page(1),
        json: [rawPull(8, { head: prBranch('ares1/run-1', 'fork-sha', 'mallory/widgets') })],
      },
    ]);
    expect(await none.cli.findOpenChangeRequest(REPO, 'ares1/run-1')).toBeNull();
    expect(none.sent).toHaveLength(1);
  });

  it('createChangeRequest sends the head, base, title and body as they are', async () => {
    const body = 'Closes #4\n\n<!-- ares1:run -->\n`code` & "quotes" ~/x';
    const { cli, sent } = client([
      { method: 'POST', path: `${API}/pulls`, status: 201, json: rawPull(12) },
      { method: 'POST', path: `${API}/pulls`, status: 409, json: { message: 'already exists' } },
    ]);
    const request = { head: 'ares1/run-12', base: 'main', title: 'Fix: a thing', body };

    expect(await cli.createChangeRequest(REPO, request)).toEqual({
      number: 12,
      url: `${BASE}/${REPO}/pulls/12`,
    });
    expect(sent[0]?.body).toEqual(request);
    expect((await giteaError(cli.createChangeRequest(REPO, request))).status).toBe(409);
  });

  it('getChangeRequest maps an open, a merged and a closed pull request', async () => {
    const { cli, sent } = client([
      ...pullRoutes(rawPull(7, { mergeable: false, head: prBranch('ares1/run-7', 'abc123') })),
      ...pullRoutes(
        rawPull(8, { state: 'closed', merged: true, mergeable: false, merge_commit_sha: 'm8' }),
        [rawReview(1, 'acme', 'APPROVED', { comments_count: 1 })],
      ),
      ...pullRoutes(rawPull(9, { state: 'closed', merge_commit_sha: 'x9' }), [
        rawReview(2, 'acme', 'COMMENT', { comments_count: 1 }),
      ]),
    ]);

    expect(await cli.getChangeRequest(REPO, 7)).toEqual({
      number: 7,
      url: `${BASE}/${REPO}/pulls/7`,
      state: 'open',
      mergeable: false,
      mergeCommit: null,
      headRefName: 'ares1/run-7',
      baseRefName: 'main',
      headRefOid: 'abc123',
      reviewVerdict: null,
      reviews: [],
      reviewComments: [],
      checks: [],
    });
    expect(await cli.getChangeRequest(REPO, 8)).toMatchObject({
      state: 'merged',
      mergeable: null,
      mergeCommit: 'm8',
      headRefOid: 'head-8',
      reviewVerdict: 'approved',
      reviewComments: [],
    });
    expect(await cli.getChangeRequest(REPO, 9)).toMatchObject({
      state: 'closed',
      mergeable: null,
      mergeCommit: null,
      reviewComments: [],
    });
    // No line comments are read of a pull request merged or closed.
    expect(sent.filter((s) => s.path.endsWith('/comments'))).toEqual([]);
  });

  it("getChangeRequest gives an open pull request its head commit's statuses as checks", async () => {
    const status = (id: number, context: string, state: string, target_url = '') => ({
      id,
      status: state,
      context,
      target_url,
      description: '',
      created_at: '2026-12-10T10:00:00Z',
    });
    const { cli, sent } = client([
      ...pullRoutes(
        rawPull(7, { head: prBranch('ares1/run-7', 'abc123') }),
        [],
        [
          status(1, 'CI / test (pull_request)', 'failure', '/acme/widgets/actions/runs/5/jobs/12'),
          status(2, 'woodpecker', 'success', 'https://ci.example.com/7'),
        ],
      ),
      ...pullRoutes(rawPull(8, { state: 'closed', merged: true, merge_commit_sha: 'm8' })),
    ]);

    expect((await cli.getChangeRequest(REPO, 7)).checks).toEqual([
      {
        name: 'CI / test (pull_request)',
        done: true,
        failed: true,
        conclusion: 'FAILURE',
        url: `${BASE}/acme/widgets/actions/runs/5/jobs/12`,
        logRef: '5/12/abc123',
      },
      {
        name: 'woodpecker',
        done: true,
        failed: false,
        conclusion: 'SUCCESS',
        url: 'https://ci.example.com/7',
      },
    ]);
    expect(sent.map((s) => s.path)).toContain(statusPage('abc123'));
    // Once merged, nothing waits on its checks: they are not read.
    expect((await cli.getChangeRequest(REPO, 8)).checks).toEqual([]);
    expect(sent.filter((s) => s.path.includes('/status')).map((s) => s.path)).toEqual([
      statusPage('abc123'),
    ]);
  });

  it('getChangeRequest takes the mergeability of a work in progress for unknown', async () => {
    const { cli } = client([
      ...pullRoutes(rawPull(10, { title: 'WIP: try it', mergeable: false })),
      ...pullRoutes(rawPull(11, { title: '[wip] try it', mergeable: false })),
      ...pullRoutes(rawPull(12, { title: 'Fix the WIP: handling', mergeable: false })),
      ...pullRoutes(rawPull(13, { title: 'WIP: try it', mergeable: true })),
    ]);

    expect((await cli.getChangeRequest(REPO, 10)).mergeable).toBeNull();
    expect((await cli.getChangeRequest(REPO, 11)).mergeable).toBeNull();
    expect((await cli.getChangeRequest(REPO, 12)).mergeable).toBe(false);
    expect((await cli.getChangeRequest(REPO, 13)).mergeable).toBeNull();
  });

  it('getChangeRequest maps the states of reviews, oldest first, leaving out reviews asked for', async () => {
    // Each with a line comment, as Gitea says, so that which are asked for shows.
    const { cli, sent } = client([
      ...pullRoutes(
        rawPull(7),
        [
          rawReview(5, 'writer', 'APPROVED', { commit_id: 'head-7' }),
          rawReview(2, 'acme', 'REQUEST_CHANGES', { commit_id: 'head-7', body: 'Please rename' }),
          rawReview(3, 'reader', 'COMMENT', { commit_id: '', body: null }),
          rawReview(4, 'admin-user', 'REQUEST_CHANGES', { dismissed: true }),
          rawReview(6, 'writer', 'PENDING', { commit_id: 'head-7' }),
          rawReview(7, null, 'REQUEST_REVIEW'),
          rawReview(8, 'reader', 'REQUEST_REVIEW'),
          rawReview(9, 'reader', 'SOMETHING_NEW'),
        ].map((r) => ({ ...r, comments_count: 1 })),
      ),
      ...noReviewComments(2, 3, 5),
      permission('writer', 'write'),
      permission('reader', 'read'),
      permission('admin-user', 'admin'),
    ]);

    const pr = await cli.getChangeRequest(REPO, 7);
    expect(pr.reviews).toEqual([
      {
        author: 'acme',
        trusted: true,
        role: 'OWNER',
        state: 'changes_requested',
        body: 'Please rename',
        commit: 'head-7',
        submittedAt: '2026-12-10T10:00:00Z',
      },
      {
        author: 'reader',
        trusted: false,
        role: 'READ',
        state: 'commented',
        body: '',
        commit: null,
        submittedAt: '2026-12-10T10:00:00Z',
      },
      {
        author: 'admin-user',
        trusted: true,
        role: 'ADMIN',
        state: 'dismissed',
        body: 'Review 4',
        commit: 'commit-4',
        submittedAt: '2026-12-10T10:00:00Z',
      },
      {
        author: 'writer',
        trusted: true,
        role: 'WRITE',
        state: 'approved',
        body: 'Review 5',
        commit: 'head-7',
        submittedAt: '2026-12-10T10:00:00Z',
      },
      {
        author: 'writer',
        trusted: true,
        role: 'WRITE',
        state: 'pending',
        body: 'Review 6',
        commit: 'head-7',
        submittedAt: null,
      },
    ]);
    // The owner still asks for changes; the admin's request was dismissed.
    expect(pr.reviewVerdict).toBe('changes_requested');
    // The line comments of the reviews that stand were read, the newest first: not of the pending
    // one, nor of the dismissed one.
    expect(sent.filter((s) => s.path.endsWith('/comments')).map((s) => s.path)).toEqual([
      `${API}/pulls/7/reviews/5/comments`,
      `${API}/pulls/7/reviews/3/comments`,
      `${API}/pulls/7/reviews/2/comments`,
    ]);
  });

  it('getChangeRequest reads the line comments of each submitted review, oldest first', async () => {
    const { cli, sent } = client([
      ...pullRoutes(rawPull(7), [
        rawReview(11, 'writer', 'COMMENT', { comments_count: 2 }),
        // A Gitea that does not say how many comments a review has: it is asked all the same.
        rawReview(12, 'reader', 'REQUEST_CHANGES', { comments_count: undefined }),
        rawReview(13, 'writer', 'PENDING', { comments_count: 1 }),
        // One that has none is not asked.
        rawReview(14, 'reader', 'APPROVED'),
      ]),
      {
        path: `${API}/pulls/7/reviews/11/comments`,
        json: [
          rawReviewComment(21, 'writer', { path: 'src/a.ts', position: 4, commit_id: 'head-7' }),
          rawReviewComment(20, 'writer', {
            path: 'src/b.ts',
            position: 0,
            original_position: 3,
            commit_id: 'head-6',
          }),
        ],
      },
      {
        path: `${API}/pulls/7/reviews/12/comments`,
        json: [rawReviewComment(22, 'reader', { position: 9, commit_id: '' })],
      },
      permission('writer', 'write'),
      permission('reader', 'read'),
    ]);

    expect((await cli.getChangeRequest(REPO, 7)).reviewComments).toEqual([
      {
        author: 'writer',
        trusted: true,
        role: 'WRITE',
        body: 'Line comment 20',
        path: 'src/b.ts',
        line: null,
        commit: 'head-6',
      },
      {
        author: 'writer',
        trusted: true,
        role: 'WRITE',
        body: 'Line comment 21',
        path: 'src/a.ts',
        line: 4,
        commit: 'head-7',
      },
      {
        author: 'reader',
        trusted: false,
        role: 'READ',
        body: 'Line comment 22',
        path: 'src/app.ts',
        line: 9,
        commit: null,
      },
    ]);
    expect(sent.some((s) => s.path.includes('/reviews/13/'))).toBe(false);
    expect(sent.some((s) => s.path.includes('/reviews/14/'))).toBe(false);
  });

  it('getChangeRequest gives the latest 100 line comments, reading no older review than it needs', async () => {
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const { cli, sent } = client([
      ...pullRoutes(rawPull(7), [
        rawReview(1, 'writer', 'COMMENT', { comments_count: 3 }),
        rawReview(2, 'writer', 'COMMENT', { comments_count: 60 }),
        rawReview(3, 'writer', 'COMMENT', { comments_count: 45 }),
      ]),
      {
        path: `${API}/pulls/7/reviews/2/comments`,
        json: ids(1, 60).map((id) => rawReviewComment(id, 'writer')),
      },
      {
        path: `${API}/pulls/7/reviews/3/comments`,
        json: ids(61, 105)
          .reverse()
          .map((id) => rawReviewComment(id, 'writer')),
      },
      permission('writer', 'write'),
    ]);

    const comments = (await cli.getChangeRequest(REPO, 7)).reviewComments;
    expect(comments.map((c) => c.line)).toEqual(ids(6, 105));
    // The two newest reviews gave 100 comments already: the oldest was never asked.
    expect(sent.filter((s) => s.path.endsWith('/comments')).map((s) => s.path)).toEqual([
      `${API}/pulls/7/reviews/3/comments`,
      `${API}/pulls/7/reviews/2/comments`,
    ]);
  });

  it("getChangeRequest leaves a dismissed review's line comments out of what the rework goes by", async () => {
    const { cli, sent } = client([
      ...pullRoutes(rawPull(7), [
        rawReview(1, 'admin-user', 'REQUEST_CHANGES', { dismissed: true, comments_count: 1 }),
        rawReview(2, 'writer', 'REQUEST_CHANGES', { commit_id: 'head-7', comments_count: 1 }),
      ]),
      {
        path: `${API}/pulls/7/reviews/1/comments`,
        json: [rawReviewComment(41, 'admin-user', { body: 'Drop this file' })],
      },
      {
        path: `${API}/pulls/7/reviews/2/comments`,
        json: [rawReviewComment(42, 'writer', { body: 'Rename this' })],
      },
      permission('admin-user', 'admin'),
      permission('writer', 'write'),
    ]);

    const pr = await cli.getChangeRequest(REPO, 7);
    // The dismissed review is still listed, as dismissed, and counts for no stance.
    expect(pr.reviews.map((r) => [r.author, r.state])).toEqual([
      ['admin-user', 'dismissed'],
      ['writer', 'changes_requested'],
    ]);
    expect(pr.reviewVerdict).toBe('changes_requested');
    // Only what the standing review said on the lines is given, for the coding agent to go by.
    expect(pr.reviewComments.map((c) => [c.author, c.body])).toEqual([['writer', 'Rename this']]);
    expect(sent.some((s) => s.path.includes('/reviews/1/'))).toBe(false);
  });

  it('getChangeRequest trusts reviewers by their permission on the repo, asking once for each', async () => {
    const { cli, sent } = client([
      ...pullRoutes(rawPull(7), [
        rawReview(1, 'acme', 'APPROVED'),
        rawReview(2, 'writer', 'COMMENT', { comments_count: 2 }),
        rawReview(3, 'admin-user', 'APPROVED'),
        rawReview(4, 'reader', 'REQUEST_CHANGES'),
        rawReview(5, 'nobody', 'REQUEST_CHANGES'),
        rawReview(6, 'gone', 'REQUEST_CHANGES'),
        rawReview(7, 'Ghost', 'REQUEST_CHANGES', { user: user('Ghost', -1) }),
      ]),
      {
        path: `${API}/pulls/7/reviews/2/comments`,
        json: [rawReviewComment(30, 'writer'), rawReviewComment(31, 'nobody')],
      },
      permission('writer', 'write'),
      permission('admin-user', 'admin'),
      permission('reader', 'read'),
      permission('nobody', 'none'),
      { path: `${API}/collaborators/gone/permission`, status: 404, json: { message: 'not found' } },
    ]);

    const pr = await cli.getChangeRequest(REPO, 7);
    expect(pr.reviews.map((r) => [r.author, r.trusted, r.role])).toEqual([
      ['acme', true, 'OWNER'],
      ['writer', true, 'WRITE'],
      ['admin-user', true, 'ADMIN'],
      ['reader', false, 'READ'],
      ['nobody', false, 'NONE'],
      ['gone', false, 'NONE'],
      [null, false, 'NONE'],
    ]);
    expect(pr.reviewComments.map((c) => [c.author, c.trusted, c.role])).toEqual([
      ['writer', true, 'WRITE'],
      ['nobody', false, 'NONE'],
    ]);
    expect(sent.filter((s) => s.path.endsWith('/permission')).map((s) => s.path)).toEqual([
      `${API}/collaborators/writer/permission`,
      `${API}/collaborators/admin-user/permission`,
      `${API}/collaborators/reader/permission`,
      `${API}/collaborators/nobody/permission`,
      `${API}/collaborators/gone/permission`,
    ]);
  });

  it('closeChangeRequest comments first and then closes, leaving a closed one as it is', async () => {
    const comment = 'Closing: the Run failed\n\n<!-- ares1:comment -->';
    const { cli, sent } = client([
      { path: `${API}/pulls/3`, json: rawPull(3) },
      { method: 'POST', path: `${API}/issues/3/comments`, status: 201, json: rawComment(40) },
      { method: 'PATCH', path: `${API}/pulls/3`, status: 201, json: rawPull(3) },
      { path: `${API}/pulls/4`, json: rawPull(4, { state: 'closed' }) },
    ]);

    await cli.closeChangeRequest(REPO, 3, comment);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ['GET', `${API}/pulls/3`, undefined],
      ['POST', `${API}/issues/3/comments`, { body: comment }],
      ['PATCH', `${API}/pulls/3`, { state: 'closed' }],
    ]);

    await cli.closeChangeRequest(REPO, 4, comment);
    expect(sent.slice(3).map((s) => [s.method, s.path])).toEqual([['GET', `${API}/pulls/4`]]);
  });

  it('closeChangeRequest refuses a merged pull request before posting anything', async () => {
    const { cli, sent } = client([
      {
        path: `${API}/pulls/5`,
        json: rawPull(5, { state: 'closed', merged: true, merge_commit_sha: 'm5' }),
      },
    ]);

    expect((await giteaError(cli.closeChangeRequest(REPO, 5, 'x'))).message).toBe(
      'PR #5（acme/widgets）已经合并，不能关闭',
    );
    expect(sent).toHaveLength(1);
  });
});

describe('giteaReviewVerdict', () => {
  it("goes by each reviewer's latest approval or request for changes, whatever the case", () => {
    expect(giteaReviewVerdict([])).toBeNull();
    expect(
      giteaReviewVerdict([
        hostReview('alice', 'commented'),
        hostReview('bob', 'pending'),
        hostReview('carol', 'dismissed'),
      ]),
    ).toBeNull();
    expect(giteaReviewVerdict([hostReview('alice', 'approved')])).toBe('approved');
    expect(
      giteaReviewVerdict([
        hostReview('alice', 'changes_requested'),
        hostReview('Alice', 'approved'),
      ]),
    ).toBe('approved');
    expect(
      giteaReviewVerdict([hostReview('alice', 'approved'), hostReview('bob', 'changes_requested')]),
    ).toBe('changes_requested');
    expect(
      giteaReviewVerdict([
        hostReview('alice', 'approved'),
        hostReview('ALICE', 'changes_requested'),
      ]),
    ).toBe('changes_requested');
  });

  it('leaves comments, pending and dismissed reviews out of a stance', () => {
    expect(
      giteaReviewVerdict([
        hostReview('alice', 'changes_requested'),
        hostReview('alice', 'commented'),
        hostReview('alice', 'pending'),
      ]),
    ).toBe('changes_requested');
    // A request for changes set aside leaves the approval before it.
    expect(
      giteaReviewVerdict([hostReview('alice', 'approved'), hostReview('alice', 'dismissed')]),
    ).toBe('approved');
    expect(
      giteaReviewVerdict([hostReview('alice', 'dismissed'), hostReview('bob', 'commented')]),
    ).toBeNull();
  });
});

describe('GiteaClient CI', () => {
  const SHA = 'c0ffee0123456789abcdef0123456789abcdef01';
  const STATUS = `${API}/commits/${SHA}/status`;
  /** A commit status as Gitea gives it. */
  const status = (id: number, context: string, state: string, target_url = '') => ({
    id,
    status: state,
    target_url,
    description: '',
    url: `${BASE}/api/v1${API}/statuses/${SHA}`,
    context,
    creator: user('gitea-actions', -2),
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
  });
  /** The combined status of the commit, as Gitea answers it. */
  const combined = (statuses: unknown[] | null, state = 'failure') => ({
    state,
    sha: SHA,
    total_count: statuses?.length ?? 0,
    statuses,
    repository: null,
    commit_url: `${BASE}/api/v1${API}/commits/${SHA}`,
    url: `${BASE}/api/v1${API}/commits/${SHA}/status`,
  });
  /** The link Gitea Actions gives a job's status: relative to the Gitea's address. */
  const jobLink = (run: number, job: number) => `/acme/widgets/actions/runs/${run}/jobs/${job}`;
  /** A failed check of Gitea Actions' job 12 of run 5, as `commitChecks` gives it. */
  const actionsCheck: HostCheck = {
    name: 'CI / test (push)',
    done: true,
    failed: true,
    conclusion: 'FAILURE',
    url: `${BASE}/acme/widgets/actions/runs/5/jobs/12`,
    logRef: `5/12/${SHA}`,
  };
  const JOB = `${API}/actions/jobs/12`;
  /** Job 12 as Gitea gives it. */
  const job = (fields: Record<string, unknown> = {}) => ({
    id: 12,
    run_id: 5,
    name: 'test',
    head_sha: SHA,
    status: 'completed',
    conclusion: 'failure',
    ...fields,
  });

  it("makes the commit's statuses checks: their contexts, how they stand, links made whole", async () => {
    const { cli, sent } = client([
      {
        path: `${STATUS}?page=1&limit=50`,
        total: 8,
        json: combined([
          status(1, 'CI / build (push)', 'success', jobLink(5, 11)),
          status(2, 'CI / test (push)', 'failure', jobLink(5, 12)),
          status(3, 'CI / lint (push)', 'warning'),
          status(4, 'CI / e2e (push)', 'pending', jobLink(5, 13)),
          status(5, 'CI / docs (push)', 'running'),
          status(6, 'CI / deploy (push)', 'skipped'),
          status(7, 'woodpecker', 'error', 'https://ci.example.com/acme/widgets/7'),
          status(8, '', 'success'),
        ]),
      },
    ]);
    expect(await cli.commitChecks(REPO, SHA)).toEqual([
      {
        name: 'CI / build (push)',
        done: true,
        failed: false,
        conclusion: 'SUCCESS',
        url: `${BASE}/acme/widgets/actions/runs/5/jobs/11`,
        logRef: `5/11/${SHA}`,
      },
      actionsCheck,
      { name: 'CI / lint (push)', done: true, failed: false, conclusion: 'WARNING', url: null },
      {
        name: 'CI / e2e (push)',
        done: false,
        failed: false,
        conclusion: null,
        url: `${BASE}/acme/widgets/actions/runs/5/jobs/13`,
        logRef: `5/13/${SHA}`,
      },
      { name: 'CI / docs (push)', done: false, failed: false, conclusion: null, url: null },
      { name: 'CI / deploy (push)', done: true, failed: false, conclusion: 'SKIPPED', url: null },
      // Another CI service: its link as it gave it, no log to read.
      {
        name: 'woodpecker',
        done: true,
        failed: true,
        conclusion: 'ERROR',
        url: 'https://ci.example.com/acme/widgets/7',
      },
      // Set without a context: Gitea's own name for it.
      { name: 'default', done: true, failed: false, conclusion: 'SUCCESS', url: null },
    ]);
    expect(sent.map((s) => [s.method, s.path])).toEqual([['GET', `${STATUS}?page=1&limit=50`]]);
    expect(sent[0]?.headers.authorization).toBe(`token ${TOKEN}`);
  });

  it('keeps the latest status of each context, leaves out states it does not know, pages on', async () => {
    const { cli, sent } = client([
      {
        path: `${STATUS}?page=1&limit=50`,
        total: 52,
        json: combined([
          status(3, 'ci', 'failure'),
          status(9, 'ci', 'success'),
          status(4, 'ci', 'pending'),
          status(5, 'odd', 'exploded'),
          ...Array.from({ length: 46 }, (_, i) => status(100 + i, `job-${i}`, 'success')),
        ]),
      },
      {
        path: `${STATUS}?page=2&limit=50`,
        total: 52,
        json: combined([status(200, 'late', 'failure'), status(201, 'later', 'success')]),
      },
    ]);
    const checks = await cli.commitChecks(REPO, SHA);
    // ci once, 46 jobs, late and later; odd left out.
    expect(checks).toHaveLength(49);
    expect(checks[0]).toEqual({
      name: 'ci',
      done: true,
      failed: false,
      conclusion: 'SUCCESS',
      url: null,
    });
    expect(checks.map((c) => c.name)).not.toContain('odd');
    expect(checks.filter((c) => c.failed).map((c) => c.name)).toEqual(['late']);
    expect(sent).toHaveLength(2);
  });

  it('has no checks for a commit without statuses, whatever Gitea answers for none', async () => {
    const { cli } = client([
      { path: `${STATUS}?page=1&limit=50`, total: 0, json: combined(null, '') },
      { path: `${STATUS}?page=1&limit=50`, json: combined([], 'pending') },
      { path: `${STATUS}?page=1&limit=50`, json: {} },
    ]);
    for (let i = 0; i < 3; i++) expect(await cli.commitChecks(REPO, SHA)).toEqual([]);
  });

  it('links the jobs of a Gitea served under a path, and only those of the repo on it', async () => {
    const base = 'https://example.com/gitea';
    const { cli } = client(
      [
        {
          path: `${STATUS}?page=1&limit=50`,
          json: combined([
            status(1, 'CI / test (push)', 'failure', '/gitea/ACME/Widgets/actions/runs/5/jobs/12'),
            status(2, 'other repo', 'failure', '/gitea/acme/other/actions/runs/5/jobs/12'),
            status(
              3,
              'other site',
              'failure',
              'https://elsewhere.example/acme/widgets/actions/runs/5/jobs/12',
            ),
            status(4, 'not a job', 'failure', '/gitea/acme/widgets/actions/runs/5'),
          ]),
        },
      ],
      { base },
    );
    const checks = await cli.commitChecks(REPO, SHA);
    expect(checks.map((c) => [c.name, c.url, c.logRef])).toEqual([
      [
        'CI / test (push)',
        'https://example.com/gitea/ACME/Widgets/actions/runs/5/jobs/12',
        `5/12/${SHA}`,
      ],
      ['other repo', 'https://example.com/gitea/acme/other/actions/runs/5/jobs/12', undefined],
      ['other site', 'https://elsewhere.example/acme/widgets/actions/runs/5/jobs/12', undefined],
      ['not a job', 'https://example.com/gitea/acme/widgets/actions/runs/5', undefined],
    ]);
  });

  it('fails as every call does when the statuses cannot be read', async () => {
    const { cli } = client([
      { path: `${STATUS}?page=1&limit=50`, status: 404, json: { message: 'sha not found' } },
      { path: `${STATUS}?page=1&limit=50`, json: { statuses: [{ id: 1 }] } },
    ]);
    expect((await giteaError(cli.commitChecks(REPO, SHA))).status).toBe(404);
    expect((await giteaError(cli.commitChecks(REPO, SHA))).message).toContain('statuses.0.status');
  });

  it("reads the end of an Actions job's log once the job is the check's, without the times", async () => {
    const log = [
      '2026-12-01T10:00:00.1234567Z > npm test',
      '2026-12-01T10:00:01.0000000+08:00 FAIL test/a.test.ts',
      '2026-12-01T10:00:02Z Expected 1, received 2',
      '',
    ].join('\n');
    const { cli, sent } = client([
      { path: JOB, json: job() },
      { path: `${JOB}/logs`, text: log },
    ]);
    expect(await cli.checkLogTail(REPO, actionsCheck)).toBe(
      '> npm test\nFAIL test/a.test.ts\nExpected 1, received 2',
    );
    expect(sent.map((s) => s.path)).toEqual([JOB, `${JOB}/logs`]);
    expect(sent.every((s) => s.headers.authorization === `token ${TOKEN}`)).toBe(true);
  });

  it("reads no log of a job that is not the check's, nor of a check that leads to none", async () => {
    const { cli, sent } = client([
      // Of another run: an older Gitea links its jobs by indexes, not ids.
      { path: JOB, json: job({ run_id: 1 }) },
      // Of another commit.
      { path: JOB, json: job({ head_sha: 'beef'.repeat(10) }) },
      // Named otherwise than in the check's context.
      { path: JOB, json: job({ name: 'build' }) },
    ]);
    for (let i = 0; i < 3; i++) expect(await cli.checkLogTail(REPO, actionsCheck)).toBeNull();
    expect(sent.map((s) => s.path)).toEqual([JOB, JOB, JOB]);
    // No logRef, or one the client did not make: nothing asked.
    const { logRef: _, ...plain } = actionsCheck;
    expect(await cli.checkLogTail(REPO, plain)).toBeNull();
    expect(await cli.checkLogTail(REPO, { ...actionsCheck, logRef: '12' })).toBeNull();
    expect(await cli.checkLogTail(REPO, { ...actionsCheck, logRef: '5/12/../x' })).toBeNull();
    expect(sent).toHaveLength(3);
  });

  it('gives null rather than an error when the job or its log cannot be read, an empty log too', async () => {
    const { cli } = client([
      // A Gitea or a Forgejo without the endpoint.
      { path: JOB, status: 404, text: '404 page not found' },
      // A token that may not read the repo's Actions.
      {
        path: JOB,
        status: 403,
        json: { message: 'token does not have at least one of required scope(s)' },
      },
      { path: JOB, throws: new Error('fetch failed') },
      { path: JOB, text: '<html>proxy</html>' },
      { path: JOB, json: job() },
      { path: `${JOB}/logs`, status: 404, json: { message: 'log not found' } },
      { path: JOB, json: job() },
      { path: `${JOB}/logs`, text: '2026-12-01T10:00:00Z \n\n' },
    ]);
    for (let i = 0; i < 6; i++) expect(await cli.checkLogTail(REPO, actionsCheck)).toBeNull();
  });
});

describe('GiteaClient resolveRepo', () => {
  /** A git repo whose origin is `url`, with nothing committed. */
  const cloneWithOrigin = (url: string) => {
    const dir = tmpDir('ares1-clone-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', url);
    return dir;
  };

  it("reads owner/name from origin's https, ssh and scp-like URLs", async () => {
    const { cli } = client([]);
    for (const url of [
      'https://gitea.example.com/acme/widgets.git',
      'https://user:pw@gitea.example.com:3000/acme/widgets/',
      'ssh://git@gitea.example.com:2222/acme/widgets.git',
      'git@codeberg.org:acme/widgets.git',
    ]) {
      expect(await cli.resolveRepo(cloneWithOrigin(url))).toBe(REPO);
    }
  });

  it('leaves out the path a Gitea is served under', async () => {
    const { cli } = client([], { base: 'https://example.com/gitea' });
    expect(
      await cli.resolveRepo(cloneWithOrigin('https://example.com/gitea/acme/widgets.git')),
    ).toBe(REPO);
    expect(await cli.resolveRepo(cloneWithOrigin('git@example.com:acme/widgets.git'))).toBe(REPO);
  });

  it('fails on remotes that name no repo, without showing their credentials', async () => {
    const { cli } = client([]);
    for (const url of [
      'https://user:pw@gitea.example.com/a/b/c.git',
      '/srv/git/widgets.git',
      'https://gitea.example.com/widgets.git',
    ]) {
      const err = await giteaError(cli.resolveRepo(cloneWithOrigin(url)));
      expect(err.message).toMatch(/^从 origin 的地址读不出 Gitea 仓库（owner\/name）：/);
      expect(err.message).not.toContain('pw');
    }
    const noOrigin = tmpDir('ares1-clone-');
    git(noOrigin, 'init', '-q');
    expect((await giteaError(cli.resolveRepo(noOrigin))).message).toMatch(
      /^读取 .* 的 origin 地址失败：/,
    );
  });
});

describe('giteaGitEnv', () => {
  const url = 'https://gitea.example.com/acme/widgets.git';

  it('gives git the token as a header for the URL alone, through variables after its own', () => {
    const env = giteaGitEnv(
      {
        PATH: '/bin',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'url./srv/.insteadOf',
        GIT_CONFIG_VALUE_0: 'https://gitea.example.com/',
        GIT_CONFIG_KEY_1: 'core.quotePath',
        GIT_CONFIG_VALUE_1: 'false',
      },
      url,
      TOKEN,
    );

    expect(env).toEqual({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: 'url./srv/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://gitea.example.com/',
      GIT_CONFIG_KEY_1: 'core.quotePath',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'credential.helper',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: `http.${url}.extraHeader`,
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: `http.${url}.extraHeader`,
      GIT_CONFIG_VALUE_4: `Authorization: token ${TOKEN}`,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
    });
  });

  it('starts from the first variable when the environment has none, or a count git cannot read', () => {
    for (const count of [undefined, '', 'x']) {
      const env = giteaGitEnv(count === undefined ? {} : { GIT_CONFIG_COUNT: count }, url, TOKEN);
      expect(env.GIT_CONFIG_COUNT).toBe('3');
      expect(env.GIT_CONFIG_KEY_0).toBe('credential.helper');
      expect(env.GIT_CONFIG_VALUE_2).toBe(`Authorization: token ${TOKEN}`);
    }
  });
});

// A stand-in `git` that records how it was called (its arguments, working directory and git's
// variables of its environment) and fails as a refused push does, writing the header it was
// given into its error, as a trace of git's would.
const FAKE_GIT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const env = {};
for (const [name, value] of Object.entries(process.env)) {
  if (name.startsWith('GIT_CONFIG_') || name === 'GIT_TERMINAL_PROMPT' || name === 'GIT_ASKPASS') {
    env[name] = value;
  }
}
const call = { args: process.argv.slice(2), cwd: process.cwd(), env };
fs.appendFileSync(path.join(__dirname, 'git-calls.jsonl'), JSON.stringify(call) + '\\n');
const header = env.GIT_CONFIG_VALUE_2 ?? '';
process.stderr.write("fatal: Authentication failed (" + header + ")\\n");
process.exitCode = 128;
`;

interface GitCall {
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** A fake `git` first on PATH that always fails; returns the calls it got so far, in order. */
function fakeGit(): () => GitCall[] {
  const dir = tmpDir('ares1-git-');
  writeFile(join(dir, 'git'), FAKE_GIT);
  chmodSync(join(dir, 'git'), 0o755);
  setEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
  const record = join(dir, 'git-calls.jsonl');
  return () =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as GitCall)
      : [];
}

const GIT_URL = `${BASE}/${REPO}.git`;

/** Point URLs starting with `prefix` at `target` instead, through git's environment. */
function redirectGit(prefix: string, target: string): void {
  setEnv('GIT_CONFIG_COUNT', '1');
  setEnv('GIT_CONFIG_KEY_0', `url.${target}.insteadOf`);
  setEnv('GIT_CONFIG_VALUE_0', prefix);
}

/** An empty bare repo standing for acme/widgets on the Gitea, so no push or fetch leaves. */
function localRepo(): string {
  const remotes = tmpDir('ares1-remotes-');
  redirectGit(`${BASE}/acme/`, `${remotes}/`);
  const bare = join(remotes, 'widgets.git');
  mkdirSync(bare);
  git(bare, 'init', '-q', '--bare');
  return bare;
}

/** A commit on a new branch of the clone. */
function commitOnBranch(clone: string, branch: string, file: string): void {
  git(clone, 'checkout', '-q', '-b', branch);
  writeFile(join(clone, file), `${file}\n`);
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', file);
}

describe('GiteaClient push', () => {
  it('gives git the token in its environment, never in its arguments, and masks it in errors', async () => {
    const calls = fakeGit();
    const clone = tmpDir('ares1-clone-');
    const { cli } = client([]);

    const err = await giteaError(cli.push(clone, REPO, 'ares1/run-1'));
    expect(err.message).toBe(
      '推送 ares1/run-1 到 acme/widgets 失败：fatal: Authentication failed (Authorization: token ***)',
    );
    const [call] = calls();
    expect(call?.args).toEqual([
      'push',
      '-q',
      GIT_URL,
      'refs/heads/ares1/run-1:refs/heads/ares1/run-1',
    ]);
    expect(call?.cwd).toBe(realpathSync(clone));
    expect(call?.env).toMatchObject({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_2: `http.${GIT_URL}.extraHeader`,
      GIT_CONFIG_VALUE_2: `Authorization: token ${TOKEN}`,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
    });
    for (const arg of call?.args ?? []) expect(arg).not.toContain(TOKEN);
  });

  it('pushes the branch, and adds + to the refspec of a force push', async () => {
    const calls = fakeGit();
    const { cli } = client([]);
    await giteaError(cli.push(tmpDir(), REPO, 'ares1/run-4', { force: true }));
    await giteaError(cli.push(tmpDir(), REPO, 'ares1/run-4', { force: false }));
    expect(calls().map((c) => c.args)).toEqual([
      ['push', '-q', GIT_URL, '+refs/heads/ares1/run-4:refs/heads/ares1/run-4'],
      ['push', '-q', GIT_URL, 'refs/heads/ares1/run-4:refs/heads/ares1/run-4'],
    ]);
  });

  it('pushes to the repo, appending its header to the git config of the environment', async () => {
    const clone = initRepo();
    commitOnBranch(clone, 'ares1/run-2', 'a.txt');
    const bare = localRepo();
    const { cli } = client([]);

    await cli.push(clone, REPO, 'ares1/run-2');
    expect(git(bare, 'rev-parse', 'refs/heads/ares1/run-2')).toBe(git(clone, 'rev-parse', 'HEAD'));
    // Nothing was written into the clone's config.
    expect(git(clone, 'config', '--local', '--list')).not.toMatch(/extraheader|token/i);
  });

  it("force-pushes a Run's branch whose history was rewritten, and no other branch", async () => {
    const clone = initRepo();
    commitOnBranch(clone, 'ares1/run-3', 'a.txt');
    const bare = localRepo();
    const { cli } = client([]);
    await cli.push(clone, REPO, 'ares1/run-3');

    git(clone, 'reset', '-q', '--hard', 'HEAD~1');
    writeFile(join(clone, 'b.txt'), 'b\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'b');
    const refused = await giteaError(cli.push(clone, REPO, 'ares1/run-3'));
    expect(refused.message).toMatch(/^推送 ares1\/run-3 到 acme\/widgets 失败：/);
    await cli.push(clone, REPO, 'ares1/run-3', { force: true });
    expect(git(bare, 'rev-parse', 'refs/heads/ares1/run-3')).toBe(git(clone, 'rev-parse', 'HEAD'));

    const calls = fakeGit();
    for (const branch of ['main', 'feature/ares1/x', 'ares1']) {
      const err = await giteaError(cli.push(clone, REPO, branch, { force: true }));
      expect(err.message).toBe(`只能强制推送 ares1/ 开头的 Run 分支，不能强制推送 ${branch}`);
    }
    expect(calls()).toEqual([]);
  });

  it('fails without a token or a repo before calling git', async () => {
    const calls = fakeGit();
    const noToken = client([], { env: { PATH: process.env.PATH } });
    expect((await giteaError(noToken.cli.push(tmpDir(), REPO, 'ares1/run-5'))).message).toMatch(
      /^没有 Gitea 的 API 令牌/,
    );
    expect((await giteaError(noToken.cli.fetch(tmpDir(), REPO, 'main'))).message).toMatch(
      /^没有 Gitea 的 API 令牌/,
    );
    const { cli } = client([]);
    for (const repo of ['widgets', 'acme/sub/widgets']) {
      const message = `Gitea 仓库应写作 owner/name：${repo}`;
      expect((await giteaError(cli.push(tmpDir(), repo, 'ares1/run-5'))).message).toBe(message);
      expect((await giteaError(cli.fetch(tmpDir(), repo, 'main'))).message).toBe(message);
    }
    expect(calls()).toEqual([]);
  });
});

describe('GiteaClient fetch', () => {
  it('asks ls-remote only after a failed fetch, the token masked in the error', async () => {
    const calls = fakeGit();
    const clone = tmpDir('ares1-clone-');
    const { cli } = client([]);

    const err = await giteaError(cli.fetch(clone, REPO, 'main'));
    expect(err.message).toBe(
      '从 acme/widgets 拉取 main 失败：fatal: Authentication failed (Authorization: token ***)',
    );
    expect(calls().map((c) => c.args)).toEqual([
      ['fetch', '-q', '--no-tags', GIT_URL, 'refs/heads/main'],
      ['ls-remote', '--heads', GIT_URL, 'refs/heads/main'],
    ]);
  });

  it("returns the commit of Gitea's branch and moves no local ref", async () => {
    const bare = localRepo();
    const theirs = initRepo();
    writeFile(join(theirs, 'b.txt'), 'b\n');
    git(theirs, 'add', '-A');
    git(theirs, 'commit', '-q', '-m', 'b');
    git(theirs, 'push', '-q', bare, 'main');
    const remote = git(theirs, 'rev-parse', 'main');

    const clone = initRepo();
    const local = git(clone, 'rev-parse', 'main');
    const refs = git(clone, 'for-each-ref');
    const { cli } = client([]);
    expect(await cli.fetch(clone, REPO, 'main')).toBe(remote);
    expect(git(clone, 'cat-file', '-t', remote)).toBe('commit');
    expect(git(clone, 'rev-parse', 'main')).toBe(local);
    expect(git(clone, 'for-each-ref')).toBe(refs);
  });

  it('returns null when Gitea has no such branch, as in a new, empty repo', async () => {
    const bare = localRepo();
    const clone = initRepo();
    const { cli } = client([]);

    expect(await cli.fetch(clone, REPO, 'main')).toBeNull();
    git(initRepo(), 'push', '-q', bare, 'main:other');
    expect(await cli.fetch(clone, REPO, 'main')).toBeNull();
  });
});

/**
 * A Gitea stand-in on 127.0.0.1 that turns down whatever git sends: `auth` holds the
 * Authorization header of each request that had one.
 */
async function refusingGitea() {
  const auth: string[] = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization) auth.push(req.headers.authorization);
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Gitea"' });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    auth,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('GiteaClient credentials with git', () => {
  it('has git send the token as its only Authorization, keeping it out of config and errors', async () => {
    setEnv('LC_ALL', 'C');
    setEnv('LANGUAGE', undefined);
    setEnv('NO_PROXY', '*');
    setEnv('no_proxy', '*');
    const server = await refusingGitea();
    try {
      const clone = initRepo();
      // A helper and a header of the clone's own config, as a keychain's would be: git uses
      // neither.
      const asked = join(tmpDir('ares1-helper-'), 'asked');
      git(
        clone,
        'config',
        'credential.helper',
        `!f() { touch '${asked}'; echo username=me; echo password=other; }; f`,
      );
      git(clone, 'config', 'http.extraHeader', 'Authorization: Basic b3RoZXI6b3RoZXI=');
      const cli = new GiteaClient({ url: server.url, tokenEnv: 'GITEA_TOKEN' });

      const pushed = await giteaError(cli.push(clone, REPO, 'main'));
      const fetched = await giteaError(cli.fetch(clone, REPO, 'main'));
      expect(pushed.message).toMatch(/^推送 main 到 acme\/widgets 失败：/);
      expect(fetched.message).toMatch(/^从 acme\/widgets 拉取 main 失败：/);

      expect(server.auth.length).toBeGreaterThan(0);
      expect(new Set(server.auth)).toEqual(new Set([`token ${TOKEN}`]));
      expect(existsSync(asked)).toBe(false);
      for (const err of [pushed, fetched]) expect(err.message).not.toContain(TOKEN);
      expect(git(clone, 'config', '--local', '--list')).not.toContain(TOKEN);
    } finally {
      await server.close();
    }
  });
});

/**
 * A Gitea stand-in on 127.0.0.1 that answers GETs of the paths of `answers` with their JSON, and
 * 404 to anything else; `requests` holds what it was asked, with the Authorization header.
 */
async function giteaServer(answers: Record<string, unknown>) {
  const requests: { method: string; url: string; auth: string | null }[] = [];
  const server = createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      auth: req.headers.authorization ?? null,
    });
    const answer = req.method === 'GET' ? answers[req.url ?? ''] : undefined;
    res.writeHead(answer === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer ?? { message: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('CodeHostFactory for Gitea', () => {
  /** The settings of the Master's config a Gitea client is made with. */
  const settings = (url: string, tokenEnv = 'GITEA_TOKEN', account?: string): CodeHostConfig => ({
    bins: {},
    gitea: {
      url,
      token_env: tokenEnv,
      ...(account ? { account } : {}),
      poll_minutes: 5,
      repos: {},
    },
  });

  it('makes a Gitea client talking to the configured address with the token, as the account', async () => {
    setEnv('CODEBERG_TOKEN', 'cb-token');
    const server = await giteaServer({ '/gitea/api/v1/user': user('ares1-bot') });
    try {
      const hosts = new CodeHostFactory();
      const host = hosts.get(
        settings(`${server.url}/gitea`, 'CODEBERG_TOKEN', 'ares1-bot'),
        'gitea',
      );

      expect(host).toBeInstanceOf(GiteaClient);
      expect(await host.viewer()).toBe('ares1-bot');
      expect(server.requests).toEqual([
        { method: 'GET', url: '/gitea/api/v1/user', auth: 'token cb-token' },
      ]);
      // The account is checked against the token's.
      const other = hosts.get(settings(`${server.url}/gitea`, 'CODEBERG_TOKEN', 'alice'), 'gitea');
      expect((await giteaError(other.viewer())).message).toBe(
        'Gitea 令牌（CODEBERG_TOKEN）属于账号 ares1-bot，不是配置的 alice',
      );
    } finally {
      await server.close();
    }
  });

  it('gives the same client while its settings stay, and a new one once they change', () => {
    const hosts = new CodeHostFactory();
    const first = hosts.get(settings('https://codeberg.org'), 'gitea');

    expect(hosts.get(settings('https://codeberg.org'), 'gitea')).toBe(first);
    // Settings the client is not made with leave it as it is.
    expect(
      hosts.get(
        {
          bins: { gh: '/opt/gh' },
          gitea: {
            url: 'https://codeberg.org',
            token_env: 'GITEA_TOKEN',
            poll_minutes: 1,
            repos: {},
          },
        },
        'gitea',
      ),
    ).toBe(first);

    const changes = [
      settings('https://gitea.example.com'),
      settings('https://gitea.example.com', 'FORGE_TOKEN'),
      settings('https://gitea.example.com', 'FORGE_TOKEN', 'ares1-bot'),
    ];
    let previous = first;
    for (const changed of changes) {
      const next = hosts.get(changed, 'gitea');
      expect(next).toBeInstanceOf(GiteaClient);
      expect(next).not.toBe(previous);
      expect(hosts.get(changed, 'gitea')).toBe(next);
      previous = next;
    }
  });

  it('keeps each platform its own client', () => {
    const hosts = new CodeHostFactory();
    const config: CodeHostConfig = {
      bins: { gh: '/opt/gh', glab: '/opt/glab' },
      github: { poll_minutes: 5, repos: {} },
      gitlab: { host: 'gitlab.com', poll_minutes: 5, repos: {} },
      gitea: { url: 'https://codeberg.org', token_env: 'GITEA_TOKEN', poll_minutes: 5, repos: {} },
    };
    const hub = hosts.get(config, 'github');
    const lab = hosts.get(config, 'gitlab');
    const tea = hosts.get(config, 'gitea');
    expect(hub).toBeInstanceOf(GhCli);
    expect(lab).toBeInstanceOf(GlabCli);
    expect(tea).toBeInstanceOf(GiteaClient);
    expect(hosts.get(config, 'github')).toBe(hub);
    expect(hosts.get(config, 'gitlab')).toBe(lab);
  });

  it('fails clearly when config.yaml has no gitea section', () => {
    const hosts = new CodeHostFactory();
    expect(() => hosts.get({ bins: {} }, 'gitea')).toThrow(GiteaError);
    expect(() => hosts.get({ bins: {} }, 'gitea')).toThrow(
      'config.yaml 里没有 gitea 段：不知道连接哪个 Gitea，请先写上 gitea.url',
    );
    // A section written since makes the client.
    expect(hosts.get(settings('https://codeberg.org'), 'gitea')).toBeInstanceOf(GiteaClient);
  });
});

describe('GiteaClient in English', () => {
  it('writes its errors without Chinese', async () => {
    setLang('en');
    const calls = fakeGit();
    const { cli } = client(
      [
        { path: '/user', status: 401, json: { message: 'token is required' } },
        { path: '/user', json: user('alice') },
        { path: '/user', text: '<html>proxy</html>' },
        { path: '/user', json: {} },
        {
          path: `${API}/pulls/5`,
          json: rawPull(5, { state: 'closed', merged: true, merge_commit_sha: 'm5' }),
        },
      ],
      { account: 'ares1-bot' },
    );
    const noToken = client([], { env: {} });

    const messages = [
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
      (await giteaError(cli.viewer())).message,
      (await giteaError(noToken.cli.viewer())).message,
      (await giteaError(cli.getIssue('widgets', 1))).message,
      (await giteaError(cli.closeChangeRequest(REPO, 5, 'Closing'))).message,
      (await giteaError(cli.commitChecks(REPO, 'abc'))).message,
      (await giteaError(cli.push(tmpDir(), REPO, 'main', { force: true }))).message,
      (await giteaError(cli.push(tmpDir(), REPO, 'ares1/run-1'))).message,
      (await giteaError(cli.fetch(tmpDir(), REPO, 'main'))).message,
      (await giteaError(cli.resolveRepo(tmpDir()))).message,
      (() => {
        try {
          new CodeHostFactory().get({ bins: {} }, 'gitea');
        } catch (err) {
          return (err as Error).message;
        }
        return '';
      })(),
    ];
    expect(messages.slice(0, 8)).toEqual([
      'Gitea API GET /user failed: HTTP 401: {"message":"token is required"}',
      'The Gitea token (GITEA_TOKEN) belongs to alice, not to the configured ares1-bot',
      'Gitea API GET /user returned no JSON: <html>proxy</html>',
      'Gitea API GET /user returned data it cannot read (login): {}',
      'No Gitea API token: the environment variable GITEA_TOKEN is not set (gitea.token_env in config.yaml)',
      'A Gitea repo is named owner/name: widgets',
      'Pull request #5 of acme/widgets is merged and cannot be closed',
      // The fake Gitea has no answer for it.
      'Gitea API GET /repos/acme/widgets/commits/abc/status?page=1&limit=50 failed: HTTP 501: fake gitea: no answer for GET /repos/acme/widgets/commits/abc/status?page=1&limit=50',
    ]);
    // The push, the fetch with its ls-remote, and reading the origin.
    expect(calls()).toHaveLength(4);
    for (const message of messages) {
      expect(message).not.toBe('');
      expect(message).not.toMatch(CJK);
    }
  });
});
