import { afterEach, describe, expect, it } from 'vitest';
import {
  loginGeneration,
  loginNeeded,
  loginRequiredReason,
  loginSucceeded,
  markLoginNeeded,
} from './session.js';

afterEach(() => loginSucceeded());

describe('which answers ask for a login', () => {
  it('is a 401 with login true, by its reason', () => {
    expect(loginRequiredReason(401, { error: 'x', login: true, reason: 'login' })).toBe('login');
    expect(loginRequiredReason(401, { error: 'x', login: true, reason: 'wrong_token' })).toBe(
      'wrong_token',
    );
    expect(loginRequiredReason(401, { error: 'x', login: true, reason: 'no_token' })).toBe(
      'no_token',
    );
    // A reason it does not know, or none: a login all the same.
    expect(loginRequiredReason(401, { error: 'x', login: true, reason: 'later' })).toBe('login');
    expect(loginRequiredReason(401, { error: 'x', login: true })).toBe('login');
  });

  it('goes by the structured field, not the words', () => {
    expect(loginRequiredReason(401, { error: '需要登录' })).toBeNull();
    expect(loginRequiredReason(401, { error: 'x', login: 'true' })).toBeNull();
    expect(loginRequiredReason(401, 'Unauthorized')).toBeNull();
    expect(loginRequiredReason(401, null)).toBeNull();
    expect(loginRequiredReason(403, { error: 'x', login: true })).toBeNull();
    expect(loginRequiredReason(429, { error: 'x', retryAfterMs: 1000 })).toBeNull();
  });
});

describe('whether the dashboard needs a login', () => {
  it('is set by a refusal and cleared by a login', () => {
    expect(loginNeeded()).toBeNull();
    markLoginNeeded('no_token');
    expect(loginNeeded()).toBe('no_token');
    markLoginNeeded('wrong_token');
    expect(loginNeeded()).toBe('wrong_token');
    loginSucceeded();
    expect(loginNeeded()).toBeNull();
  });

  it('is not set again by a refusal of a request sent before the login', () => {
    const before = loginGeneration();
    markLoginNeeded('login', before);
    loginSucceeded();
    expect(loginGeneration()).toBe(before + 1);
    // Answered only now, the login having come between.
    markLoginNeeded('login', before);
    expect(loginNeeded()).toBeNull();
    // A request sent after it is refused: that counts.
    markLoginNeeded('login', loginGeneration());
    expect(loginNeeded()).toBe('login');
  });
});
