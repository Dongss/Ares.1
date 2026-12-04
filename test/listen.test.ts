import { existsSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { apiTokenFile, readApiToken } from '../src/api/auth.js';
import type { AccessView, HealthView } from '../src/api/types.js';
import { type Harness, harness, tmpDir } from './helpers.js';

// The Master listening for real, on port 0: on 127.0.0.1 alone by default; on another address
// with the access token made first, and on 127.0.0.1 still, where the scripts look for it.

/** An IPv4 address of this machine other than a loopback one, if it has any. */
function lanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

const lan = lanAddress();
const hasIPv6Loopback = Object.values(networkInterfaces()).some((list) =>
  list?.some((entry) => entry.address === '::1'),
);
/** A specific address other than 127.0.0.1 this machine can listen on, if it has one. */
const specific = lan ?? (hasIPv6Loopback ? '::1' : undefined);

/** `host` as it goes into a URL: an IPv6 address in brackets. */
function urlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/** A request that never waits long, should a connection be neither taken nor refused. */
function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
}

let h: Harness | undefined;
const homes: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await h?.close();
  h = undefined;
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function newHome(): string {
  const home = tmpDir('ares1-listen-');
  homes.push(home);
  return home;
}

function occupy(host: string, port: number): Promise<number> {
  const server = createServer();
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

describe('Master.listen', () => {
  it('listens on 127.0.0.1 alone by default, and makes no access token', async () => {
    h = await harness({ home: newHome() });
    const url = await h.master.listen(0);
    const port = h.master.port;
    expect(port).toBeGreaterThan(0);
    expect(url).toBe(`http://127.0.0.1:${port}`);
    const health = (await (await get(`${url}/api/health`)).json()) as HealthView;
    expect(health).toHaveProperty('version');
    expect(health.ok).toBe(true);
    expect((await get(`${url}/api/runs`)).status).toBe(200);
    expect(h.master.remoteListen).toBeNull();
    expect(h.master.listening).toEqual({ host: '127.0.0.1', port, remote: false });
    expect(existsSync(apiTokenFile(h.master.paths))).toBe(false);
    // Nothing answers on this machine's other addresses.
    if (lan) await expect(get(`http://${lan}:${port}/api/health`)).rejects.toThrow();
  });

  it('on 0.0.0.0, makes the access token (0600) first and still answers at 127.0.0.1', async () => {
    const home = newHome();
    h = await harness({ home, config: 'listen: 0.0.0.0\n' });
    expect(existsSync(apiTokenFile(h.master.paths))).toBe(false);
    const url = await h.master.listen(0);
    const port = h.master.port;
    expect(url).toBe(`http://127.0.0.1:${port}`);

    const file = apiTokenFile(h.master.paths);
    expect(h.master.remoteListen).toEqual({ host: '0.0.0.0', tokenFile: file, tokenCreated: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = readApiToken(h.master.paths) ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(JSON.stringify(h.master.remoteListen)).not.toContain(token);

    // From this machine, as before: the whole health, the API without a login.
    const health = (await (await get(`${url}/api/health`)).json()) as HealthView;
    expect(health).toHaveProperty('version');
    expect((await get(`${url}/api/runs`)).status).toBe(200);
    // Where it listens and where the token is, never the token.
    expect(h.master.listening).toEqual({ host: '0.0.0.0', port, remote: true });
    const access = await get(`${url}/api/access`);
    const accessText = await access.text();
    expect(JSON.parse(accessText)).toEqual({
      listen: '0.0.0.0',
      port,
      remote: true,
      tokenRequired: true,
      tokenFile: file,
      tokenExists: true,
      local: true,
    } satisfies AccessView);
    expect(accessText).not.toContain(token);

    // From this machine's other address: like a request from elsewhere.
    if (lan) {
      const remote = `http://${lan}:${port}`;
      expect(await (await get(`${remote}/api/health`)).json()).toEqual({ ok: true });
      expect((await get(`${remote}/api/runs`)).status).toBe(401);
      const res = await get(`${remote}/api/runs`, { authorization: `Bearer ${token}` });
      expect(res.status).toBe(200);
    }
    await h.close();
    h = undefined;

    // The next start keeps the token.
    h = await harness({ home, config: 'listen: 0.0.0.0\n' });
    await h.master.listen(0);
    expect(h.master.remoteListen).toEqual({
      host: '0.0.0.0',
      tokenFile: file,
      tokenCreated: false,
    });
    expect(readApiToken(h.master.paths)).toBe(token);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(specific === undefined)(
    'on a specific address, listens on the same port of 127.0.0.1 too, and closes both',
    async () => {
      const host = specific ?? '';
      h = await harness({ home: newHome() });
      // The CLI's --listen overrides config.yaml's.
      const url = await h.master.listen(0, host);
      const port = h.master.port;
      expect(url).toBe(`http://127.0.0.1:${port}`);
      const at = `http://${urlHost(host)}:${port}`;
      expect((await get(`${url}/api/health`)).status).toBe(200);
      expect((await get(`${at}/api/health`)).status).toBe(200);
      if (host === '::1') {
        // A loopback address: no token.
        expect(h.master.remoteListen).toBeNull();
      } else {
        expect(h.master.remoteListen).toMatchObject({ host, tokenCreated: true });
        expect(statSync(apiTokenFile(h.master.paths)).mode & 0o777).toBe(0o600);
      }

      await h.close();
      h = undefined;
      await expect(get(`${url}/api/health`)).rejects.toThrow();
      await expect(get(`${at}/api/health`)).rejects.toThrow();
    },
  );

  it.skipIf(specific === undefined)(
    'fails, listening nowhere, when the port of 127.0.0.1 is taken',
    async () => {
      const host = specific ?? '';
      const port = await occupy('127.0.0.1', 0);
      h = await harness({ home: newHome() });
      await expect(h.master.listen(port, host)).rejects.toThrow(/EADDRINUSE/);
      // The server on the specific address is closed again: its port can be taken.
      expect(await occupy(host, port)).toBe(port);
    },
  );
});
