import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake.js';
import {
  authFromText,
  failureFromText,
  trialFailureKind,
  unreachableFromText,
} from '../src/adapters/rate-limit.js';
import type { AgentResult } from '../src/adapters/types.js';
import { tmpDir } from './helpers.js';

/** The error the Claude Code CLI printed while this machine's network was refused (2026-12-02). */
const CLAUDE_BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed ...";

describe('authFromText', () => {
  it('recognizes the ways CLIs say they are not logged in or their account may not go on', () => {
    for (const text of [
      // Claude Code
      'Invalid API key · Please run /login',
      'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}} · Please run /login',
      'API Error: 403 {"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}',
      'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not supported."}}',
      'permission_error: Your API key does not have permission to use the specified resource.',
      'PermissionDeniedError: 403',
      'OAuth token has expired. Please obtain a new token or refresh your existing token.',
      'Run /login to sign in again.',
      // Codex
      'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
      'unexpected status 403 Forbidden: {"error":{"message":"You do not have access to this model"}}',
      'Not logged in. Please run `codex login` first.',
      'Your access token expired, please re-login',
      'Error: token expired',
      'refresh token is expired',
      // cursor-agent
      "Error: Authentication required. Please run 'cursor-agent login' first, or set CURSOR_API_KEY.",
      'ConnectError: [unauthenticated] Error',
      'Not authenticated',
      // codes and words as they are written
      'HTTP 403',
      'HTTP/1.1 403 Forbidden',
      'status code 403',
      '{"statusCode":403}',
      'HTTP 401',
      'Error: unauthorized',
      'Forbidden',
      'Please log in to continue.',
      'please login',
      // Chinese
      '未登录，请先登录',
      '请重新登录',
      '登录已过期',
      '登录状态失效',
    ]) {
      expect(authFromText(text), text).toBe(true);
    }
  });

  it("does not take the network's 403 for the account's: it stays unreachable", () => {
    expect(authFromText(CLAUDE_BLOCKED)).toBe(false);
    expect(unreachableFromText(CLAUDE_BLOCKED)).toBe(true);
    expect(failureFromText(CLAUDE_BLOCKED)).toEqual({ errorKind: 'unreachable' });
    expect(trialFailureKind({ status: 'failed', error: CLAUDE_BLOCKED })).toBe('unreachable');
    // A login error beside a network error is the login's.
    expect(authFromText('Invalid API key\nError: read ECONNRESET')).toBe(true);
  });

  it('does not take 401 or 403 inside other numbers, or away from HTTP, status or API Error', () => {
    for (const text of [
      'Error at line 403',
      'at Object.<anonymous> (/src/code/file.js:403:12)',
      'wrote 403 lines',
      'exit code 403',
      'HTTP 4030',
      'status 1403',
      'API Error: 4010',
      'issue #401 is closed',
    ]) {
      expect(authFromText(text), text).toBe(false);
    }
  });

  it('does not take other failures, or a login page in a URL, for one', () => {
    for (const text of [
      undefined,
      '',
      '   ',
      'There is an issue with the selected model',
      'Cannot use this model: grok-4.7-high. Available models: auto',
      'HTTP 500 Internal Server Error',
      'API Error: Connection error.',
      'usage limit reached',
      'see https://example.com/login for the docs',
      'GET /api/login returned 200',
      'Error: EACCES: permission denied, open /tmp/x',
      'Please check the logs',
      'please log into the dashboard first',
    ]) {
      expect(authFromText(text), String(text)).toBe(false);
    }
  });

  it('leaves the rules of unreachableFromText as they were: a 403 is still not one of its logins', () => {
    // 403 and forbidden are not in LOGIN_PATTERNS, so a network error beside them is unreachable.
    expect(unreachableFromText('HTTP 403 Forbidden\nError: read ECONNRESET')).toBe(true);
    expect(authFromText('HTTP 403 Forbidden\nError: read ECONNRESET')).toBe(false);
  });
});

describe('trialFailureKind', () => {
  const failed = (extra: Partial<AgentResult> = {}) => ({ status: 'failed' as const, ...extra });

  it('is undefined when the CLI finished the task', () => {
    expect(trialFailureKind({ status: 'completed' })).toBeUndefined();
    expect(trialFailureKind({ status: 'completed', error: 'Invalid API key' })).toBeUndefined();
  });

  it('is timeout when it ran out of time, whatever the error says', () => {
    expect(trialFailureKind({ status: 'timeout', error: '执行超时' })).toBe('timeout');
    expect(trialFailureKind({ status: 'timeout', error: 'Invalid API key' })).toBe('timeout');
  });

  it('is not_installed when the executable does not exist', () => {
    expect(trialFailureKind(failed({ notInstalled: true, error: '无法启动 claude：…' }))).toBe(
      'not_installed',
    );
    // Not from the text, which is in the Master's language.
    expect(trialFailureKind(failed({ error: 'Cannot start claude: spawn claude ENOENT' }))).toBe(
      'failed',
    );
  });

  it("takes the adapter's kind first, then the one the error text tells", () => {
    expect(trialFailureKind(failed({ errorKind: 'rate_limited', error: 'HTTP 401' }))).toBe(
      'rate_limited',
    );
    expect(trialFailureKind(failed({ errorKind: 'unreachable', error: 'Invalid API key' }))).toBe(
      'unreachable',
    );
    expect(trialFailureKind(failed({ error: "You've hit your usage limit" }))).toBe('rate_limited');
    expect(trialFailureKind(failed({ error: 'HTTP 403 rate limit exceeded' }))).toBe(
      'rate_limited',
    );
    expect(trialFailureKind(failed({ error: 'TypeError: fetch failed' }))).toBe('unreachable');
  });

  it('is auth for a login or permission error', () => {
    expect(trialFailureKind(failed({ error: 'Invalid API key · Please run /login' }))).toBe('auth');
    expect(trialFailureKind(failed({ error: 'unexpected status 403 Forbidden' }))).toBe('auth');
    expect(trialFailureKind(failed({ error: '未登录' }))).toBe('auth');
  });

  it('is failed for any other failure, or a stop', () => {
    expect(trialFailureKind(failed({ error: 'There is an issue with the selected model' }))).toBe(
      'failed',
    );
    expect(trialFailureKind(failed())).toBe('failed');
    expect(trialFailureKind({ status: 'stopped' })).toBe('failed');
  });
});

describe('FakeAdapter', () => {
  it('carries notInstalled from its script into the result', async () => {
    const dir = tmpDir('ares1-fake-');
    const fake = new FakeAdapter(() => ({ status: 'failed', error: 'x', notInstalled: true }));
    const result = await fake.start({
      workdir: dir,
      prompt: 'p',
      model: 'm',
      permission: 'safe',
      timeoutMs: 1000,
      extraArgs: [],
      env: {},
      logPath: join(dir, 'a.jsonl'),
    }).result;
    expect(result).toMatchObject({ status: 'failed', notInstalled: true });
    expect(trialFailureKind(result)).toBe('not_installed');

    fake.setScript(() => ({ status: 'failed', error: 'x' }));
    const other = await fake.start({
      workdir: dir,
      prompt: 'p',
      model: 'm',
      permission: 'safe',
      timeoutMs: 1000,
      extraArgs: [],
      env: {},
      logPath: join(dir, 'b.jsonl'),
    }).result;
    expect(other).not.toHaveProperty('notInstalled');
  });
});
