// Recognizing the failures that pass on their own in a CLI's own error text, for CLIs that do not
// report them as structured events: "out of quota / rate-limited" and "the API could not be
// reached". Pure logic: shared by the adapters.

import type { AgentResult } from './types.js';

/**
 * Phrases that mean a quota or a rate limit was hit. Kept narrow on purpose: a failure taken
 * for a rate limit is not counted as an error, so the task waits and is tried again with ever
 * longer waits, never failing and never shown to anyone; a missed one only costs a retry.
 */
const LIMIT_PATTERNS: RegExp[] = [
  /\busage[\s_-]?limit/i,
  // rate limit, rate-limit, rate_limit, ratelimit, rate limited, rate-limited, RateLimitError
  /\brate[\s_-]?limit/i,
  /\btoo[\s_-]?many[\s_-]?requests\b/i,
  /\bresource[\s_-]?exhausted\b/i,
  /\bresource\s+has\s+been\s+exhausted\b/i,
  /\bhit\s+your\s+limit\b/i,
  // A bare 429 only next to the words HTTP, status or code, so that line numbers, ids or 4290
  // are not taken for it: "HTTP 429", "HTTP/1.1 429", "status code 429", "statusCode":429.
  /(?:\bhttp(?:\/[\d.]+)?|status|\bcode)(?:[\s_-]?(?:code|error))?[\s:=("']*429(?!\d)/i,
];

/** Running out of a quota; "quota" alone is not enough (it could be a setting or a report). */
const QUOTA_PATTERNS: RegExp[] = [
  /\bquota[\s_-]*(?:(?:has\s+been|was|is)\s+)?exceeded\b/i,
  /\bexceeded\s+(?:\w+\s+){0,3}quota\b/i,
  /\bout\s+of\s+(?:\w+\s+)?quota\b/i,
  /\binsufficient[\s_-]*quota\b/i,
];

/** A disk quota (EDQUOT) is a full disk, not an agent's quota. */
const DISK_QUOTA = /\bdisk\s+quota\b/gi;

/** A reset time further ahead than this is taken for a misread number, not a quota reset. */
const MAX_RESET_AHEAD_MS = 31 * 24 * 3_600_000;

/**
 * Whether a CLI's error text says it ran out of quota or was rate-limited, and if so when the
 * quota is back (`retryAt`, ISO time) when the text tells and that time is still ahead.
 * `undefined` = no rate limit. Only for the CLI's own error message of a failed run: an agent's
 * reply may well talk about rate limits.
 */
export function rateLimitFromText(
  text: string | undefined,
  now: number = Date.now(),
): { retryAt?: string } | undefined {
  if (!text?.trim()) return undefined;
  const noDisk = text.replace(DISK_QUOTA, ' ');
  const limited =
    LIMIT_PATTERNS.some((p) => p.test(text)) || QUOTA_PATTERNS.some((p) => p.test(noDisk));
  if (!limited) return undefined;
  const reset = resetFromText(text, now);
  if (reset === undefined || reset <= now || reset - now > MAX_RESET_AHEAD_MS) return {};
  return { retryAt: new Date(reset).toISOString() };
}

/**
 * Phrases that mean an agent's request never reached its API, or the API did not handle it: the
 * network or region was refused, no connection could be made or kept, or the service was
 * overloaded or down. Kept narrow on purpose, narrower than the rate limits: such a failure is
 * not counted as an error, and the task waits in place until the API answers again, so a text
 * taken for one by mistake (a login error, a bad request) would wait for good; a missed one only
 * costs a retry.
 */
const UNREACHABLE_PATTERNS: RegExp[] = [
  // Claude Code when the network is refused: "API Error: Request blocked before it reached
  // Anthropic's API (HTTP 403) · the network this request came from isn't allowed …".
  /\brequest\s+blocked\s+before\s+it\s+reached\b[^\n]{0,60}?\bapi\b/i,
  /\bnetwork\b[^\n.]{0,60}?\b(?:isn['’]t|is\s+not|not)\s+allowed\b/i,
  // Socket and DNS errors: refused, reset, timed out, no such host, DNS not answering.
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i,
  // Node's fetch, Rust's reqwest (Codex) and Codex's response stream.
  /\bfetch\s+failed\b/i,
  /\berror\s+sending\s+request\s+for\s+url\b/i,
  /\bstream\s+disconnected\s+before\s+completion\b/i,
  // The API clients' connection errors, as Claude Code prints them ("API Error: Connection
  // error.", "API Error: Request timed out.") or by class name (APIConnectionError,
  // APIConnectionTimeoutError). A bare "connection error" could be anything's.
  /\bapi[\s_-]*error\s*:?\s*(?:connection\s+error|request\s+timed\s+out)\b/i,
  /\bapi[\s_-]*connection(?:[\s_-]*timeout)?[\s_-]*error\b/i,
  // Claude's API overloaded (HTTP 529): "overloaded_error", "Repeated 529 Overloaded errors".
  /\boverloaded[\s_-]?errors?\b/i,
  // 529, 502, 503 or 504 only right after HTTP, status or API Error, as 429 above, so that line
  // numbers, ids or 5290 are not taken for it: "HTTP 503", "unexpected status 503 Service
  // Unavailable", "API Error: 529 {…}", "statusCode":502.
  /(?:\bhttp(?:\/[\d.]+)?(?:[\s_-]?(?:code|error))?|status(?:[\s_-]?code)?|\bapi[\s_-]?error)[\s:=("']*(?:529|50[234])(?!\d)/i,
];

/**
 * Login errors: a human has to act on them, so a text that has one is never taken for an
 * unreachable API, even with a network error beside it.
 */
const LOGIN_PATTERNS: RegExp[] = [
  /\binvalid[\s_-]*(?:x[\s_-]*)?api[\s_-]*key\b/i,
  /\bunauthori[sz]ed\b/i,
  /\bauthentication[\s_-]*(?:error|failed|required)\b/i,
  /\bnot\s+logged\s+in\b/i,
  /(?:\bhttp(?:\/[\d.]+)?|status|\bapi[\s_-]?error)(?:[\s_-]?code)?[\s:=("']*401(?!\d)/i,
];

/**
 * Whether a CLI's error text says the agent's request never reached its API, or the API did not
 * handle it (network refused, no connection, overloaded or down). That passes on its own, so the
 * Master waits for the API in place instead of counting it as an agent error. The rules are
 * narrow on purpose: better to miss one than to wait for good on a failure a human has to fix.
 * A quota or a rate limit is not one (`rateLimitFromText` wins), nor is a bare 401 or 403, or a
 * login or permission error. Only for the CLI's own error message of a failed run: an agent's
 * reply may well talk about networks.
 */
export function unreachableFromText(text: string | undefined): boolean {
  if (!text?.trim()) return false;
  if (rateLimitFromText(text) !== undefined) return false;
  if (LOGIN_PATTERNS.some((p) => p.test(text))) return false;
  return UNREACHABLE_PATTERNS.some((p) => p.test(text));
}

/**
 * The kind of failure a CLI's own error text of a failed run tells, as the adapters report it: a
 * quota or a rate limit first (with its reset time), else an unreachable API, else none.
 */
export function failureFromText(
  text: string | undefined,
): Pick<AgentResult, 'errorKind' | 'retryAt'> {
  const limit = rateLimitFromText(text);
  if (limit) return { errorKind: 'rate_limited', ...limit };
  return unreachableFromText(text) ? { errorKind: 'unreachable' } : {};
}

/**
 * The reset time written in an error text, in epoch milliseconds. In this order: Claude's old
 * "…limit reached|<epoch>", an ISO time, epoch seconds (10 digits) or milliseconds (13 digits)
 * shortly after the word reset or retry, then Codex's "try again in 2 hours 5 minutes" and
 * "try again at 3:15 PM" (or "at Nov 25th, 2026 3:15 PM", in local time).
 */
function resetFromText(text: string, now: number): number | undefined {
  const piped = /limit\s+reached\s*\|\s*(\d{10}|\d{13})(?!\d)/i.exec(text);
  if (piped?.[1]) return resetTime(Number(piped[1]));
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/i.exec(
    text,
  );
  if (iso) {
    const ms = Date.parse(iso[0]);
    if (!Number.isNaN(ms)) return ms;
  }
  const epoch = /(?:reset|retry)[^\n]{0,30}?(?<!\d)(\d{10}|\d{13})(?!\d)/i.exec(text);
  if (epoch?.[1]) return resetTime(Number(epoch[1]));
  return relativeReset(text, now) ?? clockReset(text, now);
}

const DURATION_PART =
  /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/** "try again in 2 days 3 hours 5 minutes", "retry in 90s": that long after `now`. */
function relativeReset(text: string, now: number): number | undefined {
  const m =
    /\b(?:try\s+again|retry|resets?)\s+in\s+((?:\d+\s*[a-z]+(?:\s*,\s*|\s+and\s+|\s+)?)+)/i.exec(
      text,
    );
  if (!m?.[1]) return undefined;
  let ms = 0;
  for (const [, n, unit] of m[1].matchAll(DURATION_PART)) {
    ms += Number(n) * (UNIT_MS[(unit as string)[0]?.toLowerCase() ?? ''] ?? 0);
  }
  return ms > 0 ? now + ms : undefined;
}

/**
 * "try again at 3:15 PM" (the next time the clock shows it), or with a date, "try again at
 * Nov 25th, 2026 3:15 PM": local time, as the CLI runs on the Master's machine.
 */
function clockReset(text: string, now: number): number | undefined {
  const m =
    /\b(?:try\s+again|resets?)\s+at\s+(?:([a-z]{3,9}\.?\s+\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+)?(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?/i.exec(
      text,
    );
  if (!m) return undefined;
  const [, day, year, h, min, half] = m;
  let hours = Number(h);
  const minutes = Number(min);
  if (half) {
    if (hours < 1 || hours > 12) return undefined;
    hours = (hours % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
  }
  if (hours > 23 || minutes > 59) return undefined;
  const at = day && year ? new Date(`${day} ${year}`) : new Date(now);
  if (Number.isNaN(at.getTime())) return undefined;
  at.setHours(hours, minutes, 0, 0);
  if (!day && at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/**
 * A reset time as the CLI writes it, in epoch milliseconds: epoch seconds or milliseconds (a
 * number below 1e12 is taken as seconds, which reaches to the year 33658), or an ISO time.
 */
export function resetTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return resetTime(n);
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}
