import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, knownRepoSource, withKnownSources } from './api.js';
import { loginNeeded, loginSucceeded } from './session.js';

afterEach(() => vi.unstubAllGlobals());

/** fetch answering every request with `body` as JSON and `status`, recording what it was sent. */
function answer(status: number, body: unknown) {
  const sent: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return sent;
}

async function thrown(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected an ApiError');
}

describe('setting where a repo gets its requirements', () => {
  it('PUTs the body to the repo', async () => {
    const sent = answer(200, { language: 'zh' });
    const view = await api.setRepoSource('repo 1', { platform: 'backlog', template: 'dev' });
    expect(view).toEqual({ language: 'zh' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('/api/repos/repo%201/source');
    expect(sent[0]?.init.method).toBe('PUT');
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      platform: 'backlog',
      template: 'dev',
    });
  });

  it("carries a 400's problems one by one", async () => {
    answer(400, { error: '设置有问题：a；b', problems: ['a', 'b', 3] });
    const err = await thrown(api.setRepoSource('r', { platform: 'none' }));
    expect(err).toMatchObject({ message: '设置有问题：a；b', status: 400, problems: ['a', 'b'] });
  });

  it('has no problems when the answer lists none', async () => {
    answer(409, { error: '配置现在加载不了' });
    const err = await thrown(api.setRepoSource('r', { platform: 'none' }));
    expect(err).toMatchObject({ message: '配置现在加载不了', status: 409, problems: [] });
  });
});

describe('where each repo gets its requirements, as the configuration tells it', () => {
  const settings = { template: 'dev', push: false };
  const gitea = {
    source: 'gitea',
    url: 'https://codeberg.org',
    issuesRepo: 'org/app',
    settings: { ...settings, deliver: 'push', watch_ci: false },
  };

  it('keeps every source it can show, Gitea with its address among them', async () => {
    const repoSources = {
      hub: { source: 'github', issuesRepo: null, settings },
      lab: { source: 'gitlab', host: 'gitlab.com', issuesRepo: 'g/lab', settings },
      tea: gitea,
      local: { source: 'backlog', settings },
    };
    const sent = answer(200, { language: 'zh', repoSources });
    expect(await api.config()).toEqual({ language: 'zh', repoSources });
    expect(sent[0]?.url).toBe('/api/config');
  });

  it("leaves out those it cannot show, as repos of no source, from GET and PUT's answers", async () => {
    const repoSources = {
      tea: gitea,
      // A Gitea without an address it could link to, or with one of another scheme.
      noUrl: { ...gitea, url: undefined },
      ftp: { ...gitea, url: 'ftp://codeberg.org' },
      noRepo: { ...gitea, issuesRepo: '' },
      noHost: { source: 'gitlab', issuesRepo: 'g/lab', settings },
      // A source of a Master newer than the dashboard.
      later: { source: 'forge', settings },
      bare: { source: 'backlog' },
      junk: 'gitea',
    };
    answer(200, { language: 'zh', repoSources });
    expect((await api.config()).repoSources).toEqual({ tea: gitea });
    answer(200, { language: 'zh', repoSources });
    const saved = await api.setRepoSource('r', { platform: 'none' });
    expect(saved.repoSources).toEqual({ tea: gitea });
    expect(knownRepoSource(gitea)).toBe(true);
    expect(knownRepoSource({ ...gitea, url: 'http://10.0.0.5:3000' })).toBe(true);
    expect(knownRepoSource(null)).toBe(false);
  });

  it('keeps a repo named like an object property a key of its own', () => {
    const view = withKnownSources({ repoSources: JSON.parse('{"__proto__": {}, "tea": {}}') });
    expect(Object.keys(view.repoSources ?? {})).toEqual([]);
    const kept = withKnownSources({
      repoSources: JSON.parse(`{"__proto__": ${JSON.stringify(gitea)}}`),
    });
    expect(Object.hasOwn(kept.repoSources ?? {}, '__proto__')).toBe(true);
  });
});

describe('Gitea issues', () => {
  it('reads and polls them at their own paths', async () => {
    const sent = answer(200, { platform: 'gitea', enabled: true, repos: [] });
    expect(await api.gitea()).toMatchObject({ platform: 'gitea' });
    await api.giteaPoll();
    expect(sent.map((s) => [s.init.method ?? 'GET', s.url])).toEqual([
      ['GET', '/api/gitea'],
      ['POST', '/api/gitea/poll'],
    ]);
  });
});

describe('changing agents', () => {
  const saved = { agents: [], uses: { templates: [], scouts: [] }, notice: null, warnings: [] };

  it('POSTs a new agent, PUTs an entry and DELETEs one, by id', async () => {
    const sent = answer(200, saved);
    expect(await api.createAgent({ id: 'codex', cli: 'codex', model: 'gpt-5.5' })).toEqual(saved);
    await api.updateAgent('my agent', { cli: 'codex', model: 'gpt-5.5', enabled: false });
    await api.deleteAgent('my agent');
    expect(sent.map((s) => [s.init.method, s.url])).toEqual([
      ['POST', '/api/agents'],
      ['PUT', '/api/agents/my%20agent'],
      ['DELETE', '/api/agents/my%20agent'],
    ]);
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      id: 'codex',
      cli: 'codex',
      model: 'gpt-5.5',
    });
    expect(JSON.parse(String(sent[1]?.init.body))).toEqual({
      cli: 'codex',
      model: 'gpt-5.5',
      enabled: false,
    });
    expect(sent[2]?.init.body).toBeUndefined();
  });

  it('carries where an agent is used when deleting it is refused', async () => {
    const uses = {
      templates: [
        { repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] },
        { repo: 'demo', file: 7, template: null, stages: [] },
      ],
      scouts: [
        { repo: 'demo', source: 'backlog', fallback: false },
        { repo: 'x', source: 'svn', fallback: false },
        { repo: 'y', source: 'github' },
        { repo: 'z', source: 'gitlab', fallback: true },
      ],
    };
    answer(409, { error: '还在用', uses });
    const err = await thrown(api.deleteAgent('coder'));
    expect(err).toMatchObject({ message: '还在用', status: 409, problems: [] });
    expect(err.uses).toEqual({
      templates: [{ repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] }],
      scouts: [
        { repo: 'demo', source: 'backlog', fallback: false },
        { repo: 'z', source: 'gitlab', fallback: true },
      ],
    });
  });

  it('has no uses on other answers', async () => {
    answer(409, { error: '配置现在加载不了' });
    expect((await thrown(api.deleteAgent('coder'))).uses).toBeNull();
    answer(400, { error: '设置有问题', problems: ['a'], uses: { templates: [], scouts: [] } });
    expect((await thrown(api.updateAgent('coder', { cli: 'x', model: 'y' }))).uses).toBeNull();
  });
});

describe('trying an agent', () => {
  it('POSTs no body to the agent by id and answers how the trial went', async () => {
    const result = { ok: false, durationMs: 1200, kind: 'auth', message: '401 Unauthorized' };
    const sent = answer(200, result);
    expect(await api.trialAgent('my agent')).toEqual(result);
    expect(sent.map((s) => [s.init.method, s.url])).toEqual([
      ['POST', '/api/agents/my%20agent/trial'],
    ]);
    expect(sent[0]?.init.body).toBeUndefined();
  });

  it('throws the 409 of a trial under way with its reason', async () => {
    answer(409, { error: 'Agent coder 正在试跑，等这次跑完再试' });
    const err = await thrown(api.trialAgent('coder'));
    expect(err).toMatchObject({ message: 'Agent coder 正在试跑，等这次跑完再试', status: 409 });
  });
});

describe('logging in', () => {
  afterEach(() => loginSucceeded());

  it('reads the session, logs in with the token and out again', async () => {
    const sent = answer(200, { local: false, loggedIn: true });
    expect(await api.session()).toEqual({ local: false, loggedIn: true });
    await api.login('the-token');
    await api.logout();
    expect(sent.map((s) => [s.init.method, s.url])).toEqual([
      ['GET', '/api/session'],
      ['POST', '/api/session'],
      ['DELETE', '/api/session'],
    ]);
    expect(JSON.parse(String(sent[1]?.init.body))).toEqual({ token: 'the-token' });
    expect(loginNeeded()).toBeNull();
  });

  it('needs a login after a 401 that asks for one, and throws all the same', async () => {
    answer(401, { error: '需要登录', login: true, reason: 'no_token' });
    const err = await thrown(api.runs());
    expect(err).toMatchObject({ message: '需要登录', status: 401, loginReason: 'no_token' });
    expect(loginNeeded()).toBe('no_token');
  });

  it('needs no login after other refusals', async () => {
    answer(401, { error: 'Unauthorized' });
    expect(await thrown(api.runs())).toMatchObject({ status: 401, loginReason: null });
    answer(403, { error: '只能在 Master 所在的机器上换访问令牌' });
    expect(await thrown(api.runs())).toMatchObject({ status: 403, loginReason: null });
    expect(loginNeeded()).toBeNull();
  });

  it("carries a 429's wait", async () => {
    answer(429, { error: '访问令牌输错太多次，请 8 秒后再试', retryAfterMs: 8000 });
    expect(await thrown(api.login('wrong'))).toMatchObject({ status: 429, retryAfterMs: 8000 });
    answer(429, { error: 'Slow down', retryAfterMs: 'soon' });
    expect(await thrown(api.login('wrong'))).toMatchObject({ status: 429, retryAfterMs: null });
    answer(400, { error: 'x', retryAfterMs: 8000 });
    expect(await thrown(api.login('wrong'))).toMatchObject({ status: 400, retryAfterMs: null });
  });

  it('keeps a login made while a request was on its way', async () => {
    let refuse: (res: Response) => void = () => {};
    vi.stubGlobal('fetch', () => new Promise<Response>((r) => (refuse = r)));
    const pending = thrown(api.runs());
    loginSucceeded();
    refuse(
      new Response(JSON.stringify({ error: 'x', login: true, reason: 'login' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect((await pending).status).toBe(401);
    expect(loginNeeded()).toBeNull();
  });
});
