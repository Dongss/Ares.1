import type { SessionView } from '../../../src/api/types.js';
import { t } from '../../../src/i18n.js';
import { ApiError } from './api.js';

// The login page's logic: whether a browser must log in, why a login failed, what to tell.

/** Whether a browser the Master answered `view` must log in: not on its machine, not logged in. */
export function sessionNeedsLogin(view: SessionView): boolean {
  return !view.local && !view.loggedIn;
}

/**
 * Whether the top bar offers to log out: logged in from elsewhere than the Master's machine. On
 * the machine itself no login is needed, so there is none to end.
 */
export function offersLogout(view: SessionView | undefined): boolean {
  return view !== undefined && !view.local && view.loggedIn;
}

/** Why a login failed. */
export type LoginFailure =
  /** The token is not the access token. */
  | { kind: 'wrong_token' }
  /** The Master holds no token yet: no login succeeds until one is made. */
  | { kind: 'no_token' }
  /** Too many wrong tokens from this address: no try is taken before `until` (ms since epoch). */
  | { kind: 'locked'; until: number }
  /** The Master did not answer. */
  | { kind: 'unreachable' }
  /** Anything else, with what the Master or the browser said. */
  | { kind: 'other'; message: string };

/** How long a lockout is taken to last when a 429 does not say: a second. */
const LOCKED_UNKNOWN_MS = 1000;

/** Why a login (`api.login`) failed with `err`, `now` being when it did. */
export function loginFailure(err: unknown, now: number): LoginFailure {
  if (!(err instanceof ApiError)) {
    return { kind: 'other', message: err instanceof Error ? err.message : String(err) };
  }
  if (err.status === 0) return { kind: 'unreachable' };
  if (err.status === 429)
    return { kind: 'locked', until: now + (err.retryAfterMs ?? LOCKED_UNKNOWN_MS) };
  if (err.loginReason === 'no_token') return { kind: 'no_token' };
  if (err.loginReason !== null) return { kind: 'wrong_token' };
  return { kind: 'other', message: err.message };
}

/** Whether the login page takes no try now: locked out until later. */
export function loginLocked(failure: LoginFailure | null, now: number): boolean {
  return failure?.kind === 'locked' && failure.until > now;
}

/**
 * A wait in words, rounded up to whole seconds: "12 秒" / "12 seconds", "2 分 5 秒" /
 * "2 minutes 5 seconds", "15 分钟" / "15 minutes".
 */
export function loginWaitText(ms: number): string {
  const total = Math.max(1, Math.ceil(ms / 1000));
  const seconds = (n: number) => t({ zh: `${n} 秒`, en: `${n} ${n === 1 ? 'second' : 'seconds'}` });
  if (total < 60) return seconds(total);
  const m = Math.floor(total / 60);
  const s = total % 60;
  const minutes = t({
    zh: s === 0 ? `${m} 分钟` : `${m} 分`,
    en: `${m} ${m === 1 ? 'minute' : 'minutes'}`,
  });
  return s === 0 ? minutes : `${minutes} ${seconds(s)}`;
}

/** What the login page says of `failure` at `now`. */
export function loginFailureText(failure: LoginFailure, now: number): string {
  switch (failure.kind) {
    case 'wrong_token':
      return t({
        zh: '访问令牌不对。连续输错会被暂时锁定，每输错一次等得更久。',
        en: 'The access token is wrong. Wrong tokens in a row lock this address out for a while, longer after each.',
      });
    case 'no_token':
      return t({
        zh: 'Master 还没有访问令牌：在 config.yaml 里设置 master.listen 后重启 Master，或在 Master 所在的机器上调用 POST /api/session/rotate 生成一个。',
        en: "The Master has no access token yet: set master.listen in config.yaml and restart the Master, or call POST /api/session/rotate on the Master's machine to make one.",
      });
    case 'locked':
      return failure.until > now
        ? t({
            zh: `访问令牌输错太多次，请 ${loginWaitText(failure.until - now)}后再试。`,
            en: `Too many wrong access tokens; try again in ${loginWaitText(failure.until - now)}.`,
          })
        : t({ zh: '现在可以再试了。', en: 'You can try again now.' });
    case 'unreachable':
      return t({
        zh: '连不上 Master：请确认它在运行，而且这台设备能访问它的地址。',
        en: 'Cannot reach the Master: make sure it is running and that this device can reach its address.',
      });
    case 'other':
      return failure.message;
  }
}
