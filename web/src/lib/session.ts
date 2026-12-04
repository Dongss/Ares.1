import { useSyncExternalStore } from 'react';
import type { LoginReason } from '../../../src/api/types.js';

// Whether the dashboard must log in before the API answers it. Set when the API answers 401 with
// `login: true` (api.ts) or the live stream is refused for want of a login (stream.ts); cleared
// by a login. While it is set, App shows the login page instead of the dashboard's pages.

const LOGIN_REASONS: readonly LoginReason[] = ['login', 'wrong_token', 'no_token'];

/**
 * Why the API asks for a login, by the structured fields of its answer: the `reason` of a 401
 * with `login: true` (`login` when it names none known); null for any other answer.
 */
export function loginRequiredReason(status: number, body: unknown): LoginReason | null {
  if (status !== 401 || !body || typeof body !== 'object') return null;
  const { login, reason } = body as { login?: unknown; reason?: unknown };
  if (login !== true) return null;
  return LOGIN_REASONS.find((r) => r === reason) ?? 'login';
}

/** null = no login needed, as far as the dashboard knows. */
let needed: LoginReason | null = null;
/** Counts the logins, so that an answer to a request sent before one does not undo it. */
let generation = 0;
const changeListeners = new Set<() => void>();

function set(value: LoginReason | null): void {
  if (needed === value) return;
  needed = value;
  for (const l of changeListeners) l();
}

/** Why a login is needed now; null when none is. */
export function loginNeeded(): LoginReason | null {
  return needed;
}

/** Which login the dashboard is at: pass it to `markLoginNeeded` for a request sent now. */
export function loginGeneration(): number {
  return generation;
}

/**
 * The dashboard needs a login, for `reason`. `since`: the `loginGeneration` when the request that
 * found it was sent; a login since then answered it already, so nothing changes.
 */
export function markLoginNeeded(reason: LoginReason, since: number = generation): void {
  if (since !== generation) return;
  set(reason);
}

/** A login succeeded: the dashboard's pages again, and earlier refusals no longer count. */
export function loginSucceeded(): void {
  generation++;
  set(null);
}

/** Why a login is needed, re-rendering when that changes; null when none is. */
export function useLoginNeeded(): LoginReason | null {
  return useSyncExternalStore(
    (onChange) => {
      changeListeners.add(onChange);
      return () => changeListeners.delete(onChange);
    },
    () => needed,
  );
}
