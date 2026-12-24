import { createSynclith } from 'synclith';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Listener, revisionOf, sync } from './protocol.js';
import type { ServerName } from './servers.js';
import { createDatabase, freePort, TestServer, until } from './servers.js';

const DATABASES = (
  [
    ['SQLite', 'sqlite', {}],
    ['PostgreSQL', 'postgres', {}],
    // Polls happen once a minute, which is longer than any test waits.
    ['PostgreSQL, with signals instead of polls', 'postgres', { SIGNALS: '1' }],
  ] as const
).filter(([, kind]) => kind === 'sqlite' || process.env['SYNCLITH_TEST_POSTGRES_URL']);
// The first one creates the tables and the epoch. The second one has to accept them.
const PAIRS: [ServerName, ServerName][] = [
  ['Python', 'Node.js'],
  ['Node.js', 'Python'],
];

/**
 * Servers in different languages behind one address. A client may talk to one now and to the
 * other a moment later, and must not notice.
 */
describe.each(DATABASES)('servers that share %s', (_name, kind, env) => {
  describe.each(PAIRS)('%s first, then %s', (one, two) => {
    let database: Awaited<ReturnType<typeof createDatabase>>;
    let first: TestServer;
    let second: TestServer;

    beforeAll(async () => {
      database = await createDatabase(kind);
      first = await new TestServer(one, database.url, await freePort(), env).start();
      second = await new TestServer(two, database.url, await freePort(), env).start();
    });
    afterAll(async () => {
      await Promise.all([first.kill(), second.kill()]);
      await database.drop();
    });
    beforeEach(() => first.control('reset'));

    it('agree on contexts and versions of every user', async () => {
      for (const user of ['alice', 'bob', 'eve']) {
        const { context, versions } = await first.manifest(user);
        expect(await second.manifest(user)).toEqual({ protocol: 1, context, versions });
      }
    });

    it('confirm what the other one has delivered', async () => {
      const { versions } = await first.manifest();
      const nothing = Object.fromEntries(Object.keys(versions).map((name) => [name, null]));
      const { changed } = await sync(first, 'alice', nothing);
      expect((await sync(second, 'alice', nothing)).changed).toEqual(changed);
      const known = Object.fromEntries(
        Object.entries(changed).map(([name, { version }]) => [name, version]),
      );
      expect((await sync(second, 'alice', known)).changed).toEqual({});
    });

    it('announce each other’s changes', async () => {
      for (const [writer, reader] of [
        [first, second],
        [second, first],
      ] as const) {
        const listener = await Listener.open(reader);
        await listener.next('ready');
        await writer.change('departments', [writer.name], { org: 'acme' });
        const { departments } = (await writer.manifest()).versions;
        await listener.hears('departments', departments!);
        const answer = await sync(reader, 'alice', { departments: null });
        expect(answer.changed['departments']).toEqual({
          version: departments,
          data: [writer.name],
        });
        await writer.control('user', { name: 'alice', role: 'clerk' });
        expect(Object.keys((await listener.next('manifest')).versions!)).not.toContain('payroll');
        await writer.control('user', { name: 'alice' });
        await listener.next('manifest');
        listener.close();
      }
    });

    it('refuse operations that rely on what the other one has changed', async () => {
      const { versions } = await first.manifest();
      const order = () =>
        second.request('/orders', 'alice', {
          method: 'POST',
          body: JSON.stringify({ versions, datasets: ['countries', 'limits'] }),
        });
      expect((await order()).status).toBe(200);
      await first.change('countries', ['FR']);
      const refused = await order();
      expect(refused.status).toBe(409);
      const { countries } = (await first.manifest()).versions;
      expect(await refused.json()).toMatchObject({ error: { datasets: { countries } } });
    });

    it('never give the same revision to two changes', async () => {
      const revision = async () => revisionOf((await first.manifest()).versions['countries']!);
      const before = await revision();
      await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          [first, second][index % 2]!.change('countries', [index]),
        ),
      );
      expect(await revision()).toBe(before + 40);
    });

    it('take locks in the same order, so that nobody waits for the other', async () => {
      const datasets = ['payroll', 'countries', 'labels', 'limits', 'departments'];
      const { versions } = await first.manifest();
      const answers = await Promise.all(
        Array.from({ length: 60 }, async (_, index) => {
          const server = [first, second][index % 2]!;
          // Named in any order. The libraries have to sort them.
          const named = index % 4 < 2 ? datasets : datasets.toReversed();
          if (index % 3 > 0) return server.control('touch', { datasets: named }).then(() => 204);
          const body = JSON.stringify({ versions, datasets: named });
          return (await server.request('/orders', 'alice', { method: 'POST', body })).status;
        }),
      );
      expect(answers.filter((status) => ![200, 204, 409].includes(status))).toEqual([]);
    });

    it('begin a new epoch together', async () => {
      const listener = await Listener.open(second);
      await listener.next('ready');
      await first.control('rotate');
      const { versions } = await first.manifest();
      await listener.hears('countries', versions['countries']!);
      expect((await second.manifest()).versions).toEqual(versions);
      listener.close();
    });

    it('can replace each other under a client that is connected', async () => {
      const port = await freePort();
      let current = await new TestServer(one, database.url, port, env).start();
      const { context } = await current.manifest();
      const client = createSynclith<{ countries: string[] }>({
        baseUrl: current.baseUrl,
        datasets: { countries: {} },
        headers: () => ({ Authorization: 'Bearer alice' }),
        channel: { token: () => 'alice', minDelayMs: 20, maxDelayMs: 100 },
        storage: 'memory',
        tabs: false,
      });
      try {
        await client.activate(context);
        await client.ready();
        const isCalm = () => client.status.connection === 'connected' && client.status.confirmed;
        await until(isCalm, 'the first connection');
        for (const next of [two, one]) {
          const { requests } = client.metrics();
          await current.kill();
          await until(() => client.status.connection !== 'connected', 'the loss');
          current = await new TestServer(next, database.url, port, env).start();
          await until(isCalm, `the connection to ${next}`);
          // The new server speaks of the same versions, so nothing had to be downloaded.
          const { updates, discardedResponses } = client.metrics();
          expect([updates, discardedResponses]).toEqual([0, 0]);
          expect(client.metrics().requests - requests).toBeLessThanOrEqual(1);
        }
        await second.change('countries', ['FR']);
        await until(() => client.get('countries').data?.[0] === 'FR', 'the change');
      } finally {
        client.destroy();
        await current.kill();
      }
    });
  });
});
