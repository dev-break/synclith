import 'fake-indexeddb/auto';
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SynclithClient } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import { until, wait } from './fake-server.js';

const serverPackage = fileURLToPath(new URL('../../server/', import.meta.url));
const localPython = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
const python = process.env['SYNCLITH_PYTHON'] ?? localPython;
const available = existsSync(python) || process.env['SYNCLITH_PYTHON'] !== undefined;
if (!available && process.env['CI']) throw new Error('Set SYNCLITH_PYTHON to run these tests');

type Data = { rates: Record<string, number> };

/** The real client against the real server, over HTTP and WebSocket. */
describe.skipIf(!available)('client and Python server', () => {
  const directory = mkdtempSync(join(tmpdir(), 'synclith-'));
  const env = { ...process.env, DATABASE_URL: `sqlite:///${join(directory, 'app.db')}` };
  const clients: SynclithClient<Data>[] = [];
  let port = 0;
  let server: ChildProcess;
  let namespace = 0;

  const start = async () => {
    server = spawn(python, ['-m', 'uvicorn', 'tests.server_app:app', '--port', String(port)], {
      cwd: serverPackage,
      env,
      stdio: 'ignore',
    });
    for (;;) {
      try {
        await fetch(`http://127.0.0.1:${port}/ref/manifest`);
        return;
      } catch {
        await wait(50);
      }
    }
  };
  const stop = async () => {
    server.kill('SIGKILL');
    await new Promise((resolve) => server.once('exit', resolve));
  };
  const setRate = async (percent: number) => {
    const url = `http://127.0.0.1:${port}/rates/vat/${percent}`;
    expect((await fetch(url, { method: 'PUT' })).status).toBe(200);
  };
  const open = async () => {
    const baseUrl = `http://127.0.0.1:${port}/ref`;
    const { context } = (await (await fetch(`${baseUrl}/manifest`)).json()) as { context: string };
    const client = createSynclith<Data>({
      baseUrl,
      datasets: { rates: {} },
      namespace: `integration-${namespace++}`,
      channel: { minDelayMs: 50, maxDelayMs: 200 },
      tabs: false,
    });
    clients.push(client);
    await client.activate(context);
    return client;
  };

  beforeAll(async () => {
    port = await new Promise((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    const code =
      'from tests.server_app import *; Base.metadata.create_all(engine); store.create_tables()';
    const prepared = spawnSync(python, ['-c', code], { cwd: serverPackage, env });
    expect(prepared.status, String(prepared.stderr)).toBe(0);
    await start();
  }, 20_000);

  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
  });

  afterAll(async () => {
    await stop();
    rmSync(directory, { recursive: true });
  });

  it('receives a committed change without asking for it', async () => {
    await setRate(12);
    const client = await open();
    expect(await client.load('rates')).toEqual({ vat: 12 });
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    const { requests } = client.metrics();
    await setRate(16);
    await until(() => client.get('rates').data?.['vat'] === 16);
    expect(client.metrics().requests).toBe(requests + 1);
    expect(client.metrics().missedUpdates).toBe(0);
  });

  it('recovers from a server crash and finds what it has missed', async () => {
    const client = await open();
    await client.ready();
    await until(() => client.status.connection === 'connected');
    await setRate(17);
    await stop();
    await until(() => client.status.connection !== 'connected');
    expect(client.get('rates').status).toBe('ready');
    await start();
    await setRate(18);
    await until(() => client.get('rates').data?.['vat'] === 18);
    await until(() => client.status.confirmed);
    expect(client.metrics().reconnects).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it('is refused when it was activated for somebody else', async () => {
    const client = createSynclith<Data>({
      baseUrl: `http://127.0.0.1:${port}/ref`,
      datasets: { rates: {} },
      storage: 'memory',
      tabs: false,
    });
    clients.push(client);
    await client.activate('somebody-else');
    await until(() => client.status.context === null);
    expect(client.get('rates').data).toBeUndefined();
  });
});
