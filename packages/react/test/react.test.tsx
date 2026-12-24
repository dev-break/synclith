import type { ReactNode } from 'react';
import * as React from 'react';
import { memo, useEffect, version } from 'react';
import { version as domVersion } from 'react-dom';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { createStore } from 'redux';
import type { SynclithClient } from 'synclith';
import { bindDatasets, createSynclith, SynclithError } from 'synclith';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore as createZustandStore } from 'zustand/vanilla';
import { FakeServer, until, wait } from '../../client/test/fake-server.js';
import { createHooks } from '../src/index.js';
import { act, cleanup, render, renderHook } from './render.js';

type Data = { countries: string[]; rates: number };

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.destroy();
  vi.restoreAllMocks();
});

function setup() {
  const server = new FakeServer({ countries: ['KZ', 'DE'], rates: 12 });
  const client = createSynclith<Data>({
    datasets: { countries: {}, rates: { preload: false } },
    transport: server.transport,
    channel: server.channel,
    storage: 'memory',
    tabs: false,
    notificationDelayMs: 1,
  });
  clients.push(client);
  return { server, client, ...createHooks(client) };
}

const signIn = (client: SynclithClient<Data>) =>
  act(async () => {
    await client.activate('alice');
    await client.ready();
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
  });

it('is tested with the version of React that was asked for', () => {
  const major = process.env['SYNCLITH_REACT'] ? '18' : '19';
  expect([version.split('.')[0], domVersion.split('.')[0]]).toEqual([major, major]);
});

describe('React hooks', () => {
  it('render loading, data, updates and sign-out', async () => {
    const { server, client, useDataset } = setup();
    function Countries() {
      const { data, isReady } = useDataset('countries', []);
      return <p>{isReady ? data.join(',') : 'loading'}</p>;
    }
    const { container } = render(<Countries />, { strict: true });
    expect(container.textContent).toBe('loading');
    await signIn(client);
    expect(container.textContent).toBe('KZ,DE');
    server.set('countries', ['FR']);
    await act(() => until(() => client.get('countries').data?.[0] === 'FR'));
    expect(container.textContent).toBe('FR');
    act(() => void client.deactivate());
    expect(container.textContent).toBe('loading');
  });

  it('load lazy datasets on first use and stop listening with the component', async () => {
    const { client, useDataset } = setup();
    await signIn(client);
    expect(client.get('rates').status).toBe('idle');
    const { result, unmount } = renderHook(() => useDataset('rates'), undefined, true);
    await act(() => until(() => client.get('rates').status === 'ready'));
    expect(result.current.data).toBe(12);
    unmount();
    void client.deactivate();
    await signIn(client);
    expect(client.get('rates').status).toBe('idle');
  });

  it('do not render readers of data again when only metadata changes', async () => {
    const { server, client, useDatasetData } = setup();
    await signIn(client);
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useDatasetData('countries', []);
    });
    const before = renders;
    await act(() => client.check());
    expect(renders).toBe(before);
    server.set('countries', ['FR']);
    await act(() => until(() => client.get('countries').data?.[0] === 'FR'));
    expect(result.current).toEqual(['FR']);
    expect(renders).toBe(before + 1);
  });

  it('return the same objects until something changes', async () => {
    const { client, useDataset, useDatasets } = setup();
    let effects = 0;
    const { result, rerender } = renderHook(() => {
      // As it is usually written: the fallback and the list of names are new each time.
      const countries = useDataset('countries', []);
      const group = useDatasets(['countries']);
      const { data, check } = countries;
      useEffect(() => {
        effects += 1;
      }, [data, check, group]);
      return { countries, group };
    });
    const first = result.current;
    rerender(undefined);
    expect(result.current.countries).toBe(first.countries);
    expect(result.current.group).toBe(first.group);
    expect(effects).toBe(1);
    await signIn(client);
    expect(result.current.countries.data).toEqual(['KZ', 'DE']);
    expect(result.current.countries.check).toBe(first.countries.check);
  });

  it('follow a dataset whose name changes, together with its fallback', async () => {
    const { client, useDataset } = setup();
    const fallbacks = { countries: ['none'], rates: 0 };
    const { result, rerender } = renderHook(
      ({ name }: { name: 'countries' | 'rates' }) => useDataset(name, fallbacks[name]),
      { name: 'countries' },
    );
    expect(result.current.data).toEqual(['none']);
    rerender({ name: 'rates' });
    expect(result.current.data).toBe(0);
    await signIn(client);
    expect(result.current.data).toBe(12);
    rerender({ name: 'countries' });
    expect(result.current.data).toEqual(['KZ', 'DE']);
  });

  it('expose errors, the overall status and actions', async () => {
    const { server, client, useDataset, useDatasets, useSyncStatus } = setup();
    const { result } = renderHook(() => ({
      countries: useDataset('countries'),
      group: useDatasets(['countries']),
      status: useSyncStatus(),
    }));
    server.error = new SynclithError('network', 'offline');
    await act(async () => {
      await client.activate('alice');
      await client.ready().catch(() => undefined);
    });
    expect(result.current.group).toMatchObject({ isReady: false, error: { code: 'network' } });
    expect(result.current.countries).toMatchObject({ status: 'error', data: undefined });
    server.error = null;
    await act(() => result.current.countries.check());
    expect(result.current.group).toMatchObject({ isReady: true, error: null });
    await act(() => until(() => client.status.connection === 'connected'));
    expect(result.current.status).toMatchObject({ context: 'alice', connection: 'connected' });
    const requests = client.metrics().requests;
    await act(() => result.current.countries.reload());
    expect(client.metrics().requests).toBe(requests + 1);
  });

  it('show the same version everywhere when many components read a dataset', async () => {
    const { server, client, useDatasetData } = setup();
    const Item = memo(function Item() {
      return <li>{useDatasetData('countries', [])[0]}</li>;
    });
    const { container } = render(
      <ul>
        {Array.from({ length: 20 }, (_, index) => (
          <Item key={index} />
        ))}
      </ul>,
    );
    await signIn(client);
    server.set('countries', ['FR']);
    await act(() => until(() => client.get('countries').data?.[0] === 'FR'));
    expect(
      new Set(Array.from(container.querySelectorAll('li'), (item) => item.textContent)),
    ).toEqual(new Set(['FR']));
  });

  it('follow a component that gets the hooks of another client', async () => {
    const [alice, bob] = [setup(), setup()];
    bob.server.set('countries', ['FR']);
    await signIn(alice.client);
    await signIn(bob.client);
    const { result, rerender } = renderHook(
      (hooks: ReturnType<typeof setup>) => ({
        one: hooks.useDataset('countries').data,
        plain: hooks.useDatasetData('countries'),
        group: hooks.useDatasets(['countries']).states[0]!.data,
      }),
      alice,
    );
    expect(result.current.group).toEqual(['KZ', 'DE']);
    rerender(bob);
    expect(result.current).toEqual({ one: ['FR'], plain: ['FR'], group: ['FR'] });
    act(() => alice.client.destroy());
    expect(result.current.group).toEqual(['FR']);
    bob.server.set('countries', ['IT']);
    await act(() => until(() => bob.client.get('countries').data?.[0] === 'IT'));
    expect(result.current).toEqual({ one: ['IT'], plain: ['IT'], group: ['IT'] });
  });

  it('show null as the value it is', async () => {
    const { server, client, useDataset, useDatasetData } = setup();
    server.rows.get('rates')!.data = null;
    const { result } = renderHook(() => [useDataset('rates', 5).data, useDatasetData('rates', 5)]);
    expect(result.current).toEqual([5, 5]);
    await signIn(client);
    expect(result.current).toEqual([null, null]);
  });

  // Not in React 18.
  const { Activity } = React;
  it.skipIf(!('Activity' in React))('never paint what was hidden during a sign-out', async () => {
    const { client, useDataset, useDatasetData } = setup();
    const Countries = memo(function Countries() {
      return (
        <p>{`${useDataset('countries', []).data.join()} ${useDatasetData('countries', []).join()}`}</p>
      );
    });
    const painted: string[] = [];
    function Page({ mode }: { mode: 'visible' | 'hidden' }) {
      // Everything that React does before the browser paints is done by the next microtask.
      React.useLayoutEffect(() => {
        queueMicrotask(() => painted.push(container.textContent ?? ''));
      });
      return (
        <Activity mode={mode}>
          <Countries />
        </Activity>
      );
    }
    await signIn(client);
    // Without act(), which would run all effects at once and hide what is painted in between.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    const container = document.createElement('div');
    const root = createRoot(container);
    const show = async (mode: 'visible' | 'hidden') => {
      painted.length = 0;
      root.render(<Page mode={mode} />);
      await until(() => painted.length > 0);
      return painted[0];
    };
    try {
      expect(await show('visible')).toBe('KZ,DE KZ,DE');
      await show('hidden');
      await wait(20);
      await client.deactivate();
      expect(await show('visible')).toBe(' ');
    } finally {
      root.unmount();
      await wait(20);
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    }
  });

  it('render on a server without anybody’s data, and take over in the browser', async () => {
    const { client, useDataset, useDatasetData, useDatasets, useSyncStatus } = setup();
    function Page(): ReactNode {
      const { data, status } = useDataset('countries', []);
      const plain = useDatasetData('countries', []);
      const { isReady } = useDatasets(['countries']);
      const { connection } = useSyncStatus();
      return (
        <p>{`${status} ${data.join(',')} ${plain.join(',')} ${String(isReady)} ${connection}`}</p>
      );
    }
    // Even a client that somebody has activated on the server by mistake reveals nothing.
    await signIn(client);
    const html = renderToString(<Page />);
    expect(html).toBe('<p>idle   false off</p>');

    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.append(container);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The browser may have read its cache before React takes over. The first render has to
    // match the server anyway.
    const root = await act(async () =>
      hydrateRoot(container, <Page />, { onRecoverableError: (error) => console.error(error) }),
    );
    expect(errors).not.toHaveBeenCalled();
    expect(container.textContent).toBe('ready KZ,DE KZ,DE true connected');
    act(() => root.unmount());
    container.remove();
  });
});

describe('bindDatasets', () => {
  it('feeds an existing Redux store and clears it on sign-out', async () => {
    const { client } = setup();
    interface State {
      countries: string[];
    }
    const store = createStore((state: State = { countries: ['left over'] }, action) =>
      action.type === 'reference/countries'
        ? { ...state, countries: (action as unknown as { payload: string[] }).payload }
        : state,
    );
    const stop = bindDatasets(client, {
      countries: (data) => store.dispatch({ type: 'reference/countries', payload: data ?? [] }),
    });
    expect(store.getState().countries).toEqual([]);
    await signIn(client);
    expect(store.getState().countries).toEqual(['KZ', 'DE']);
    void client.deactivate();
    expect(store.getState().countries).toEqual([]);
    stop();
  });

  it('feeds an existing Zustand store', async () => {
    const { client } = setup();
    const store = createZustandStore<{ countries: string[] }>(() => ({ countries: [] }));
    const stop = bindDatasets(client, {
      countries: (data) => store.setState({ countries: data ?? [] }),
    });
    await signIn(client);
    expect(store.getState().countries).toEqual(['KZ', 'DE']);
    stop();
  });
});
