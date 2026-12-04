import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  API_TOKEN_FILE,
  ApiTokenCache,
  answersAtLocalhost,
  apiTokenFile,
  clientAddress,
  ensureApiToken,
  FORWARDING_HEADERS,
  hasForwardingHeaders,
  isLocalRequest,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackListen,
  isWildcardListen,
  LOGIN_BACKOFF_MAX_MS,
  LOGIN_FAILURES_FORGET_MS,
  LoginLimiter,
  loginBackoffMs,
  MAX_LOGIN_FAILED_EVENTS_PER_HOUR,
  readApiToken,
  rotateApiToken,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  Sessions,
  tokensMatch,
} from '../src/api/auth.js';
import { homePaths } from '../src/config/load.js';
import { readRepoEnv, repoEnvFile, writeRepoEnv } from '../src/config/repo-env.js';
import { LOGIN_FAILURE_NOTIFY_AFTER } from '../src/notify/notice.js';
import { tmpDir, writeFile } from './helpers.js';

const homes: string[] = [];

afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function paths() {
  const home = tmpDir('ares1-auth-');
  homes.push(home);
  return homePaths(home);
}

/** Runs `fn` with `mask` as the umask, setting the previous one back afterwards. */
function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

const mode = (path: string) => statSync(path).mode & 0o777;

/** A clock the test moves by hand. */
function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;

describe('access token file', () => {
  it('lives in secrets/api-token, apart from the repos’ files', () => {
    const p = paths();
    expect(API_TOKEN_FILE).toBe('api-token');
    expect(apiTokenFile(p)).toBe(join(p.home, 'secrets', 'api-token'));
  });

  it('has no token before one is made', () => {
    const p = paths();
    expect(readApiToken(p)).toBeNull();
  });

  for (const umask of [0o077, 0o022, 0o277]) {
    it(`makes a 32-byte base64url token, 0600 in a 0700 directory, with umask 0${umask.toString(8)}`, () => {
      const p = paths();
      const made = withUmask(umask, () => ensureApiToken(p));
      expect(made.created).toBe(true);
      expect(made.file).toBe(apiTokenFile(p));
      expect(made.token).toMatch(BASE64URL_32);
      expect(Buffer.from(made.token, 'base64url')).toHaveLength(32);
      expect(mode(p.secretsDir)).toBe(0o700);
      expect(mode(made.file)).toBe(0o600);
      expect(readApiToken(p)).toBe(made.token);
      // No temporary file left behind.
      expect(readdirSync(p.secretsDir)).toEqual(['api-token']);
    });
  }

  it('keeps the token it has: making sure is not making anew', () => {
    const p = paths();
    const first = ensureApiToken(p);
    const again = ensureApiToken(p);
    expect(again).toEqual({ token: first.token, created: false, file: first.file });
  });

  it('narrows a token file and directory kept with wider modes', () => {
    const p = paths();
    const token = 'a'.repeat(43);
    writeFile(apiTokenFile(p), `${token}\n`);
    chmodSync(apiTokenFile(p), 0o644);
    chmodSync(p.secretsDir, 0o755);
    expect(ensureApiToken(p)).toEqual({ token, created: false, file: apiTokenFile(p) });
    expect(mode(apiTokenFile(p))).toBe(0o600);
    expect(mode(p.secretsDir)).toBe(0o700);
  });

  it('takes an empty or invalid file for no token, and replaces it when making sure', () => {
    const p = paths();
    for (const content of ['', '\n', 'short', `${'a'.repeat(42)}\n`, `${'a'.repeat(40)} b c\n`]) {
      writeFile(apiTokenFile(p), content);
      expect(readApiToken(p), JSON.stringify(content)).toBeNull();
    }
    const made = ensureApiToken(p);
    expect(made.created).toBe(true);
    expect(readFileSync(made.file, 'utf8')).toBe(`${made.token}\n`);
    // A directory in the file's place cannot be read either.
    const q = paths();
    mkdirSync(apiTokenFile(q), { recursive: true });
    expect(readApiToken(q)).toBeNull();
  });

  it('rotates to a new token, 0600, different each time', () => {
    const p = paths();
    const first = ensureApiToken(p).token;
    const seen = new Set([first]);
    for (let i = 0; i < 5; i++) {
      const next = rotateApiToken(p);
      expect(next.created).toBe(true);
      expect(next.token).toMatch(BASE64URL_32);
      expect(seen.has(next.token)).toBe(false);
      seen.add(next.token);
      expect(readApiToken(p)).toBe(next.token);
      expect(mode(next.file)).toBe(0o600);
    }
  });

  it('keeps the token it read until the file changes, by hand or by a rotation', () => {
    const p = paths();
    const cache = new ApiTokenCache(p);
    expect(cache.current()).toBeNull();
    const made = ensureApiToken(p).token;
    expect(cache.current()).toBe(made);
    expect(cache.current()).toBe(made);

    // Written over in place by hand, the same size: the new token at once.
    const byHand = 'H'.repeat(43);
    writeFile(apiTokenFile(p), `${byHand}\n`);
    expect(cache.current()).toBe(byHand);
    writeFile(apiTokenFile(p), 'short\n');
    expect(cache.current()).toBeNull();
    writeFile(apiTokenFile(p), `${made}\n`);
    expect(cache.current()).toBe(made);

    // Its own rotation is kept without reading it back; another's is read.
    const rotated = cache.rotate();
    expect(rotated.created).toBe(true);
    expect(cache.current()).toBe(rotated.token);
    expect(readApiToken(p)).toBe(rotated.token);
    const elsewhere = rotateApiToken(p).token;
    expect(cache.current()).toBe(elsewhere);

    rmSync(apiTokenFile(p));
    expect(cache.current()).toBeNull();
  });

  it('tells a changed token file by its stat once its last change is long past', () => {
    const p = paths();
    // A clock far ahead: no change of the file is recent, so only its stat tells it changed.
    const cache = new ApiTokenCache(p, () => Date.now() + 60_000);
    const made = ensureApiToken(p).token;
    expect(cache.current()).toBe(made);
    expect(cache.current()).toBe(made);
    // Another size in place, then a new file renamed over it (another inode).
    const longer = 'L'.repeat(44);
    writeFile(apiTokenFile(p), `${longer}\n`);
    expect(cache.current()).toBe(longer);
    const rotated = rotateApiToken(p).token;
    expect(cache.current()).toBe(rotated);
  });

  it('leaves the repos’ variable files as they were', () => {
    const p = paths();
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    ensureApiToken(p);
    rotateApiToken(p);
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'bar' });
    expect(readFileSync(repoEnvFile(p, 'repo-a'), 'utf8')).toBe('{\n  "FOO": "bar"\n}\n');
    expect(mode(repoEnvFile(p, 'repo-a'))).toBe(0o600);
    expect(readdirSync(p.secretsDir).sort()).toEqual(['api-token', 'repo-a.json']);
  });
});

describe('tokensMatch', () => {
  it('tells the right token from wrong ones of any length, without throwing', () => {
    const token = 'x'.repeat(43);
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch('x'.repeat(43), token)).toBe(true);
    expect(tokensMatch('y'.repeat(43), token)).toBe(false);
    expect(tokensMatch('', token)).toBe(false);
    expect(tokensMatch('x', token)).toBe(false);
    expect(tokensMatch(`${token}x`, token)).toBe(false);
    expect(tokensMatch('x'.repeat(10_000), token)).toBe(false);
    expect(tokensMatch('令牌', token)).toBe(false);
  });
});

describe('sessions', () => {
  it('names the cookie ares1_session and lasts 30 days', () => {
    expect(SESSION_COOKIE).toBe('ares1_session');
    expect(SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('makes random 32-byte ids that are valid until they expire', () => {
    const c = clock();
    const sessions = new Sessions(c.now);
    const a = sessions.create();
    const b = sessions.create();
    expect(a.id).toMatch(BASE64URL_32);
    expect(a.id).not.toBe(b.id);
    expect(a.expiresAt).toBe(c.now() + SESSION_TTL_MS);
    expect(sessions.valid(a.id)).toBe(true);
    expect(sessions.valid('not-a-session')).toBe(false);
    expect(sessions.valid('')).toBe(false);
    expect(sessions.valid(undefined)).toBe(false);
    expect(sessions.valid(null)).toBe(false);
    c.advance(SESSION_TTL_MS - 1);
    expect(sessions.valid(a.id)).toBe(true);
    c.advance(1);
    expect(sessions.valid(a.id)).toBe(false);
    // An expired session is deleted when it is looked at.
    expect(sessions.size).toBe(1);
    expect(sessions.valid(b.id)).toBe(false);
    expect(sessions.size).toBe(0);
  });

  it('sweeps expired sessions when making a new one', () => {
    const c = clock();
    const sessions = new Sessions(c.now, 1000);
    sessions.create();
    sessions.create();
    c.advance(500);
    const kept = sessions.create();
    c.advance(600);
    const fresh = sessions.create();
    expect(sessions.size).toBe(2);
    expect(sessions.valid(kept.id)).toBe(true);
    expect(sessions.valid(fresh.id)).toBe(true);
  });

  it('deletes one session, or all of them', () => {
    const sessions = new Sessions();
    const a = sessions.create();
    const b = sessions.create();
    const c = sessions.create();
    sessions.delete(a.id);
    sessions.delete(a.id);
    sessions.delete(undefined);
    expect(sessions.valid(a.id)).toBe(false);
    expect(sessions.valid(b.id)).toBe(true);
    sessions.clear();
    expect(sessions.valid(b.id)).toBe(false);
    expect(sessions.valid(c.id)).toBe(false);
    expect(sessions.size).toBe(0);
  });
});

describe('login rate limit', () => {
  it('locks for 1 s doubled at each failure, 15 minutes at most', () => {
    expect(loginBackoffMs(0)).toBe(0);
    const seq = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(loginBackoffMs);
    expect(seq).toEqual([
      1000,
      2000,
      4000,
      8000,
      16_000,
      32_000,
      64_000,
      128_000,
      256_000,
      512_000,
      LOGIN_BACKOFF_MAX_MS,
      LOGIN_BACKOFF_MAX_MS,
    ]);
    expect(LOGIN_BACKOFF_MAX_MS).toBe(15 * 60 * 1000);
    expect(loginBackoffMs(1000)).toBe(LOGIN_BACKOFF_MAX_MS);
    expect(loginBackoffMs(Number.MAX_SAFE_INTEGER)).toBe(LOGIN_BACKOFF_MAX_MS);
  });

  it('counts failures in a row by address and says how long is left', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(0);
    expect(limiter.fail('203.0.113.7')).toBe(1);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(1000);
    // Another address is not held back.
    expect(limiter.retryAfterMs('203.0.113.8')).toBe(0);
    c.advance(400);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(600);
    c.advance(600);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(0);
    expect(limiter.fail('203.0.113.7')).toBe(2);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(2000);
    c.advance(2000);
    expect(limiter.fail('203.0.113.7')).toBe(3);
    expect(limiter.retryAfterMs('203.0.113.7')).toBe(4000);
  });

  it('stays at 15 minutes however many failures follow', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    for (let i = 1; i <= 30; i++) {
      expect(limiter.fail('198.51.100.1')).toBe(i);
      const wait = limiter.retryAfterMs('198.51.100.1');
      expect(wait).toBe(loginBackoffMs(i));
      expect(wait).toBeLessThanOrEqual(LOGIN_BACKOFF_MAX_MS);
      c.advance(wait);
    }
    expect(limiter.fail('198.51.100.1')).toBe(31);
    expect(limiter.retryAfterMs('198.51.100.1')).toBe(LOGIN_BACKOFF_MAX_MS);
  });

  it('starts over after a successful login', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    for (let i = 0; i < 4; i++) {
      limiter.fail('192.0.2.1');
      c.advance(limiter.retryAfterMs('192.0.2.1'));
    }
    limiter.succeed('192.0.2.1');
    expect(limiter.retryAfterMs('192.0.2.1')).toBe(0);
    expect(limiter.size).toBe(0);
    expect(limiter.fail('192.0.2.1')).toBe(1);
    expect(limiter.retryAfterMs('192.0.2.1')).toBe(1000);
  });

  it('forgets failures long after the last one', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    limiter.fail('192.0.2.1');
    limiter.fail('192.0.2.1');
    c.advance(LOGIN_FAILURES_FORGET_MS / 2);
    limiter.fail('192.0.2.2');
    c.advance(LOGIN_FAILURES_FORGET_MS / 2);
    // The first address's failures are forgotten; the second's are not yet.
    expect(limiter.retryAfterMs('192.0.2.1')).toBe(0);
    expect(limiter.size).toBe(1);
    expect(limiter.fail('192.0.2.1')).toBe(1);
    expect(limiter.fail('192.0.2.2')).toBe(2);
  });

  it('keeps no more than its limit of addresses, dropping the one that failed longest ago', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now, 3);
    for (const address of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
      limiter.fail(address);
      c.advance(10);
    }
    // A new failure of the first moves it to the end.
    limiter.fail('10.0.0.1');
    limiter.fail('10.0.0.4');
    expect(limiter.size).toBe(3);
    expect(limiter.retryAfterMs('10.0.0.2')).toBe(0);
    expect(limiter.retryAfterMs('10.0.0.1')).toBeGreaterThan(0);
    for (let i = 5; i < 1000; i++) limiter.fail(`10.0.${Math.floor(i / 256)}.${i % 256}`);
    expect(limiter.size).toBe(3);
  });

  it('records the first failure of a streak and the one a human is told of, no others', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    const recorded: number[] = [];
    for (let i = 0; i < 12; i++) {
      const failures = limiter.fail('203.0.113.7');
      if (limiter.recordable(failures)) recorded.push(failures);
      c.advance(limiter.retryAfterMs('203.0.113.7'));
    }
    expect(recorded).toEqual([1, LOGIN_FAILURE_NOTIFY_AFTER]);
    // A new streak after a login that succeeded is recorded again.
    limiter.succeed('203.0.113.7');
    expect(limiter.recordable(limiter.fail('203.0.113.7'))).toBe(true);
  });

  it('records no more than its hourly budget of each kind from all addresses together', () => {
    const c = clock();
    const limiter = new LoginLimiter(c.now);
    // Many addresses, each starting a streak: a range of IPv6 ones.
    let recorded = 0;
    for (let i = 0; i < MAX_LOGIN_FAILED_EVENTS_PER_HOUR * 3; i++) {
      if (limiter.recordable(limiter.fail(`2001:db8::${i.toString(16)}`))) recorded++;
      c.advance(10);
    }
    expect(recorded).toBe(MAX_LOGIN_FAILED_EVENTS_PER_HOUR);
    // The first failures used up their budget, not the told ones'.
    expect(limiter.recordable(LOGIN_FAILURE_NOTIFY_AFTER)).toBe(true);
    expect(limiter.recordable(1)).toBe(false);
    // An hour after the first recorded ones, there is room again.
    c.advance(60 * 60_000 - MAX_LOGIN_FAILED_EVENTS_PER_HOUR * 3 * 10 + 10);
    expect(limiter.recordable(1)).toBe(true);
    expect(limiter.recordable(2)).toBe(false);
  });
});

describe('local requests', () => {
  const none = new Headers();

  it('knows loopback addresses', () => {
    for (const address of [
      '127.0.0.1',
      '127.1.2.3',
      '127.255.255.255',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::FFFF:127.9.9.9',
      '::ffff:7f00:1',
    ]) {
      expect(isLoopbackAddress(address), address).toBe(true);
    }
    for (const address of [
      '10.0.0.1',
      '192.168.1.2',
      '100.64.0.1',
      '0.0.0.0',
      '128.0.0.1',
      '::',
      '::2',
      'fe80::1',
      '::ffff:10.0.0.1',
      '::ffff:7f:1',
      '::127.0.0.1',
      'localhost',
      '127.0.0.1.evil',
      '',
      undefined,
      null,
    ]) {
      expect(isLoopbackAddress(address), String(address)).toBe(false);
    }
  });

  it('knows loopback hostnames, whatever the port, and no other name', () => {
    for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', '[::1]']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of [
      'example.com',
      'ares1.local',
      'localhost.example.com',
      '127.0.0.1.nip.io',
      '100.101.102.103',
      '0.0.0.0',
      '',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
    // As the API passes them: the hostname of the request's URL.
    for (const url of ['http://127.0.0.1:4870/api', 'http://localhost/', 'http://[::1]:9/x']) {
      expect(isLoopbackHost(new URL(url).hostname), url).toBe(true);
    }
  });

  it('tells listen addresses that keep the Master to this machine, and those that mean every address', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.2',
      '::1',
      '::ffff:127.0.0.1',
      'localhost',
      'LocalHost',
    ]) {
      expect(isLoopbackListen(host), host).toBe(true);
    }
    for (const host of [
      '0.0.0.0',
      '::',
      '100.64.0.1',
      '192.168.1.20',
      'fd7a:115c:a1e0::1',
      'my-mac',
    ]) {
      expect(isLoopbackListen(host), host).toBe(false);
    }
    for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0']) {
      expect(isWildcardListen(host), host).toBe(true);
    }
    for (const host of [
      '127.0.0.1',
      '::1',
      '100.64.0.1',
      '0.0.0.1',
      'localhost',
      '::ffff:0.0.0.0',
    ]) {
      expect(isWildcardListen(host), host).toBe(false);
    }
    // Where the scripts look for the Master: bound there or everywhere, nothing more needed.
    for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '0.0.0.0', '::']) {
      expect(answersAtLocalhost(address), address).toBe(true);
    }
    for (const address of ['::1', '127.0.0.2', '100.64.0.1', 'fd7a:115c:a1e0::1']) {
      expect(answersAtLocalhost(address), address).toBe(false);
    }
  });

  it('tells a proxied request by any forwarding header, even an empty one', () => {
    expect(hasForwardingHeaders(none)).toBe(false);
    expect(hasForwardingHeaders(new Headers({ 'user-agent': 'curl' }))).toBe(false);
    for (const name of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      expect(FORWARDING_HEADERS).toContain(name);
    }
    for (const name of FORWARDING_HEADERS) {
      expect(hasForwardingHeaders(new Headers({ [name]: '203.0.113.1' })), name).toBe(true);
      expect(hasForwardingHeaders(new Headers({ [name.toUpperCase()]: '' })), name).toBe(true);
    }
  });

  it('takes only a loopback peer, to a loopback host, through no proxy, for local', () => {
    const local = { remoteAddress: '127.0.0.1', hostname: '127.0.0.1', headers: none };
    expect(isLocalRequest(local)).toBe(true);
    expect(isLocalRequest({ ...local, hostname: 'localhost' })).toBe(true);
    expect(isLocalRequest({ ...local, remoteAddress: '::1', hostname: '[::1]' })).toBe(true);
    // An IPv4-mapped peer, as a server listening on :: sees IPv4 clients.
    expect(isLocalRequest({ ...local, remoteAddress: '::ffff:127.0.0.1' })).toBe(true);

    // A remote peer.
    expect(isLocalRequest({ ...local, remoteAddress: '192.168.1.20' })).toBe(false);
    expect(isLocalRequest({ ...local, remoteAddress: '::ffff:192.168.1.20' })).toBe(false);
    // Another name pointing here (DNS rebinding), or this machine's other address.
    expect(isLocalRequest({ ...local, hostname: 'evil.example.com' })).toBe(false);
    expect(isLocalRequest({ ...local, hostname: '100.101.102.103' })).toBe(false);
    // A proxy on this machine forwarding for someone else.
    for (const name of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      const headers = new Headers({ [name]: name === 'forwarded' ? 'for=1.2.3.4' : '1.2.3.4' });
      expect(isLocalRequest({ ...local, headers }), name).toBe(false);
    }
    // No peer address known.
    expect(isLocalRequest({ ...local, remoteAddress: undefined })).toBe(false);
    expect(isLocalRequest({ hostname: '127.0.0.1', headers: none })).toBe(false);
    expect(isLocalRequest({ ...local, remoteAddress: '' })).toBe(false);
  });
});

describe('clientAddress', () => {
  it('counts a direct client by its own address, whatever headers it sends', () => {
    expect(clientAddress({ remoteAddress: '203.0.113.9', headers: new Headers() })).toBe(
      '203.0.113.9',
    );
    const forged = new Headers({
      'x-forwarded-for': '10.9.9.9',
      forwarded: 'for=10.8.8.8',
      'x-real-ip': '10.7.7.7',
    });
    expect(clientAddress({ remoteAddress: '203.0.113.9', headers: forged })).toBe('203.0.113.9');
    expect(clientAddress({ remoteAddress: '::ffff:203.0.113.9', headers: forged })).toBe(
      '203.0.113.9',
    );
    expect(clientAddress({ remoteAddress: '2001:DB8::1', headers: forged })).toBe('2001:db8::1');
    expect(clientAddress({ remoteAddress: undefined, headers: forged })).toBe('unknown');
  });

  it('counts what a proxy on this machine forwards by the client it names', () => {
    const viaProxy = (headers: Record<string, string>) =>
      clientAddress({ remoteAddress: '127.0.0.1', headers: new Headers(headers) });
    expect(viaProxy({ 'x-forwarded-for': '198.51.100.4' })).toBe('198.51.100.4');
    // The entry the proxy added, not what the client claimed before it.
    expect(viaProxy({ 'x-forwarded-for': '10.0.0.1, 198.51.100.4' })).toBe('198.51.100.4');
    expect(viaProxy({ 'x-forwarded-for': ' 2001:db8::5 ' })).toBe('2001:db8::5');
    expect(viaProxy({ 'x-forwarded-for': '198.51.100.4:51234' })).toBe('198.51.100.4');
    expect(viaProxy({ forwarded: 'for=192.0.2.60;proto=http;by=203.0.113.43' })).toBe('192.0.2.60');
    expect(viaProxy({ forwarded: 'for=10.0.0.1, for="[2001:db8:cafe::17]:4711"' })).toBe(
      '2001:db8:cafe::17',
    );
    expect(viaProxy({ 'x-real-ip': '198.51.100.7' })).toBe('198.51.100.7');
    expect(viaProxy({ 'x-forwarded-for': '::ffff:198.51.100.4' })).toBe('198.51.100.4');
    // Nothing usable in the headers: the proxy's own address.
    expect(viaProxy({ 'x-forwarded-for': 'unknown' })).toBe('127.0.0.1');
    expect(viaProxy({ forwarded: 'for=_hidden' })).toBe('127.0.0.1');
    expect(viaProxy({ 'x-forwarded-proto': 'https' })).toBe('127.0.0.1');
    // Without forwarding headers, a loopback peer is itself.
    expect(clientAddress({ remoteAddress: '::1', headers: new Headers() })).toBe('::1');
  });
});
