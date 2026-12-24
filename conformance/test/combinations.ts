// Before the document. It would attach itself to the window otherwise, where nobody looks.
import 'fake-indexeddb/auto';
import './apps/dom.js';
import type { SynclithClient, SynclithEvent, SynclithOptions } from 'synclith';
import { createSynclith } from 'synclith';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountReact } from './apps/react.js';
import type { App, Data, Line, Mount } from './apps/screen.js';
import { mountVue } from './apps/vue.js';
import type { ServerName } from './servers.js';
import { createDatabase, freePort, TestServer, until } from './servers.js';

/** Every integration of a client. Another framework takes one more line, and `apps/<name>`. */
const CLIENTS: [string, Mount][] = [
  ['Vue', mountVue],
  ['React', mountReact],
];

/**
 * The same application in every framework, against every server. The tests look at the screen
 * only. They do not know which combination it is.
 */
export const testCombinations = (serverName: ServerName) => {
  let database: Awaited<ReturnType<typeof createDatabase>>;
  let server: TestServer;

  beforeAll(async () => {
    database = await createDatabase();
    server = await new TestServer(serverName, database.url, await freePort()).start();
  });
  afterAll(async () => {
    await server.kill();
    await database.drop();
  });
  beforeEach(async () => {
    // A test that has failed may have left it stopped.
    if (!server.isRunning) await server.start();
    await server.control('reset');
  });

  describe.each(CLIENTS)(`%s with ${serverName}`, (clientName, mount) => {
    /** A browser: it keeps its storage, and it is signed in as one user at a time. */
    let namespace = 0;
    let user = 'alice';
    let client: SynclithClient<Data>;
    let app: App;
    let events: SynclithEvent[];

    const openPage = (options: Partial<SynclithOptions<Data>> = {}) => {
      events = [];
      client = createSynclith<Data>({
        baseUrl: server.baseUrl,
        namespace: `${serverName}-${clientName}-${namespace}`,
        datasets: {
          countries: {},
          departments: {},
          limits: { policy: 'verify-first' },
          payroll: { persist: false, schema: 3 },
          currencies: { preload: false },
        },
        headers: () => ({ Authorization: `Bearer ${user}` }),
        channel: {
          token: () => user,
          minDelayMs: 20,
          maxDelayMs: 100,
        },
        ...options,
      });
      client.onEvent((event) => events.push(event));
      app = mount(client);
    };
    const closePage = () => {
      app.unmount();
      client.destroy();
    };
    const signIn = async (name = user) => {
      user = name;
      await client.activate((await server.manifest(name)).context);
    };
    const shows = (expected: Partial<Record<Line, string>>) =>
      until(
        () => Object.entries(expected).every(([line, text]) => app.read(line as Line) === text),
        () => {
          const lines = Object.keys(expected).map((line) => [line, app.read(line as Line)]);
          const shown = JSON.stringify(Object.fromEntries(lines));
          return `${JSON.stringify(expected)}, but the screen shows ${shown}`;
        },
      );
    const settled = async () => {
      await shows({ connection: 'connected', confirmed: 'true' });
      // The connection may have brought news about datasets that this user cannot see.
      await until(() => !client.status.syncing, 'the last request');
    };

    beforeEach(() => {
      namespace += 1;
      user = 'alice';
      openPage();
    });
    afterEach(closePage);

    it('shows data after signing in, and nothing after signing out', async () => {
      expect(app.read('session')).toBe('closed');
      expect(app.read('countries')).toBe('none');
      await signIn();
      await shows({
        countries: 'KZ, DE',
        'countries-state': 'ready, confirmed',
        departments: 'Finance',
        limits: '100 for a manager',
        payroll: 'secret salary',
        ready: 'true',
        session: 'open',
      });
      await client.deactivate();
      await shows({ countries: 'none', payroll: 'idle', ready: 'false', session: 'closed' });
    });

    it('shows a change as soon as it is committed, with one request', async () => {
      await signIn();
      await settled();
      const { requests } = client.metrics();
      await server.change('countries', ['XX'], { commit: false });
      await server.change('countries', ['FR', 'IT']);
      await shows({ countries: 'FR, IT', confirmed: 'true' });
      expect(client.metrics()).toMatchObject({ requests: requests + 1, missedUpdates: 0 });
      // A change in another organization is none of our business.
      await server.change('departments', ['Legal'], { org: 'globex' });
      await server.change('departments', ['Legal'], { org: 'acme' });
      await shows({ departments: 'Legal' });
      expect(client.metrics().requests).toBe(requests + 2);
    });

    it('loads a dataset that is offered later, and drops one that is withdrawn', async () => {
      await signIn();
      await settled();
      expect(app.read('currencies')).toBe('none');
      await server.control('currencies', { offered: true });
      await shows({ currencies: 'KZT' });
      await server.control('currencies', { offered: false });
      await shows({ currencies: 'none' });
    });

    it('shows the cache at once after a reload, even without a server', async () => {
      await signIn();
      await settled();
      const { context } = await server.manifest();
      closePage();
      await server.kill();
      openPage();
      await client.activate(context);
      expect(client.status.storage).toBe('persistent');
      await shows({
        countries: 'KZ, DE',
        'countries-state': 'ready, unconfirmed',
        departments: 'Finance',
      });
      // One has to be confirmed first, the other must not be kept in the browser at all.
      expect(app.read('limits')).not.toContain('100');
      expect(app.read('payroll')).not.toContain('salary');
      await shows({ 'countries-error': 'network' });

      await server.start();
      await server.change('countries', ['FR']);
      await shows({ countries: 'FR', limits: '100 for a manager', payroll: 'secret salary' });
      await shows({ 'countries-error': 'none', confirmed: 'true' });
    });

    it('transfers nothing after a reload if nothing has changed', async () => {
      await signIn();
      await settled();
      closePage();
      openPage();
      await signIn();
      await settled();
      const { cacheHits, initialLoads, updates } = client.metrics();
      // Only what must not be stored is downloaded again.
      expect({ cacheHits, initialLoads, updates }).toEqual({
        cacheHits: 3,
        initialLoads: 1,
        updates: 0,
      });
    });

    it('finds out what has happened while the server was gone', async () => {
      await signIn();
      await settled();
      await server.kill();
      await shows({ connection: 'waiting' });
      expect(app.read('countries')).toBe('KZ, DE');
      await server.start();
      await server.change('countries', ['FR']);
      await shows({ countries: 'FR', connection: 'connected', confirmed: 'true' });
      expect(client.metrics().reconnects).toBeGreaterThan(0);
    });

    it('follows a change of permissions', async () => {
      await signIn();
      await settled();
      await server.control('user', { name: 'alice', role: 'clerk' });
      await shows({ limits: '100 for a clerk', payroll: 'unavailable', ready: 'true' });
      await server.control('user', { name: 'alice', role: 'guest' });
      await shows({ limits: 'unavailable' });
      await server.control('user', { name: 'alice' });
      await shows({ limits: '100 for a manager', payroll: 'secret salary' });
      // What everybody may see has never been downloaded again.
      expect(
        events.filter((event) => event.type === 'updated' && event.dataset === 'countries'),
      ).toHaveLength(1);
    });

    it('never shows data of one user to another', async () => {
      await signIn('alice');
      await shows({ departments: 'Finance', payroll: 'secret salary' });
      await settled();
      const { context } = await server.manifest('eve');
      user = 'eve';
      void client.activate(context);
      // The framework may draw first. After that, nothing of Alice may be left.
      await new Promise((resolve) => setImmediate(resolve));
      await until(() => {
        expect(app.read('departments')).not.toBe('Finance');
        expect(app.read('payroll')).not.toContain('salary');
        expect(app.read('limits')).not.toContain('manager');
        return app.read('departments') === 'Research';
      }, 'the data of the next user');
      await shows({ payroll: 'unavailable', limits: '100 for a clerk' });
      closePage();
      openPage();
      await signIn('bob');
      await shows({ departments: 'Finance', payroll: 'unavailable' });
      const downloaded = events.filter(({ type }) => type === 'updated');
      expect(downloaded.length).toBeGreaterThan(0);
      expect(client.metrics().cacheHits).toBe(0);
    });

    it('clears the screen if the browser is signed in as somebody else', async () => {
      await signIn('alice');
      await settled();
      // In another tab. This one knows nothing about it.
      user = 'eve';
      await client.check().catch(() => undefined);
      await shows({ session: 'closed', countries: 'none', payroll: 'idle' });
      expect(events.some(({ type }) => type === 'context_mismatch')).toBe(true);
    });

    it('stops when the session has ended, and continues after signing in again', async () => {
      await signIn();
      await settled();
      await server.control('user', { name: 'alice', active: false });
      await shows({ session: 'suspended', connection: 'off' });
      await server.control('user', { name: 'alice' });
      await signIn();
      await shows({ session: 'open', connection: 'connected', countries: 'KZ, DE' });
      expect(events.filter(({ type }) => type === 'unauthorized')).toHaveLength(1);
    });

    it('sends the user back if an operation relied on outdated data', async () => {
      await signIn();
      await settled();
      const order = (versions: object) =>
        server.request('/orders', user, {
          method: 'POST',
          body: JSON.stringify({ versions, datasets: ['countries', 'limits'] }),
        });
      const versions = client.versions(['countries', 'limits']);
      expect((await order(versions)).status).toBe(200);
      await server.change('limits', 50);
      const refused = await order(versions);
      expect(refused.status).toBe(409);
      expect(await client.resolveStale(await refused.json())).toEqual(['limits']);
      await shows({ limits: '50 for a manager' });
      expect((await order(client.versions(['countries', 'limits']))).status).toBe(200);
    });

    it('keeps the data if the server cannot load a new version, and tries again', async () => {
      await signIn();
      await settled();
      await server.control('fail', { dataset: 'countries', failing: true });
      await server.change('countries', ['FR']);
      await shows({ 'countries-error': 'load_failed', 'countries-state': 'ready, stale' });
      expect(app.read('countries')).toBe('KZ, DE');
      await server.control('fail', { dataset: 'countries', failing: false });
      await shows({ countries: 'FR', 'countries-error': 'none' });
    });

    it('works without WebSockets', async () => {
      closePage();
      openPage({ channel: false, fallbackIntervalMs: 50 });
      await signIn();
      await shows({ countries: 'KZ, DE', connection: 'off', confirmed: 'true' });
      await server.change('countries', ['FR']);
      await shows({ countries: 'FR' });
      await server.control('rotate');
      await server.change('countries', ['IT']);
      await shows({ countries: 'IT' });
      expect(client.metrics().notifications).toBe(0);
    });

    it('survives a new epoch', async () => {
      await signIn();
      await settled();
      await server.control('rotate');
      const epoch = (await server.manifest()).versions['countries']!.split('.')[0]!;
      await until(() => client.get('countries').version?.startsWith(`${epoch}.`), 'the epoch');
      await shows({ countries: 'KZ, DE', confirmed: 'true' });
      expect(client.metrics().missedUpdates).toBe(0);
    });
  });
};
