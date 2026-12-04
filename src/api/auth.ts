// Who may use the Master's HTTP API from elsewhere than this machine. A request from this machine
// (`isLocalRequest`) goes in as it always did; any other needs the access token: scripts give it
// as a bearer token, a browser gives it once at login in exchange for a session cookie.
//
// The token is kept in `<home>/secrets/api-token`, readable by the owner only, and never logged;
// the API keeps what it read of it until the file changes (`ApiTokenCache`).
// Sessions and the login rate limit live in memory only: a restart logs everybody out and forgets
// the failed logins. Only the Master uses this file.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { join } from 'node:path';
import type { HomePaths } from '../config/load.js';
import { writeSecretFile } from '../config/repo-env.js';
import { LOGIN_FAILURE_NOTIFY_AFTER } from '../notify/notice.js';

/** The name of the session cookie a login sets. */
export const SESSION_COOKIE = 'ares1_session';

/** How long a session lasts after its login. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * The file name of the access token under the secrets directory. No extension, so that it never
 * clashes with a repo's `<id>.json` or `<id>.files.json`.
 */
export const API_TOKEN_FILE = 'api-token';

/** Random bytes in a token and a session id. */
const SECRET_BYTES = 32;

/**
 * What a token in the file must look like: base64url of at least 32 bytes, so that one written by
 * hand is no weaker than one made here. Anything else counts as no token.
 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}$/;

/** A new random secret: 32 bytes, base64url. */
function newSecret(): string {
  return randomBytes(SECRET_BYTES).toString('base64url');
}

/** The file of the access token: `<home>/secrets/api-token`. */
export function apiTokenFile(paths: HomePaths): string {
  return join(paths.secretsDir, API_TOKEN_FILE);
}

/** The access token and where it is kept. */
export interface ApiToken {
  token: string;
  /** Made just now: there was no valid token before. */
  created: boolean;
  file: string;
}

/**
 * The access token in its file; null when there is no file, it cannot be read, or what it holds
 * is empty or not a valid token.
 */
export function readApiToken(paths: HomePaths): string | null {
  let text: string;
  try {
    text = readFileSync(apiTokenFile(paths), 'utf8');
  } catch {
    return null;
  }
  const token = text.trim();
  return TOKEN_PATTERN.test(token) ? token : null;
}

/**
 * The access token, made and saved when there is no valid one. A file kept with a wider mode,
 * written by hand say, is narrowed to 0600 (its directory to 0700) when it can be. Throws when a
 * new token cannot be saved.
 */
export function ensureApiToken(paths: HomePaths): ApiToken {
  const file = apiTokenFile(paths);
  const token = readApiToken(paths);
  if (token === null) return saveNewToken(paths);
  try {
    chmodSync(paths.secretsDir, 0o700);
    chmodSync(file, 0o600);
  } catch {
    // Not ours to change; the token still works.
  }
  return { token, created: false, file };
}

/** Replaces the access token with a new one and returns it. Throws when it cannot be saved. */
export function rotateApiToken(paths: HomePaths): ApiToken {
  return saveNewToken(paths);
}

/** A new token, saved 0600 in the 0700 secrets directory, renamed over the old one. */
function saveNewToken(paths: HomePaths): ApiToken {
  const file = apiTokenFile(paths);
  const token = newSecret();
  writeSecretFile(paths, file, `${token}\n`);
  return { token, created: true, file };
}

/**
 * How recently the token file may have changed for the cache not to trust its stat: file systems
 * keep times coarsely (to a second on some), so that a second write of the same size soon after
 * the first may leave the stat as it was. A file changed within this is read at each look.
 */
const TOKEN_FILE_RACY_MS = 2000;

/**
 * The access token in its file, read again only once the file changed: each look stats the file,
 * and reads it only when its inode, size, modification or change time moved since the last read.
 * A token written into the file by hand works at once, and a new one made here (`rotate`) is
 * kept without reading it back.
 */
export class ApiTokenCache {
  private cached: { stamp: string; token: string | null } | null = null;

  constructor(
    private readonly paths: HomePaths,
    /** The clock the file's times are compared with. */
    private readonly now: () => number = Date.now,
  ) {}

  /** The token in the file now; null when there is none (`readApiToken`). */
  current(): string | null {
    const stat = this.stat();
    if (stat === null) {
      this.cached = null;
      return null;
    }
    if (!stat.recent && this.cached?.stamp === stat.stamp) return this.cached.token;
    // Read after the stat: a change between the two moves the stat again for the next look.
    const token = readApiToken(this.paths);
    this.cached = { stamp: stat.stamp, token };
    return token;
  }

  /** Replaces the token with a new one (`rotateApiToken`), kept from now on. */
  rotate(): ApiToken {
    const made = rotateApiToken(this.paths);
    const stat = this.stat();
    this.cached = stat === null ? null : { stamp: stat.stamp, token: made.token };
    return made;
  }

  /** What tells the file's versions apart; null when there is no file to stat. */
  private stat(): { stamp: string; recent: boolean } | null {
    try {
      const s = statSync(apiTokenFile(this.paths), { bigint: true });
      const changedAt = Math.max(Number(s.ctimeMs), Number(s.mtimeMs));
      return {
        stamp: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
        recent: this.now() - changedAt < TOKEN_FILE_RACY_MS,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Whether `given` is `expected`, in a time that tells nothing of either: both are hashed first, so
 * the comparison always runs over two digests of the same length, whatever their lengths.
 */
export function tokensMatch(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

/** A session a login made: its id goes into the cookie. */
export interface Session {
  id: string;
  /** When it ends (ms since the epoch). */
  expiresAt: number;
}

/**
 * The sessions logins made, in memory. They are kept by the digest of their id, so that looking
 * one up is no lookup of the secret itself.
 */
export class Sessions {
  /** Digest of the id → when it ends. In order of creation, which is the order they end in. */
  private readonly expiry = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = SESSION_TTL_MS,
  ) {}

  /** A new session, from now on for the session lifetime. */
  create(): Session {
    this.sweep();
    const id = newSecret();
    const expiresAt = this.now() + this.ttlMs;
    this.expiry.set(sessionKey(id), expiresAt);
    return { id, expiresAt };
  }

  /** Whether `id` is a session that has not ended; one that has is deleted. */
  valid(id: string | null | undefined): boolean {
    if (!id) return false;
    const key = sessionKey(id);
    const expiresAt = this.expiry.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.expiry.delete(key);
      return false;
    }
    return true;
  }

  /** Ends the session `id` (a logout). Nothing to do when there is none. */
  delete(id: string | null | undefined): void {
    if (id) this.expiry.delete(sessionKey(id));
  }

  /** Ends every session (a new token). */
  clear(): void {
    this.expiry.clear();
  }

  /** How many sessions are kept, ended ones not yet swept included. */
  get size(): number {
    return this.expiry.size;
  }

  /** Deletes the sessions that have ended: the first ones, since all last as long. */
  private sweep(): void {
    const now = this.now();
    for (const [key, expiresAt] of this.expiry) {
      if (expiresAt > now) break;
      this.expiry.delete(key);
    }
  }
}

function sessionKey(id: string): string {
  return digest(id).toString('hex');
}

/** How long an address is locked after its first failed login in a row. */
export const LOGIN_BACKOFF_FIRST_MS = 1000;

/** The longest an address is locked after a failed login. */
export const LOGIN_BACKOFF_MAX_MS = 15 * 60_000;

/**
 * How long after its last failed login an address's failures are forgotten. Far longer than the
 * longest lock, so that waiting a lock out never starts the doubling over.
 */
export const LOGIN_FAILURES_FORGET_MS = 24 * 60 * 60_000;

/** The most addresses the rate limit keeps; past it, the one that failed longest ago goes. */
export const MAX_LOGIN_LIMIT_ENTRIES = 10_000;

/**
 * The most `api.login_failed` events recorded in an hour, from all addresses together, of each
 * kind: the first failure of a streak, and the one a human is told of.
 */
export const MAX_LOGIN_FAILED_EVENTS_PER_HOUR = 60;

const HOUR_MS = 60 * 60_000;

/**
 * How long an address is locked after its `failures`-th failed login in a row: one second, doubled
 * at each failure, 15 minutes at most. 0 before any failure.
 */
export function loginBackoffMs(failures: number): number {
  if (failures < 1) return 0;
  // Past 2^20 seconds the cap applies anyway; the exponent stays small.
  const doubled = LOGIN_BACKOFF_FIRST_MS * 2 ** Math.min(failures - 1, 20);
  return Math.min(doubled, LOGIN_BACKOFF_MAX_MS);
}

interface LoginFailures {
  /** Failed logins in a row. */
  count: number;
  /** When the last one was. */
  lastAt: number;
  /** Until when the address may not try again. */
  lockedUntil: number;
}

/**
 * The login rate limit: failed logins in a row by source address, each locking the address for
 * longer (`loginBackoffMs`), until a login of it succeeds. In memory, and bounded: failures are
 * forgotten a day after the last one, and no more than `maxEntries` addresses are kept, so that
 * many addresses cannot fill the memory.
 */
export class LoginLimiter {
  /** Address → its failures. In order of their last failure: each one moves it to the end. */
  private readonly entries = new Map<string, LoginFailures>();

  /** When the events of the last hour were recorded, by the failures in a row they were of. */
  private readonly recordedAt = new Map<number, number[]>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxEntries: number = MAX_LOGIN_LIMIT_ENTRIES,
  ) {}

  /** How many ms `address` must still wait before it may try again; 0 when it may now. */
  retryAfterMs(address: string): number {
    this.forgetOld();
    const entry = this.entries.get(address);
    return entry ? Math.max(0, entry.lockedUntil - this.now()) : 0;
  }

  /** Records a failed login of `address` and locks it; returns how many in a row it has had. */
  fail(address: string): number {
    this.forgetOld();
    const now = this.now();
    const count = (this.entries.get(address)?.count ?? 0) + 1;
    this.entries.delete(address);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) break;
      this.entries.delete(oldest);
    }
    this.entries.set(address, { count, lastAt: now, lockedUntil: now + loginBackoffMs(count) });
    return count;
  }

  /** A login of `address` succeeded: its failures are forgotten. */
  succeed(address: string): void {
    this.entries.delete(address);
  }

  /**
   * Whether the `failures`-th failed login in a row of an address (what `fail` returned) is
   * recorded as an `api.login_failed` event; when it is, it is counted against the hour's
   * budget. Recorded are only the first of a streak, which tells one began, and the one a human
   * is told of (`LOGIN_FAILURE_NOTIFY_AFTER`), the rest only counted here, so that one address
   * adds two events to a streak at most. And no more than `MAX_LOGIN_FAILED_EVENTS_PER_HOUR` of
   * each of the two from all addresses together: whoever holds many addresses (a range of IPv6
   * ones) starts a streak with each, and would otherwise fill the event table. One told past the
   * budget is not notified either: whoever is told of the hour's earlier ones knows by then.
   */
  recordable(failures: number): boolean {
    if (failures !== 1 && failures !== LOGIN_FAILURE_NOTIFY_AFTER) return false;
    const now = this.now();
    const recent = (this.recordedAt.get(failures) ?? []).filter((at) => at > now - HOUR_MS);
    const within = recent.length < MAX_LOGIN_FAILED_EVENTS_PER_HOUR;
    if (within) recent.push(now);
    this.recordedAt.set(failures, recent);
    return within;
  }

  /** How many addresses are kept. */
  get size(): number {
    return this.entries.size;
  }

  /** Forgets the addresses whose last failure was long ago: the first ones. */
  private forgetOld(): void {
    const before = this.now() - LOGIN_FAILURES_FORGET_MS;
    for (const [address, entry] of this.entries) {
      if (entry.lastAt > before) break;
      this.entries.delete(address);
    }
  }
}

/**
 * The headers a proxy adds to say whom it forwards for. A request with any of them came through a
 * proxy, even one on this machine, and is not taken for a local one.
 */
export const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
] as const;

/** Reads a request's headers by name (a `Headers` does). */
export interface HeaderLookup {
  get(name: string): string | null | undefined;
}

/** Where a request came from, as the API sees it. */
export interface RequestOrigin {
  /** The socket's peer address; unknown when missing. */
  remoteAddress?: string | null;
  /** The hostname of the request's URL, from its Host header. */
  hostname: string;
  headers: HeaderLookup;
}

/** Whether `address` is a loopback address: 127.0.0.0/8, ::1, or ::ffff:127.x.x.x. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  if (isIPv4(address)) return address.startsWith('127.');
  if (!isIPv6(address)) return false;
  const canonical = canonicalIPv6(address);
  if (canonical === '::1') return true;
  // An IPv4-mapped address comes out as ::ffff:7f00:1 for 127.0.0.1.
  const mapped = canonical ? /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(canonical) : null;
  return mapped !== null && Number.parseInt(mapped[1] ?? '', 16) >> 8 === 0x7f;
}

/**
 * Whether listening on `host` (config.yaml's `listen`) keeps the Master to this machine: a
 * loopback address or `localhost`. Any other needs the access token.
 */
export function isLoopbackListen(host: string): boolean {
  return isLoopbackAddress(host) || host.toLowerCase() === 'localhost';
}

/** Whether listening on `host` means on every address of the machine: 0.0.0.0 or ::. */
export function isWildcardListen(host: string): boolean {
  if (isIPv4(host)) return host === '0.0.0.0';
  return isIPv6(host) && canonicalIPv6(host) === '::';
}

/**
 * Whether a server bound to `address` answers at 127.0.0.1, where the scripts look for the Master
 * (keepalive.sh, self-upgrade.sh): bound to 127.0.0.1 itself (IPv4-mapped too) or to every
 * address. Otherwise the Master listens on 127.0.0.1 besides.
 */
export function answersAtLocalhost(address: string): boolean {
  return isWildcardListen(address) || normalizeAddress(address) === '127.0.0.1';
}

/** `address` written the one way the URL standard writes it; null when it cannot be. */
function canonicalIPv6(address: string): string | null {
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** The hostnames of this machine's loopback, as a request's URL has them (any port). */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Whether a request's hostname names this machine's loopback. Another name pointing at 127.0.0.1
 * does not count: a page of that name in a browser here (DNS rebinding) is not this machine's.
 */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Whether a request carries any of the headers a proxy adds (`FORWARDING_HEADERS`). */
export function hasForwardingHeaders(headers: HeaderLookup): boolean {
  return FORWARDING_HEADERS.some((name) => {
    const value = headers.get(name);
    return value !== null && value !== undefined;
  });
}

/**
 * Whether a request comes from this machine itself, which needs no login: from a loopback
 * address, to a loopback hostname, and through no proxy. A proxy on this machine forwards for
 * others, so what it forwards needs a login like any remote request. Without a peer address it
 * never counts.
 */
export function isLocalRequest(origin: RequestOrigin): boolean {
  return (
    isLoopbackAddress(origin.remoteAddress) &&
    isLoopbackHost(origin.hostname) &&
    !hasForwardingHeaders(origin.headers)
  );
}

/**
 * The source address the login rate limit counts a request by. The socket's peer, unless that is
 * a loopback address (a proxy on this machine) and the request carries forwarding headers: then
 * the client the proxy forwards for. A remote client that connects directly cannot pick its own
 * address with such headers. Of a list, the last entry is taken, the one the proxy itself added:
 * the earlier ones are whatever the client claimed, and would let it change address at will.
 * A proxy that names no client (only X-Forwarded-Proto or X-Forwarded-Host, say) leaves every
 * client it forwards for as its own loopback address: one of them giving wrong tokens locks them
 * all out. So a proxy must add X-Forwarded-For (or Forwarded, or X-Real-IP).
 */
export function clientAddress(origin: Pick<RequestOrigin, 'remoteAddress' | 'headers'>): string {
  const peer = origin.remoteAddress ? normalizeAddress(origin.remoteAddress) : 'unknown';
  if (!isLoopbackAddress(origin.remoteAddress)) return peer;
  return forwardedClient(origin.headers) ?? peer;
}

/** The client a proxy says it forwards for, from the first header that names one. */
function forwardedClient(headers: HeaderLookup): string | null {
  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const address = bareAddress(forwardedFor.split(',').at(-1) ?? '');
    if (address) return address;
  }
  const forwarded = headers.get('forwarded');
  if (forwarded) {
    // `for=192.0.2.60;proto=http, for="[2001:db8::17]:4711"`: elements by commas, pairs by `;`.
    const pairs = (forwarded.split(',').at(-1) ?? '').split(';');
    for (const pair of pairs) {
      const eq = pair.indexOf('=');
      if (eq < 0 || pair.slice(0, eq).trim().toLowerCase() !== 'for') continue;
      const address = bareAddress(pair.slice(eq + 1).replace(/^\s*"|"\s*$/g, ''));
      if (address) return address;
    }
  }
  const realIp = headers.get('x-real-ip');
  return realIp ? bareAddress(realIp) : null;
}

/**
 * The IP address in `value`: bare, `[v6]:port` or `v4:port`, normalized. Null when it holds none
 * (`unknown`, an obfuscated identifier).
 */
function bareAddress(value: string): string | null {
  const text = value.trim();
  if (isIPv4(text) || isIPv6(text)) return normalizeAddress(text);
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed?.[1] && isIPv6(bracketed[1])) return normalizeAddress(bracketed[1]);
  const withPort = /^([\d.]+):\d+$/.exec(text);
  if (withPort?.[1] && isIPv4(withPort[1])) return withPort[1];
  return null;
}

/** An address the way it is counted: an IPv4-mapped one as IPv4, IPv6 in lower case. */
function normalizeAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped?.[1] && isIPv4(mapped[1])) return mapped[1];
  return address.toLowerCase();
}
