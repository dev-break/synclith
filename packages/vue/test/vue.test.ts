import { mount } from '@vue/test-utils';
import { createPinia, defineStore, disposePinia, setActivePinia } from 'pinia';
import type { SynclithClient } from 'synclith';
import { bindDatasets, createSynclith, SynclithError } from 'synclith';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Component } from 'vue';
import {
  createSSRApp,
  defineAsyncComponent,
  defineComponent,
  effectScope,
  h,
  nextTick,
  Suspense,
  watchEffect,
} from 'vue';
import { renderToString } from 'vue/server-renderer';
// @ts-expect-error vuex 4 ships types that its own "exports" map hides.
import { createStore } from 'vuex';
import { FakeServer, until } from '../../client/test/fake-server.js';
import { createComposables } from '../src/index.js';

type Data = { countries: string[]; rates: number };

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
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
  return { server, client, ...createComposables(client) };
}

describe('Vue composables', () => {
  it('render loading, data, updates and sign-out', async () => {
    const { server, client, useDataset } = setup();
    const Countries = defineComponent(() => {
      const { data, isReady } = useDataset('countries', []);
      return () => h('p', isReady.value ? data.value.join(',') : 'loading');
    });
    const wrapper = mount(Countries);
    await client.activate('alice');
    expect(wrapper.text()).toBe('loading');
    await client.ready();
    await nextTick();
    expect(wrapper.text()).toBe('KZ,DE');
    server.set('countries', ['FR']);
    await until(() => client.get('countries').data?.[0] === 'FR');
    await nextTick();
    expect(wrapper.text()).toBe('FR');
    void client.deactivate();
    await nextTick();
    expect(wrapper.text()).toBe('loading');
  });

  it('load lazy datasets on first use and stop listening with the component', async () => {
    const { client, useDataset } = setup();
    await client.activate('alice');
    await client.ready();
    expect(client.get('rates').status).toBe('idle');
    const wrapper = mount(
      defineComponent(() => {
        const { data } = useDataset('rates');
        return () => h('p', String(data.value));
      }),
    );
    await until(() => client.get('rates').status === 'ready');
    await nextTick();
    expect(wrapper.text()).toBe('12');
    wrapper.unmount();
    void client.deactivate();
    expect(client.get('rates').status).toBe('idle');
    await client.activate('alice');
    await client.ready();
    expect(client.get('rates').status).toBe('idle');
  });

  it('do not re-evaluate readers of data when only metadata changes', async () => {
    const { client, useDataset } = setup();
    await client.activate('alice');
    await client.ready();
    let runs = 0;
    const scope = effectScope();
    scope.run(() => {
      const { data } = useDataset('countries');
      watchEffect(() => {
        void data.value;
        runs += 1;
      });
    });
    await client.check();
    await nextTick();
    expect(runs).toBe(1);
    scope.stop();
  });

  it('expose errors and the overall status', async () => {
    const { server, client, useDatasets, useSyncStatus } = setup();
    const { isReady, error, states } = useDatasets(['countries']);
    const status = useSyncStatus();
    server.error = new SynclithError('network', 'offline');
    await client.activate('alice');
    await client.ready().catch(() => undefined);
    expect(isReady.value).toBe(false);
    expect(error.value?.code).toBe('network');
    server.error = null;
    await client.check(['countries']);
    expect(isReady.value).toBe(true);
    expect(error.value).toBeNull();
    expect(states.value[0]).toMatchObject({ name: 'countries', status: 'ready' });
    await until(() => status.value.connection === 'connected');
    expect(status.value.context).toBe('alice');
  });

  it('work inside a Pinia setup store', async () => {
    const { client, useDataset } = setup();
    setActivePinia(createPinia());
    const useReference = defineStore('reference', () => {
      const { data: countries, isReady } = useDataset('countries', []);
      return { countries, isReady };
    });
    const store = useReference();
    await client.activate('alice');
    await client.ready();
    expect(store.countries).toEqual(['KZ', 'DE']);
    expect(store.isReady).toBe(true);
  });
});

it('show null as the value it is', async () => {
  const { server, client, useDataset } = setup();
  server.rows.get('rates')!.data = null;
  const scope = effectScope();
  const { data } = scope.run(() => useDataset('rates', 5))!;
  expect(data.value).toBe(5);
  await client.activate('alice');
  await until(() => client.get('rates').status === 'ready');
  expect(data.value).toBeNull();
  scope.stop();
});

it('are live in a store that is used for the first time after mounting', async () => {
  const { client, useDataset } = setup();
  await client.activate('alice');
  await client.ready();
  const useReference = defineStore('reference', () => {
    const { data: countries } = useDataset('countries', []);
    return { countries };
  });
  for (const hook of ['mounted', 'render'] as const) {
    const pinia = createPinia();
    const wrapper = mount(
      defineComponent({
        data: () => ({ open: false }),
        mounted() {
          if (hook === 'mounted') useReference();
        },
        render() {
          return h('p', this.open ? useReference().countries.join() : 'closed');
        },
      }),
      { global: { plugins: [pinia] } },
    );
    await wrapper.setData({ open: true });
    expect(wrapper.text()).toBe('KZ,DE');
  }
});

describe('Vue on a server', () => {
  const setupPage = () => {
    const parts = setup();
    const { useDataset, useDatasets, useSyncStatus } = parts;
    const Select = defineComponent(() => {
      const { data, isReady } = useDataset('countries', []);
      const group = useDatasets(['countries']);
      const status = useSyncStatus();
      return () =>
        h('select', { disabled: !isReady.value, 'data-connection': status.value.connection }, [
          h(
            'option',
            `${data.value.join()} ${String(group.isReady.value)} ${status.value.storage}`,
          ),
        ]);
    });
    return { ...parts, Select };
  };

  it('renders nobody’s data, whoever has activated the shared client', async () => {
    const { client, Select } = setupPage();
    await client.activate('alice');
    await client.ready();
    const subscribe = vi.spyOn(client, 'subscribe');
    const html = await renderToString(createSSRApp(Select));
    expect(html).toBe(
      '<select disabled data-connection="off"><option> false memory</option></select>',
    );
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('is taken over by the browser, however late a component arrives', async () => {
    const { server, client, Select } = setupPage();
    let arrive!: (component: Component) => void;
    const Late = defineAsyncComponent(
      () => new Promise<Component>((resolve) => (arrive = resolve)),
    );
    const page = (part: Component) => createSSRApp(defineComponent(() => () => h('main', h(part))));
    const container = document.createElement('div');
    container.innerHTML = await renderToString(page(Select));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = page(Late);
    app.mount(container);
    await client.activate('alice');
    await client.ready();
    await until(() => client.status.connection === 'connected');
    arrive(Select);
    const select = () => container.querySelector('select')!;
    await until(() => !select().disabled, 'the control to be enabled');
    expect(select().dataset['connection']).toBe('connected');
    expect(select().textContent).toContain('KZ,DE true');
    server.set('countries', ['FR']);
    await until(() => select().textContent!.includes('FR'));
    expect([...warn.mock.calls, ...error.mock.calls]).toEqual([]);
    app.unmount();
    warn.mockRestore();
    error.mockRestore();
  });

  it('waits for everything in a Suspense, and does not miss a first use while rendering', async () => {
    const { client, useDataset } = setup();
    const useReference = defineStore('reference', () => {
      const { data: countries, isReady } = useDataset('countries', []);
      return { countries, isReady };
    });
    const select = ({ countries, isReady }: { countries: string[]; isReady: boolean }) =>
      h('select', { disabled: !isReady }, [h('option', countries.join())]);
    const InSetup = defineComponent(() => {
      const store = useReference();
      return () => select(store);
    });
    const Waiting = {
      async setup() {
        const store = useReference();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return () => select(store);
      },
    };
    const WhileRendering = { render: () => select(useReference()) };
    const render = async (parts: Component[]) => {
      const page = () => {
        const app = createSSRApp(() =>
          h(Suspense, null, () =>
            h(
              'main',
              parts.map((part) => h(part)),
            ),
          ),
        );
        return app.use(createPinia());
      };
      const container = document.createElement('div');
      container.innerHTML = await renderToString(page());
      const app = page();
      app.mount(container);
      const selects = [...container.querySelectorAll('select')];
      expect(selects.map(({ disabled }) => disabled)).toEqual(parts.map(() => true));
      await until(() => !selects[0]!.disabled, 'the control to be enabled');
      expect(selects.map(({ disabled, textContent }) => [disabled, textContent])).toEqual(
        parts.map(() => [false, 'KZ,DE']),
      );
      app.unmount();
    };
    await client.activate('alice');
    await client.ready();
    await render([InSetup, Waiting]);
    await render([WhileRendering]);
  });

  it('ends the subscriptions of stores that were used before rendering', () => {
    const { client, useDataset } = setup();
    const ended = vi.fn();
    vi.spyOn(client, 'subscribe').mockReturnValue(ended);
    const pinia = createPinia();
    // In a router guard, for example. The application disposes of it after the request.
    defineStore('reference', () => useDataset('countries', []))(pinia);
    expect(ended).not.toHaveBeenCalled();
    disposePinia(pinia);
    expect(ended).toHaveBeenCalledOnce();
  });
});

describe('bindDatasets', () => {
  it('feeds an existing Vuex store and clears it on sign-out', async () => {
    const { server, client } = setup();
    const store = createStore({
      state: { countries: ['left over'] },
      mutations: {
        setCountries(state: { countries: string[] }, countries: string[]) {
          state.countries = countries;
        },
      },
    });
    const stop = bindDatasets(client, {
      countries: (data) => store.commit('setCountries', data ?? []),
    });
    expect(store.state.countries).toEqual([]);
    await client.activate('alice');
    await client.ready();
    expect(store.state.countries).toEqual(['KZ', 'DE']);
    server.set('countries', ['FR']);
    await until(() => store.state.countries[0] === 'FR');
    void client.deactivate();
    expect(store.state.countries).toEqual([]);
    stop();
    await client.activate('alice');
    expect(store.state.countries).toEqual([]);
  });
});
