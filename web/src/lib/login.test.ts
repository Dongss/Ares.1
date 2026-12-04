import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../../../src/i18n.js';
import { ApiError } from './api.js';
import {
  type LoginFailure,
  loginFailure,
  loginFailureText,
  loginLocked,
  loginWaitText,
  offersLogout,
  sessionNeedsLogin,
} from './login.js';

const CJK = /[　-〿一-鿿＀-￯]/;
const NOW = Date.parse('2026-12-04T08:00:00Z');

afterEach(() => setLang('zh'));

describe('whether a browser logs in', () => {
  it('needs a login from elsewhere than the machine, until logged in', () => {
    expect(sessionNeedsLogin({ local: false, loggedIn: false })).toBe(true);
    expect(sessionNeedsLogin({ local: false, loggedIn: true })).toBe(false);
    expect(sessionNeedsLogin({ local: true, loggedIn: false })).toBe(false);
  });

  it('offers to log out only a login from elsewhere', () => {
    expect(offersLogout({ local: false, loggedIn: true })).toBe(true);
    expect(offersLogout({ local: false, loggedIn: false })).toBe(false);
    // On the Master's machine nothing needs a login, so there is none to end.
    expect(offersLogout({ local: true, loggedIn: false })).toBe(false);
    expect(offersLogout({ local: true, loggedIn: true })).toBe(false);
    expect(offersLogout(undefined)).toBe(false);
  });
});

describe('why a login failed', () => {
  it('tells a wrong token from none at all, by the 401 reason', () => {
    const wrong = new ApiError('访问令牌不对', 401, [], [], { loginReason: 'wrong_token' });
    expect(loginFailure(wrong, NOW)).toEqual({ kind: 'wrong_token' });
    const none = new ApiError('还没有访问令牌', 401, [], [], { loginReason: 'no_token' });
    expect(loginFailure(none, NOW)).toEqual({ kind: 'no_token' });
    const asked = new ApiError('需要登录', 401, [], [], { loginReason: 'login' });
    expect(loginFailure(asked, NOW)).toEqual({ kind: 'wrong_token' });
    // A 401 that asks for no login of the Master (a proxy's, say): what it said.
    expect(loginFailure(new ApiError('Unauthorized', 401), NOW)).toEqual({
      kind: 'other',
      message: 'Unauthorized',
    });
  });

  it('waits out a lockout for as long as the 429 says', () => {
    const locked = new ApiError('x', 429, [], [], { retryAfterMs: 8000 });
    expect(loginFailure(locked, NOW)).toEqual({ kind: 'locked', until: NOW + 8000 });
    // A 429 that does not say: a second.
    expect(loginFailure(new ApiError('x', 429), NOW)).toEqual({
      kind: 'locked',
      until: NOW + 1000,
    });
  });

  it('tells the Master did not answer', () => {
    expect(loginFailure(new ApiError('连接不上 Master', 0), NOW)).toEqual({ kind: 'unreachable' });
  });

  it('passes on anything else as it was said', () => {
    expect(loginFailure(new ApiError('请求体应为 …', 400), NOW)).toEqual({
      kind: 'other',
      message: '请求体应为 …',
    });
    expect(loginFailure(new SyntaxError('bad JSON'), NOW)).toEqual({
      kind: 'other',
      message: 'bad JSON',
    });
    expect(loginFailure('odd', NOW)).toEqual({ kind: 'other', message: 'odd' });
  });

  it('takes no try while locked out', () => {
    const locked: LoginFailure = { kind: 'locked', until: NOW + 2000 };
    expect(loginLocked(locked, NOW)).toBe(true);
    expect(loginLocked(locked, NOW + 1999)).toBe(true);
    expect(loginLocked(locked, NOW + 2000)).toBe(false);
    expect(loginLocked({ kind: 'wrong_token' }, NOW)).toBe(false);
    expect(loginLocked(null, NOW)).toBe(false);
  });
});

describe('what the login page says', () => {
  it('counts a wait in whole seconds, rounded up', () => {
    expect(loginWaitText(1)).toBe('1 秒');
    expect(loginWaitText(0)).toBe('1 秒');
    expect(loginWaitText(12_300)).toBe('13 秒');
    expect(loginWaitText(59_001)).toBe('1 分钟');
    expect(loginWaitText(125_000)).toBe('2 分 5 秒');
    expect(loginWaitText(15 * 60_000)).toBe('15 分钟');
  });

  it('tells each failure', () => {
    const locked: LoginFailure = { kind: 'locked', until: NOW + 12_000 };
    expect(loginFailureText(locked, NOW)).toBe('访问令牌输错太多次，请 12 秒后再试。');
    expect(loginFailureText(locked, NOW + 11_500)).toBe('访问令牌输错太多次，请 1 秒后再试。');
    expect(loginFailureText(locked, NOW + 12_000)).toBe('现在可以再试了。');
    expect(loginFailureText({ kind: 'wrong_token' }, NOW)).toMatch(/^访问令牌不对。/);
    expect(loginFailureText({ kind: 'no_token' }, NOW)).toContain('config.yaml 里设置 listen');
    expect(loginFailureText({ kind: 'no_token' }, NOW)).toContain('POST /api/session/rotate');
    expect(loginFailureText({ kind: 'unreachable' }, NOW)).toMatch(/^连不上 Master/);
    expect(loginFailureText({ kind: 'other', message: '出错了' }, NOW)).toBe('出错了');
  });

  it('says it all in English', () => {
    setLang('en');
    expect(loginWaitText(1000)).toBe('1 second');
    expect(loginWaitText(12_000)).toBe('12 seconds');
    expect(loginWaitText(60_000)).toBe('1 minute');
    expect(loginWaitText(61_000)).toBe('1 minute 1 second');
    expect(loginWaitText(125_000)).toBe('2 minutes 5 seconds');
    expect(loginWaitText(15 * 60_000)).toBe('15 minutes');
    const locked: LoginFailure = { kind: 'locked', until: NOW + 90_000 };
    expect(loginFailureText(locked, NOW)).toBe(
      'Too many wrong access tokens; try again in 1 minute 30 seconds.',
    );
    expect(loginFailureText(locked, NOW + 90_000)).toBe('You can try again now.');
    const texts = (['wrong_token', 'no_token', 'unreachable'] as const).map((kind) =>
      loginFailureText({ kind }, NOW),
    );
    expect(texts[0]).toMatch(/^The access token is wrong\./);
    expect(texts[1]).toContain('set listen in config.yaml');
    expect(texts[2]).toMatch(/^Cannot reach the Master/);
    for (const text of [...texts, loginFailureText(locked, NOW)]) expect(text).not.toMatch(CJK);
  });
});
