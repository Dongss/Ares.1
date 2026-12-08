import { describe, expect, it } from 'vitest';
import { failureFromText, unreachableFromText } from '../src/adapters/rate-limit.js';

/** The error the Claude Code CLI printed while this machine's network was refused (2026-12-02). */
const CLAUDE_BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed ...";

describe('unreachableFromText', () => {
  it("recognizes Claude Code's errors when its API cannot be reached or is overloaded", () => {
    for (const text of [
      CLAUDE_BLOCKED,
      'API Error: Connection error.',
      'API Error: Request timed out.',
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      'API Error: Repeated 529 Overloaded errors',
      'API Error: 503 upstream connect error or disconnect/reset before headers. reset reason: connection failure',
      'API Error: 502 Bad Gateway',
      'APIConnectionError: Connection error.',
      'APIConnectionTimeoutError: Request timed out.',
      'TypeError: fetch failed',
      'Error: connect ECONNREFUSED 127.0.0.1:443',
      'Error: read ECONNRESET',
      'Error: connect ETIMEDOUT 160.79.104.10:443',
      'Error: getaddrinfo EAI_AGAIN api.anthropic.com',
    ]) {
      expect(unreachableFromText(text), text).toBe(true);
    }
  });

  it("recognizes Codex's errors when its API cannot be reached or is down", () => {
    for (const text of [
      'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
      'Reconnecting... 5/5 (stream disconnected before completion: Transport error: network error: error decoding response body)',
      'error sending request for url (https://api.openai.com/v1/responses): client error (Connect): tcp connect error: Connection refused (os error 61)',
      'unexpected status 503 Service Unavailable: upstream connect error or disconnect/reset before headers',
      'unexpected status 502 Bad Gateway: <html>',
      'unexpected status 504 Gateway Timeout',
      'exceeded retry limit, last status: 503 Service Unavailable',
    ]) {
      expect(unreachableFromText(text), text).toBe(true);
    }
  });

  it("recognizes cursor-agent's errors when its API cannot be reached", () => {
    for (const text of [
      'ConnectError: [unavailable] getaddrinfo ENOTFOUND api2.cursor.sh',
      'ConnectError: [internal] read ECONNRESET',
      'ConnectError: [deadline_exceeded] connect ETIMEDOUT 104.18.19.125:443',
      'Error: getaddrinfo ENOTFOUND api2.cursor.sh',
      'ConnectError: [unavailable] HTTP 503 Service Unavailable',
    ]) {
      expect(unreachableFromText(text), text).toBe(true);
    }
  });

  it("recognizes Gemini CLI's errors when its API cannot be reached or is overloaded", () => {
    for (const text of [
      '[API Error: exception TypeError: fetch failed sending request]',
      '[API Error: request to https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse failed, reason: connect ECONNREFUSED 142.250.72.10:443]',
      'request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com',
      '[API Error: The model is overloaded. Please try again later.]',
      '[API Error: The service is currently unavailable. (Status: UNAVAILABLE)]',
      '{"error":{"code":503,"message":"The service is currently unavailable.","status":"UNAVAILABLE"}}',
    ]) {
      expect(unreachableFromText(text), text).toBe(true);
    }
  });

  it('takes UNAVAILABLE for a status only in capitals, after the word status', () => {
    for (const text of [
      'Feature status: unavailable',
      'The UNAVAILABLE flag is set',
      'The model is overloading the parser',
    ]) {
      expect(unreachableFromText(text), text).toBe(false);
    }
  });

  it('reads 5xx codes the ways they are written, case-insensitively', () => {
    for (const text of [
      'HTTP 503',
      'HTTP/1.1 502 Bad Gateway',
      'HTTP error 504',
      'Request failed with status code 503',
      'status: 529',
      '{"statusCode":502,"message":"bad gateway"}',
      'API Error (529)',
      'connect econnrefused 127.0.0.1:443',
      'the network this request came from isn’t allowed',
      'Your network is not allowed to reach this API',
    ]) {
      expect(unreachableFromText(text), text).toBe(true);
    }
  });

  it('does not take other failures, login and permission errors, or bare 401 and 403 for one', () => {
    for (const text of [
      undefined,
      '',
      '   ',
      'Cannot use this model: grok-4.7-high. Available models: auto',
      'There is an issue with the selected model',
      'Internal server error',
      'stream error: Internal server error',
      'HTTP 500 Internal Server Error',
      'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
      'HTTP 403 Forbidden',
      'API Error: 403 {"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}',
      'permission_error: Your API key does not have permission to use the specified resource.',
      'HTTP 401',
      'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}} · Please run /login',
      'Invalid API key · Please run /login',
      'Error: unauthorized',
      'not logged in',
      'Error: thread/resume: thread/resume failed: no rollout found for thread id x (code -32600)',
      'Connection error',
      'Database connection error',
      'Request timed out',
    ]) {
      expect(unreachableFromText(text), String(text)).toBe(false);
    }
  });

  it('does not take a network error beside a login error for one', () => {
    for (const text of [
      'stream disconnected before completion\nunexpected status 401 Unauthorized',
      'fetch failed; authentication failed',
      'Invalid API key\nError: read ECONNRESET',
    ]) {
      expect(unreachableFromText(text), text).toBe(false);
    }
  });

  it('leaves quotas and rate limits to rateLimitFromText, even beside a network error', () => {
    for (const text of [
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
      'usage limit reached',
      'Error: unexpected status 429 Too Many Requests',
      'Quota exceeded. Check your plan and billing details.',
      'exceeded retry limit, last status: 429 Too Many Requests',
      'Reconnecting... 5/5 (stream disconnected before completion)\nusage limit reached',
      'ConnectError: [resource_exhausted] Error: read ECONNRESET; rate limit exceeded',
    ]) {
      expect(unreachableFromText(text), text).toBe(false);
      expect(failureFromText(text).errorKind, text).toBe('rate_limited');
    }
  });

  it('does not take 5xx codes inside other numbers, or away from HTTP, status or API Error', () => {
    for (const text of [
      'HTTP 5290',
      'status 5030',
      'status 1503',
      'API Error: 5020',
      'Error at line 503',
      'at Object.<anonymous> (/src/code/file.js:529:12)',
      'wrote 504 lines',
      'exit code 503',
    ]) {
      expect(unreachableFromText(text), text).toBe(false);
    }
  });

  it("does not take an agent's talk of networks for one", () => {
    for (const text of [
      'Added a retry for connection errors and timeouts in the HTTP client.',
      'The network request is cached now, so the tests run offline.',
      'Handled HTTP errors from the server and fixed the overload resolution in the parser.',
      'The service returns 503 when it is down; the dashboard shows a banner then.',
    ]) {
      expect(unreachableFromText(text), text).toBe(false);
    }
  });
});

describe('failureFromText', () => {
  it('tells a rate limit, with its reset time, from an unreachable API, from neither', () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    expect(failureFromText(`usage limit reached, resets at ${at}`)).toEqual({
      errorKind: 'rate_limited',
      retryAt: at,
    });
    expect(failureFromText('HTTP 429')).toEqual({ errorKind: 'rate_limited' });
    expect(failureFromText(CLAUDE_BLOCKED)).toEqual({ errorKind: 'unreachable' });
    expect(failureFromText('There is an issue with the selected model')).toEqual({});
    expect(failureFromText(undefined)).toEqual({});
  });
});
