import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { LiveAgentEvent, LiveNotice } from '../../../src/api/types.js';
import type { EventRow } from '../../../src/store/types.js';
import { api } from './api.js';
import { sessionNeedsLogin } from './login.js';
import { loginGeneration, loginNeeded, markLoginNeeded } from './session.js';

// One shared SSE connection to GET /api/stream for the whole page.

export interface StreamListener {
  onEvent?: (event: EventRow) => void;
  onAgent?: (event: LiveAgentEvent) => void;
  /** Changes of what the Master keeps in memory only, which no event tells of. */
  onNotice?: (notice: LiveNotice) => void;
  /** Called after a reconnect: anything may have been missed, so reload. */
  onReconnect?: () => void;
}

/** The wait before connecting again when the Master refused the stream, asking for no login. */
const REFUSED_RETRY_MS = 5000;

const listeners = new Set<StreamListener>();
const statusListeners = new Set<() => void>();
let source: EventSource | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let connected = false;
let everConnected = false;

function setConnected(value: boolean): void {
  if (connected === value) return;
  connected = value;
  for (const l of statusListeners) l();
}

function ensureConnected(): void {
  // While a login is needed the Master would only refuse it; a login restarts it.
  if (source || retryTimer || loginNeeded() !== null) return;
  const es = new EventSource('/api/stream');
  source = es;
  es.addEventListener('open', () => {
    setConnected(true);
    if (everConnected) for (const l of listeners) l.onReconnect?.();
    everConnected = true;
  });
  es.addEventListener('error', () => {
    setConnected(false);
    // EventSource reconnects by itself after a network error, but gives up for good when the
    // Master answers with an error status: a 401 when a login is needed.
    if (es.readyState === EventSource.CLOSED && source === es) void refused(es);
  });
  es.addEventListener('event', (e) => {
    const data = JSON.parse((e as MessageEvent<string>).data) as EventRow;
    for (const l of listeners) l.onEvent?.(data);
  });
  es.addEventListener('agent', (e) => {
    const data = JSON.parse((e as MessageEvent<string>).data) as LiveAgentEvent;
    for (const l of listeners) l.onAgent?.(data);
  });
  es.addEventListener('notice', (e) => {
    const data = JSON.parse((e as MessageEvent<string>).data) as LiveNotice;
    for (const l of listeners) l.onNotice?.(data);
  });
}

/**
 * The Master refused the stream `es`, which will not try again. EventSource does not say with
 * what status, so ask the Master whether a login is needed: then the dashboard shows its login
 * page, and the stream waits for `restartStream`. Otherwise (a proxy's error while the Master
 * restarts, say) connect again in a while.
 */
async function refused(es: EventSource): Promise<void> {
  const since = loginGeneration();
  let login = false;
  try {
    login = sessionNeedsLogin(await api.session());
  } catch {
    // The Master cannot be reached either: connect again in a while.
  }
  // Restarted or stopped meanwhile: that one decides.
  if (source !== es) return;
  source = undefined;
  if (login) {
    // A refused request of the API may have told why already, more precisely.
    if (loginNeeded() === null) markLoginNeeded('login', since);
    if (loginNeeded() !== null) return;
  }
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (listeners.size > 0 || statusListeners.size > 0) ensureConnected();
  }, REFUSED_RETRY_MS);
}

/** Closes the stream, if open, until something subscribes again or `restartStream`. */
export function stopStream(): void {
  source?.close();
  source = undefined;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  setConnected(false);
}

/**
 * Closes the stream and opens it anew: after a login, which the old connection, refused or made
 * before it, does not carry.
 */
export function restartStream(): void {
  stopStream();
  ensureConnected();
}

export function subscribe(listener: StreamListener): () => void {
  ensureConnected();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribe for the lifetime of the component; the latest callbacks are always used. */
export function useStream(listener: StreamListener): void {
  const ref = useRef(listener);
  ref.current = listener;
  useEffect(
    () =>
      subscribe({
        onEvent: (e) => ref.current.onEvent?.(e),
        onAgent: (e) => ref.current.onAgent?.(e),
        onNotice: (n) => ref.current.onNotice?.(n),
        onReconnect: () => ref.current.onReconnect?.(),
      }),
    [],
  );
}

export function useConnected(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      ensureConnected();
      statusListeners.add(onChange);
      return () => statusListeners.delete(onChange);
    },
    () => connected,
  );
}
