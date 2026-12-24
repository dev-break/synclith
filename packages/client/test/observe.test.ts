import { afterEach, describe, expect, it } from 'vitest';
import type { SynclithClient } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import { SynclithError } from '../src/errors.js';
import { observeDataset, observeDatasets, observeStatus, withFallback } from '../src/observe.js';
import { FakeServer, until } from './fake-server.js';

type Data = { countries: string[]; rates: number; secret: string };

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
});

function setup() {
  const server = new FakeServer({ countries: ['KZ'], rates: 12 });
  const client = createSynclith<Data>({
    datasets: { countries: {}, rates: { preload: false }, secret: {} },
    transport: server.transport,
    channel: server.channel,
    storage: 'memory',
    tabs: false,
    notificationDelayMs: 1,
  });
  clients.push(client);
  return { server, client };
}

/** What every integration with a framework is built on. */
describe('observables', () => {
  it('keep the same value until something changes', async () => {
    const { server, client } = setup();
    const countries = observeDataset(client, 'countries');
    const group = observeDatasets(client, ['countries', 'secret']);
    const status = observeStatus(client);
    await client.activate('alice');
    await client.ready();
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    const before = [countries.get(), group.get(), status.get()];
    expect([countries.get(), group.get(), status.get()].every((v, i) => v === before[i])).toBe(
      true,
    );
    server.set('countries', ['DE']);
    await until(() => countries.get().data?.[0] === 'DE');
    expect(group.get()).not.toBe(before[1]);
  });

  it('call listeners after every change, and not after they have been removed', async () => {
    const { client } = setup();
    const seen: string[] = [];
    const stops = [
      observeDataset(client, 'countries').subscribe(() =>
        seen.push(`countries ${client.get('countries').status}`),
      ),
      observeDatasets(client, ['countries', 'secret']).subscribe(() => seen.push('group')),
      observeStatus(client).subscribe(() => seen.push('status')),
    ];
    await client.activate('alice');
    await client.ready();
    expect(seen).toEqual(expect.arrayContaining(['countries ready', 'group', 'status']));
    for (const stop of stops) stop();
    seen.length = 0;
    await client.deactivate();
    expect(seen).toEqual([]);
  });

  it('load a lazy dataset as soon as somebody listens', async () => {
    const { client } = setup();
    await client.activate('alice');
    await client.ready();
    const rates = observeDataset(client, 'rates');
    expect(rates.get().status).toBe('idle');
    const stop = rates.subscribe(() => undefined);
    await until(() => rates.get().data === 12);
    stop();
  });

  it('summarize datasets the same way for every framework', async () => {
    const { server, client } = setup();
    const group = observeDatasets(client, ['countries', 'secret']);
    expect(group.get()).toMatchObject({ isReady: false, error: null });
    server.error = new SynclithError('network', 'offline');
    await client.activate('alice');
    await client.ready().catch(() => undefined);
    expect(group.get()).toMatchObject({ isReady: false, error: { code: 'network' } });
    server.error = null;
    await client.check();
    // The server knows nothing called "secret". Waiting for it would never end.
    expect(group.get().states.map(({ status }) => status)).toEqual(['ready', 'unavailable']);
    expect(group.get()).toMatchObject({ isReady: true, error: null });
    expect(observeDatasets(client, []).get()).toEqual({ states: [], isReady: true, error: null });
  });

  it('have an initial value that is the same for everybody', async () => {
    const { client } = setup();
    const before = [client.get('countries'), client.status];
    await client.activate('alice');
    await client.ready();
    expect(observeDataset(client, 'countries').initial).toEqual(before[0]);
    expect(observeStatus(client).initial).toEqual(before[1]);
    expect(observeDatasets(client, ['countries']).initial).toEqual({
      states: [before[0]],
      isReady: false,
      error: null,
    });
  });

  it('do not follow an array that changes later', async () => {
    const { server, client } = setup();
    const names: ('countries' | 'rates')[] = ['countries'];
    const group = observeDatasets(client, names);
    let calls = 0;
    const stop = group.subscribe(() => (calls += 1));
    await client.activate('alice');
    await client.ready();
    names.push('rates');
    expect(group.get().states.map(({ name }) => name)).toEqual(['countries']);
    names.length = 0;
    calls = 0;
    server.set('countries', ['DE']);
    await until(() => (group.get().states[0]?.data as string[])[0] === 'DE');
    expect(calls).toBeGreaterThan(0);
    stop();
  });

  it('do not call a listener that another one has just removed', async () => {
    const { client } = setup();
    const seen: string[] = [];
    const countries = observeDataset(client, 'countries');
    const stops = [
      countries.subscribe(() => {
        seen.push('first');
        stops[1]!();
      }),
      countries.subscribe(() => seen.push('second')),
    ];
    await client.activate('alice');
    await client.ready();
    expect(new Set(seen)).toEqual(new Set(['first']));
  });

  it('replace only data that is missing', () => {
    expect(withFallback(undefined, 5)).toBe(5);
    for (const data of [null, 0, '', false]) expect(withFallback(data, 5)).toBe(data);
  });

  it('refuse datasets that do not exist', () => {
    const { client } = setup();
    expect(() => observeDatasets(client, ['countres' as 'countries'])).toThrow(/Unknown dataset/);
  });
});
