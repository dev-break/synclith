import type { DatasetName, ReferenceData, ReferenceGateway, SessionInfo } from '@halden/ui';
import { ApiError, DATASETS, api, formatTime, recorder } from '@halden/ui';
import { defineStore } from 'pinia';
import { computed, ref, shallowReactive } from 'vue';

/**
 * Reference data the way many applications load it: a store that requests every list in
 * parallel after sign-in and on page load, and again when something may have changed.
 */
const useReferenceStore = defineStore('reference', () => {
  const lists = shallowReactive<Partial<ReferenceData>>({});
  const names = ref<DatasetName[]>([]);
  const loading = ref(false);
  const loadedAt = ref<number | null>(null);
  const error = ref<string | null>(null);
  let generation = 0;

  async function loadAll(): Promise<void> {
    const current = ++generation;
    loading.value = true;
    try {
      const answers = await Promise.all(
        names.value.map(async (name) => {
          // After a change of role, a dataset may be gone. That must not fail all the others.
          const items = await api<unknown>(`/reference/${name}`).catch((cause: unknown) => {
            if (cause instanceof ApiError && cause.status === 404) return undefined;
            throw cause;
          });
          return [name, items] as const;
        }),
      );
      if (current !== generation) return;
      for (const [name, items] of answers) {
        if (items === undefined) delete lists[name];
        else Object.assign(lists, { [name]: items });
      }
      names.value = answers.filter(([, items]) => items !== undefined).map(([name]) => name);
      loadedAt.value = Date.now();
      error.value = null;
      recorder.note('update', `${names.value.length} datasets loaded`);
    } catch (cause) {
      if (current !== generation) return;
      error.value = (cause as Error).message;
      throw cause;
    } finally {
      if (current === generation) loading.value = false;
    }
  }

  function clear(): void {
    generation += 1;
    for (const name of DATASETS) delete lists[name];
    names.value = [];
    loading.value = false;
    loadedAt.value = null;
    error.value = null;
  }

  return { lists, names, loading, loadedAt, error, loadAll, clear };
});

export function createBaselineGateway(sessionLost: () => void): ReferenceGateway {
  const store = useReferenceStore();
  let updates = 0;
  let errors = 0;

  const load = async () => {
    const isRefresh = store.loadedAt !== null;
    try {
      await store.loadAll();
      if (isRefresh) updates += store.names.length;
    } catch (cause) {
      errors += 1;
      recorder.note('error', 'Loading reference data failed', (cause as Error).message);
      if (cause instanceof ApiError && cause.status === 401) sessionLost();
      throw cause;
    }
  };

  return {
    mode: 'baseline',
    async open(session: SessionInfo) {
      store.names = session.datasets;
      await load();
    },
    async close() {
      store.clear();
    },
    data: <K extends DatasetName>(name: K) =>
      computed(() => (store.lists[name] ?? []) as ReferenceData[K]),
    usable: computed(() => store.loadedAt !== null),
    // What has just been downloaded matches the server at that moment.
    verified: computed(() => store.loadedAt !== null),
    error: computed(() => store.error),
    summary: computed(() => {
      if (store.loading) {
        return { tone: 'progress', label: 'Loading reference data', detail: '' };
      }
      if (store.error) return { tone: 'negative', label: 'Loading failed', detail: store.error };
      if (store.loadedAt === null)
        return { tone: 'neutral', label: 'No reference data', detail: '' };
      return {
        tone: 'neutral',
        label: 'Reference data loaded',
        detail: `at ${formatTime(store.loadedAt)}. Later changes are not noticed.`,
      };
    }),
    datasets: computed(() =>
      DATASETS.map((name) => {
        const list = store.lists[name] as unknown[] | undefined;
        const listed = store.names.includes(name);
        return {
          name,
          state: !listed ? 'unavailable' : store.loading ? 'loading' : list ? 'ready' : 'waiting',
          freshness: 'unknown',
          entries: list?.length ?? null,
          localVersion: null,
          serverVersion: null,
          source: list ? 'network' : null,
          updatedAt: list ? store.loadedAt : null,
          error: store.error,
        };
      }),
    ),
    counters: () => ({
      cacheHits: null,
      cacheMisses: null,
      updates,
      notifications: null,
      redundantNotifications: null,
      missedUpdates: null,
      adoptedFromTabs: null,
      reconnects: null,
      errors,
      connection: null,
      socketBytes: null,
    }),
    refresh: load,
    clearCache: load,
    // The usual way to make sure that an edit shows up everywhere.
    edited: load,
    versions: () => undefined,
    async recover(body) {
      const code = (body as { error?: { code?: string } } | null)?.error?.code;
      if (code !== 'reference_changed') return false;
      await load();
      return true;
    },
    channel: null,
  };
}
