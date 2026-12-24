import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Known } from './protocol.js';
import { conforming, digest, Listener, revisionOf, scopeOf, sync } from './protocol.js';
import type { ServerName } from './servers.js';
import { createDatabase, freePort, TestServer, until, wait } from './servers.js';

/** What every server has to do. Nothing here knows how it is written. */
export const testServer = (name: ServerName) => {
  let database: Awaited<ReturnType<typeof createDatabase>>;
  let server: TestServer;
  const listeners: Listener[] = [];
  const listen = async (user?: string) => {
    const listener = await Listener.open(server, user);
    listeners.push(listener);
    return listener;
  };

  beforeAll(async () => {
    database = await createDatabase();
    server = await new TestServer(name, database.url, await freePort()).start();
  });
  afterAll(async () => {
    await server.kill();
    await database.drop();
  });
  beforeEach(() => server.control('reset'));
  afterEach(() => {
    for (const listener of listeners.splice(0)) listener.close();
  });

  const post = (body: unknown, user: string | null = 'alice') =>
    server.request('/ref/sync', user, {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const refusal = async (response: Response) => {
    const { error } = conforming<{ error: { code: string } }>('error', await response.json());
    return [response.status, error.code];
  };

  describe('POST /sync', () => {
    it('delivers everything to a client that has nothing', async () => {
      const { versions } = await server.manifest();
      const known = Object.fromEntries(Object.keys(versions).map((dataset) => [dataset, null]));
      const answer = await sync(server, 'alice', known);
      expect(answer.changed).toEqual({
        countries: { version: versions['countries'], data: ['KZ', 'DE'] },
        departments: { version: versions['departments'], data: ['Finance'] },
        limits: { version: versions['limits'], data: { role: 'manager', limit: 100 } },
        payroll: { version: versions['payroll'], data: ['secret salary'] },
        labels: {
          version: versions['labels'],
          data: { text: 'Затраты', grants: ['read', 'write'] },
        },
      });
    });

    it('confirms what is current and sends only what has changed', async () => {
      const { versions } = await server.manifest();
      expect((await sync(server, 'alice', versions)).current.sort()).toEqual(
        Object.keys(versions).sort(),
      );
      await server.change('countries', ['KZ']);
      const answer = await sync(server, 'alice', versions);
      expect(Object.keys(answer.changed)).toEqual(['countries']);
      expect(answer.changed['countries']!.data).toEqual(['KZ']);
      expect(revisionOf(answer.changed['countries']!.version)).toBeGreaterThan(
        revisionOf(versions['countries']!),
      );
    });

    it('answers for names that cannot be written in UTF-8', async () => {
      const answer = await sync(server, 'alice', { '\ud800': null });
      expect(answer.unavailable).toEqual(['\ud800']);
    });

    it('leaves the data out if it is not wanted', async () => {
      const answer = await sync(server, 'alice', { countries: null }, { data: false });
      expect(Object.keys(answer.changed['countries']!)).toEqual(['version']);
    });

    it('ignores properties it does not know', async () => {
      await sync(server, 'alice', { countries: null }, { later: { nested: true } });
    });

    it('reports copies that are newer than its own', async () => {
      const { versions } = await server.manifest();
      const ahead = versions['countries']!.replace(/\d+$/, '999999');
      expect((await sync(server, 'alice', { countries: ahead })).ahead).toEqual(['countries']);
    });

    it.each([
      ['no version at all', 'nonsense'],
      ['another epoch', 'other.1.0.999'],
      ['another schema', 'SCHEMA'],
      ['too many digits', 'e.1.0.9999999999999999'],
      ['a line break', 'e.1.0.1\n'],
    ])('sends the data to a client whose copy has %s', async (_what, stamp) => {
      const { versions } = await server.manifest();
      const known = stamp === 'SCHEMA' ? versions['payroll']!.replace('.3.', '.2.') : stamp;
      const answer = await sync(server, 'alice', { payroll: known });
      expect(answer.changed['payroll']!.data).toEqual(['secret salary']);
    });

    it('does not tell unknown and forbidden datasets apart', async () => {
      const known: Known = { payroll: null, 'no-such-thing': null, constructor: null, '': null };
      const answer = await sync(server, 'bob', known);
      expect(answer.unavailable.sort()).toEqual(['', 'constructor', 'no-such-thing', 'payroll']);
      expect(JSON.stringify(answer)).not.toContain('salary');
    });

    it('delivers the others when one dataset fails, and does not say why', async () => {
      await server.change('limits', 200);
      await server.control('fail', { dataset: 'limits', failing: true });
      const answer = await sync(server, 'alice', { limits: null, countries: null });
      expect(answer.failed).toEqual(['limits']);
      expect(Object.keys(answer.changed)).toEqual(['countries']);
      expect(JSON.stringify(answer)).not.toContain('hunter2');
      await server.control('fail', { dataset: 'limits', failing: false });
      const again = await sync(server, 'alice', { limits: null });
      expect(again.changed['limits']!.data).toEqual({ role: 'manager', limit: 200 });
    });

    it('loads a new version once, however many clients ask', async () => {
      await server.change('countries', ['FR']);
      const before = await server.stats();
      await server.control('hold', { dataset: 'countries', held: true });
      const { context } = await server.manifest();
      const body = { protocol: 1, context, known: { countries: null } };
      const requests = Array.from({ length: 10 }, async () => (await post(body)).json());
      await until(async () => (await server.stats())['waiting'] === 1, 'the loader');
      // Time for the others to arrive. None of them may start another one.
      await wait(150);
      expect((await server.stats())['waiting']).toBe(1);
      await server.control('hold', { dataset: 'countries', held: false });
      for (const answer of await Promise.all(requests)) {
        expect(answer).toMatchObject({ changed: { countries: { data: ['FR'] } } });
      }
      expect((await server.stats())['loads']).toBe((before['loads'] ?? 0) + 1);
    });

    it('never labels old data with a new version', async () => {
      await server.change('countries', ['old']);
      const old = (await server.manifest()).versions['countries'];
      await server.control('hold', { dataset: 'countries', held: true });
      const loading = sync(server, 'alice', { countries: null });
      // The loader has read the data, and has not returned it yet.
      await until(async () => (await server.stats())['waiting'] === 1, 'the loader');
      await server.change('countries', ['new']);
      await server.control('hold', { dataset: 'countries', held: false });
      const first = (await loading).changed['countries']!;
      expect(first).toEqual({ version: old, data: ['old'] });
      const second = await sync(server, 'alice', { countries: first.version });
      expect(second.changed['countries']!.data).toEqual(['new']);
    });

    it('refuses requests it cannot trust', async () => {
      const { context } = await server.manifest();
      const body = { protocol: 1, context, known: { countries: null } };
      expect(await refusal(await post(body, null))).toEqual([401, 'unauthenticated']);
      expect(await refusal(await post(body, 'nobody'))).toEqual([401, 'unauthenticated']);
      expect(await refusal(await post(body, 'banned'))).toEqual([401, 'unauthenticated']);
      expect(await refusal(await post(body, 'bob'))).toEqual([409, 'context_mismatch']);
      for (const [change, status, code] of [
        [{ protocol: 2 }, 400, 'unsupported_protocol'],
        [{ protocol: undefined }, 400, 'unsupported_protocol'],
        [{ protocol: true }, 400, 'unsupported_protocol'],
        [{ context: '\ud800' }, 409, 'context_mismatch'],
        [{ context: undefined }, 409, 'context_mismatch'],
        [{ context: 'ü' }, 409, 'context_mismatch'],
        [{ known: undefined }, 400, 'bad_request'],
        [{ known: [] }, 400, 'bad_request'],
        [{ known: { countries: 7 } }, 400, 'bad_request'],
        [{ known: Object.fromEntries(Array.from(Array(501), (_, i) => [i, null])) }, 400, ''],
      ] as const) {
        const answer = await refusal(await post({ ...body, ...change }));
        expect(answer, JSON.stringify(change).slice(0, 60)).toEqual([
          status,
          code || 'bad_request',
        ]);
      }
      const many = Object.fromEntries(Array.from(Array(500), (_, i) => [`dataset-${i}`, null]));
      expect((await post({ ...body, known: many })).status).toBe(200);
    });

    it('refuses bodies that are not JSON or too large', async () => {
      for (const body of ['', '{', '[]', 'null', '{"known": NaN}', '['.repeat(30_000)]) {
        expect(await refusal(await post(body)), body.slice(0, 9)).toEqual([400, 'bad_request']);
      }
      expect(await refusal(await post(' '.repeat(65_537)))).toEqual([413, 'payload_too_large']);
    });

    it('forbids everybody on the way to keep the answer', async () => {
      const { context, versions } = await server.manifest();
      const response = await post({ protocol: 1, context, known: versions });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-type')).toMatch(/^application\/json\b/);
      expect((await post('{')).headers.get('cache-control')).toBe('no-store');
    });
  });

  describe('versions', () => {
    it('name the digests that the protocol defines', async () => {
      const { context, versions } = conforming<Awaited<ReturnType<typeof server.manifest>>>(
        'manifest',
        await server.manifest(),
      );
      expect(context).toBe(digest('["context","acme:alice"]').slice(0, 32));
      expect(scopeOf(versions['countries']!)).toBe('0');
      expect(scopeOf(versions['departments']!)).toBe(
        digest('["scope","departments","acme",null]').slice(0, 16),
      );
      expect(scopeOf(versions['limits']!)).toBe(
        digest('["scope","limits",null,"manager"]').slice(0, 16),
      );
      const escaped = (text: string) =>
        text.replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      expect(scopeOf(versions['labels']!)).toBe(
        digest(
          escaped(
            '["scope","labels","acme",{"n":[1,null,true],"права":["read","write"],"язык":"қазақша"}]',
          ),
        ).slice(0, 16),
      );
      expect(versions['payroll']!.split('.')[1]).toBe('3');
    });

    it('do not reveal who somebody is or what they may do', async () => {
      const text = JSON.stringify(await server.manifest());
      for (const secret of ['alice', 'acme', 'manager']) expect(text).not.toContain(secret);
    });

    it('stay the same when a change is rolled back', async () => {
      const before = await server.manifest();
      await server.change('countries', ['XX'], { commit: false });
      expect(await server.manifest()).toEqual(before);
      const answer = await sync(server, 'alice', { countries: null });
      expect(answer.changed['countries']!.data).toEqual(['KZ', 'DE']);
    });

    it('of partitions change separately, or all at once', async () => {
      const versions = async () => [
        revisionOf((await server.manifest('alice')).versions['departments']!),
        revisionOf((await server.manifest('eve')).versions['departments']!),
      ];
      const [acme, globex] = (await versions()) as [number, number];
      await server.change('departments', ['Legal'], { org: 'acme' });
      expect(await versions()).toEqual([acme + 1, globex]);
      await server.change('labels', 'Costs');
      expect(await versions()).toEqual([acme + 1, globex]);
      await server.change('departments', ['Everybody']);
      expect(await versions()).toEqual([acme + 2, globex + 1]);
    });

    it('cannot be compared after a change of role', async () => {
      const { versions } = await server.manifest();
      await server.control('user', { name: 'alice', role: 'clerk' });
      const answer = await sync(server, 'alice', versions);
      expect(answer.changed['limits']!.data).toEqual({ role: 'clerk', limit: 100 });
      expect(answer.unavailable).toEqual(['payroll']);
      expect(answer.current.sort()).toEqual(['countries', 'departments', 'labels']);
    });

    it('are all invalid after a new epoch', async () => {
      const { versions } = await server.manifest();
      await server.control('rotate');
      const answer = await sync(server, 'alice', versions);
      expect(Object.keys(answer.changed).sort()).toEqual(Object.keys(versions).sort());
    });
  });

  describe('GET /datasets/{name}', () => {
    it('returns plain data with a validator', async () => {
      const { versions } = await server.manifest();
      const response = await server.request('/ref/datasets/countries');
      const etag = response.headers.get('etag')!;
      expect(etag).toBe(`"${versions['countries']}"`);
      expect(await response.json()).toEqual(['KZ', 'DE']);
      expect(response.headers.get('cache-control')).toBe('private, no-cache');
      expect(response.headers.get('vary')).toMatch(/Cookie.*Authorization/i);
      for (const [header, status] of [
        [etag, 304],
        [`W/${etag}`, 304],
        [`"x", W/${etag}`, 304],
        ['*', 304],
        ['"x"', 200],
      ] as const) {
        const headers = { 'If-None-Match': header };
        const again = await server.request('/ref/datasets/countries', 'alice', { headers });
        expect(again.status, header).toBe(status);
        expect(again.headers.get('etag')).toBe(etag);
      }
    });

    it('hides what the user may not see', async () => {
      for (const dataset of ['payroll', 'no-such-thing']) {
        const headers = { 'If-None-Match': '*' };
        const response = await server.request(`/ref/datasets/${dataset}`, 'bob', { headers });
        expect(await refusal(response)).toEqual([404, 'unavailable']);
      }
      expect((await server.request('/ref/datasets/countries', null)).status).toBe(401);
      expect((await server.request('/ref/manifest', null)).status).toBe(401);
    });
  });

  it('answers other addresses and methods with 404 and 405', async () => {
    expect((await server.request('/ref/other')).status).toBe(404);
    expect((await server.request('/ref/sync')).status).toBe(405);
    expect((await server.request('/ref/manifest', 'alice', { method: 'POST' })).status).toBe(405);
  });

  describe('a critical operation', () => {
    const order = (versions: unknown, datasets: string[], user = 'alice') =>
      server.request('/orders', user, {
        method: 'POST',
        body: JSON.stringify({ versions, datasets }),
      });

    it('is accepted with current data and refused with outdated data', async () => {
      const { versions } = await server.manifest();
      const datasets = ['countries', 'departments', 'limits'];
      expect((await order(versions, datasets)).status).toBe(200);
      await server.change('departments', ['Legal'], { org: 'globex' });
      expect((await order(versions, datasets)).status).toBe(200);
      await server.change('departments', ['Legal'], { org: 'acme' });
      const refused = await order(versions, datasets);
      expect(refused.status).toBe(409);
      const { error } = conforming<{ error: { datasets: object } }>(
        'staleReference',
        await refused.json(),
      );
      const { departments } = (await server.manifest()).versions;
      expect(error.datasets).toEqual({ departments });
    });

    it('is refused without versions or access', async () => {
      const { versions } = await server.manifest();
      expect((await order({}, ['countries'])).status).toBe(409);
      expect((await order({ countries: null }, ['countries'])).status).toBe(409);
      const refused = await order(versions, ['payroll'], 'bob');
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { datasets: { payroll: null } } });
    });
  });

  describe('WebSocket /events', () => {
    it('begins with all versions, reports changes, and never falls silent', async () => {
      const listener = await listen();
      const ready = await listener.next('ready');
      const { versions } = await server.manifest();
      expect(ready).toEqual({ type: 'ready', protocol: 1, heartbeat: 0.25, versions });
      await server.change('countries', ['FR']);
      const { countries } = (await server.manifest()).versions;
      expect(await listener.next('changed')).toEqual({ type: 'changed', versions: { countries } });
      const started = Date.now();
      await listener.next('ping');
      await listener.next('ping');
      expect(Date.now() - started).toBeLessThan(2 * 250 + 400);
    });

    it('says nothing about what is not committed, not visible or not changed', async () => {
      const [bob, eve] = [await listen('bob'), await listen('eve')];
      expect(Object.keys((await bob.next('ready')).versions!)).not.toContain('payroll');
      await eve.next('ready');
      await server.change('countries', ['XX'], { commit: false });
      await server.change('payroll', ['another secret']);
      await server.change('departments', ['Legal'], { org: 'acme' });
      const { departments } = (await server.manifest('bob')).versions;
      expect((await bob.next('changed')).versions).toEqual({ departments });
      await wait(200);
      expect(bob.messages.filter(({ type }) => type !== 'ping')).toEqual([]);
      expect(eve.messages.filter(({ type }) => type !== 'ping')).toEqual([]);
    });

    it('merges changes in quick succession, and ends with the latest', async () => {
      const listener = await listen();
      await listener.next('ready');
      for (let index = 0; index < 15; index += 1) await server.change('countries', [index]);
      const { countries } = (await server.manifest()).versions;
      await listener.hears('countries', countries!);
      const seen = listener.messages.flatMap(({ versions }) => versions?.['countries'] ?? []);
      expect(seen.map(revisionOf)).toEqual(seen.map(revisionOf).toSorted((a, b) => a - b));
    });

    it('sends a new list when permissions change', async () => {
      const listener = await listen();
      expect(Object.keys((await listener.next('ready')).versions!)).toContain('payroll');
      await server.control('user', { name: 'alice', role: 'clerk' });
      const { versions } = await server.manifest();
      expect((await listener.next('manifest')).versions).toEqual(versions);
      expect(Object.keys(versions)).not.toContain('payroll');
    });

    it('sends a new list when datasets come and go', async () => {
      const listener = await listen();
      await listener.next('ready');
      await server.control('currencies', { offered: true });
      expect(Object.keys((await listener.next('manifest')).versions!)).toContain('currencies');
      await server.control('currencies', { offered: false });
      expect(Object.keys((await listener.next('manifest')).versions!)).not.toContain('currencies');
    });

    it('announces a new epoch', async () => {
      const listener = await listen();
      const ready = await listener.next('ready');
      await server.control('rotate');
      const { versions } = await server.manifest();
      await listener.hears('countries', versions['countries']!);
      expect(versions['countries']).not.toBe(ready.versions!['countries']);
    });

    it('ends with the session', async () => {
      const listener = await listen();
      await listener.next('ready');
      await server.control('user', { name: 'alice', active: false });
      expect(await listener.closed()).toBe(4401);
    });

    it.each([
      ['garbage', 'not json', {}, 4400],
      ['nesting without end', '['.repeat(10_000), {}, 4400],
      ['something else than a hello', { type: 'hi' }, {}, 4400],
      ['a hello that is too long', { padding: 'x'.repeat(20_000) }, {}, 4400],
      ['a token that is no text', { token: ['alice'] }, {}, 4400],
      ['another protocol', { protocol: 2 }, {}, 4400],
      ['a user who is not signed in', { token: 'nobody' }, {}, 4401],
      ['a user who is banned', { token: 'banned' }, {}, 4401],
      ['the context of somebody else', { token: 'bob' }, {}, 4409],
      ['another website', {}, { Origin: 'https://evil.example' }, 4403],
      ['a page without an origin', {}, { Origin: 'null' }, 4403],
    ])('refuses %s', async (_what, message, headers, code) => {
      const listener = new Listener(server, headers as Record<string, string>);
      listeners.push(listener);
      const { context } = await server.manifest();
      const hello = { type: 'hello', protocol: 1, context, token: 'alice' };
      await listener.say(typeof message === 'string' ? message : { ...hello, ...message });
      expect(await listener.closed()).toBe(code);
      expect(listener.messages).toEqual([]);
    });

    it('refuses whoever says nothing', async () => {
      const listener = new Listener(server);
      listeners.push(listener);
      expect(await listener.closed()).toBe(4400);
    });

    it('accepts cookies, and pages from its own origin', async () => {
      const headers = { Cookie: 'user=alice', Origin: server.origin };
      const listener = new Listener(server, headers);
      listeners.push(listener);
      const { context, versions } = await server.manifest();
      await listener.say({ type: 'hello', protocol: 1, context });
      expect((await listener.next('ready')).versions).toEqual(versions);
    });

    it('accepts other origins only if they are allowed, and then no longer its own', async () => {
      const env = { ALLOWED_ORIGINS: '["https://app.example.com"]' };
      const strict = await new TestServer(name, database.url, await freePort(), env).start();
      try {
        const { context } = await strict.manifest();
        const greet = async (Origin: string) => {
          const listener = new Listener(strict, { Origin });
          listeners.push(listener);
          await listener.say({ type: 'hello', protocol: 1, context, token: 'alice' });
          return listener;
        };
        await (await greet('https://app.example.com')).next('ready');
        for (const origin of ['https://app.example.co', 'https://example.com', strict.origin]) {
          expect(await (await greet(origin)).closed(), origin).toBe(4403);
        }
      } finally {
        await strict.kill();
      }
    });

    it('forgets clients that are gone', async () => {
      const listener = await listen();
      await listener.next('ready');
      const before = (await server.stats())['connections']!;
      listener.close();
      await expect.poll(async () => (await server.stats())['connections']).toBe(before - 1);
    });
  });
};
