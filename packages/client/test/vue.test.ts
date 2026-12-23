// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { createPinia, defineStore, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, effectScope, h, nextTick, watchEffect } from 'vue';
// @ts-expect-error vuex 4 ships types that its own "exports" map hides.
import { createStore } from 'vuex';
import { bindDatasets } from '../src/bind.js';
import type { SynclithClient } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import { SynclithError } from '../src/errors.js';
import { createComposables } from '../src/vue/index.js';
import { FakeServer, until } from './fake-server.js';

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
