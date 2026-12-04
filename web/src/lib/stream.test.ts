import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginNeeded, loginSucceeded, markLoginNeeded } from './session.js';
import { restartStream, stopStream, subscribe } from './stream.js';

/** An EventSource the test opens, refuses and breaks by hand. */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static made: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  private readonly handlers = new Map<string, ((e: unknown) => void)[]>();

  constructor(readonly url: string) {
    FakeEventSource.made.push(this);
  }

  addEventListener(type: string, handler: (e: unknown) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data?: unknown): void {
    for (const h of this.handlers.get(type) ?? []) h({ data: JSON.stringify(data) });
  }

  /** The Master answered with an error status: EventSource gives up for good. */
  refuse(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.emit('error');
  }
}

/** GET /api/session answering `view`, or failing as an unreachable Master when undefined. */
function session(view: { local: boolean; loggedIn: boolean } | undefined) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    if (!view) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(view), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return asked;
}

/** The clock's own setTimeout, before the tests fake it. */
const realSetTimeout = globalThis.setTimeout;

/** Lets the stream's look at the session finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => realSetTimeout(r, 0));
}

const latest = () => FakeEventSource.made.at(-1);

let unsubscribe: () => void = () => {};

beforeEach(() => {
  FakeEventSource.made = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  unsubscribe();
  stopStream();
  loginSucceeded();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the live stream when the Master refuses it', () => {
  it('asks for a login, and connects anew after one', async () => {
    const asked = session({ local: false, loggedIn: false });
    const events: unknown[] = [];
    unsubscribe = subscribe({ onEvent: (e) => events.push(e) });
    const first = latest();
    expect(first?.url).toBe('/api/stream');
    first?.refuse();
    await settle();
    expect(asked).toEqual(['/api/session']);
    expect(loginNeeded()).toBe('login');

    // Nothing connects while the login page is shown, not even after the wait.
    const again = subscribe({});
    vi.advanceTimersByTime(60_000);
    again();
    expect(FakeEventSource.made).toHaveLength(1);

    loginSucceeded();
    restartStream();
    expect(FakeEventSource.made).toHaveLength(2);
    const second = latest();
    second?.emit('event', { id: 1 });
    expect(events).toEqual([{ id: 1 }]);
  });

  it('keeps why the API asked for a login', async () => {
    session({ local: false, loggedIn: false });
    unsubscribe = subscribe({});
    latest()?.refuse();
    markLoginNeeded('no_token');
    await settle();
    expect(loginNeeded()).toBe('no_token');
  });

  it('connects again in a while when it needs no login', async () => {
    for (const view of [
      { local: false, loggedIn: true },
      { local: true, loggedIn: false },
    ]) {
      session(view);
      unsubscribe = subscribe({});
      const made = FakeEventSource.made.length;
      latest()?.refuse();
      await settle();
      expect(loginNeeded()).toBeNull();
      expect(FakeEventSource.made).toHaveLength(made);
      vi.advanceTimersByTime(5000);
      expect(FakeEventSource.made).toHaveLength(made + 1);
      unsubscribe();
      stopStream();
    }
  });

  it('connects again in a while when the Master does not answer', async () => {
    session(undefined);
    unsubscribe = subscribe({});
    latest()?.refuse();
    await settle();
    expect(loginNeeded()).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(FakeEventSource.made).toHaveLength(2);
  });

  it('leaves a broken connection to EventSource, which reconnects by itself', async () => {
    const asked = session({ local: false, loggedIn: false });
    unsubscribe = subscribe({});
    latest()?.emit('error');
    await settle();
    vi.advanceTimersByTime(60_000);
    expect(asked).toEqual([]);
    expect(FakeEventSource.made).toHaveLength(1);
  });

  it('closes on a stop, and a restart replaces it', async () => {
    session({ local: false, loggedIn: true });
    unsubscribe = subscribe({});
    const first = latest();
    restartStream();
    expect(first?.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.made).toHaveLength(2);
    // The refusal of the replaced one no longer matters.
    first?.emit('error');
    await settle();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.made).toHaveLength(2);
    stopStream();
    expect(latest()?.readyState).toBe(FakeEventSource.CLOSED);
  });
});
