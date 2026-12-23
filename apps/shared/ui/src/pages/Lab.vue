<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api.js';
import { useApp } from '../app-state.js';
import StatusText from '../components/StatusText.vue';
import Timeline from '../components/Timeline.vue';
import { formatBytes, formatMs, formatTime, plural, shortVersion } from '../format.js';
import { recorder } from '../recorder.js';
import type { Scenario } from '../scenarios.js';
import {
  SCENARIO_GROUPS,
  changeOnServer,
  finishPendingScenario,
  outcomes,
  running,
  saveOutcome,
} from '../scenarios.js';
import type { Counters, DatasetName, DatasetRow, Tone } from '../types.js';
import { DATASETS, DATASET_TITLES } from '../types.js';

const app = useApp();
const { gateway, session, config } = app;
const router = useRouter();

const latest = computed(() => recorder.runs[0]);
const counters = shallowRef<Counters>(gateway.counters());
const failure = ref<string | null>(null);
const view = ref<'timeline' | 'datasets' | 'runs'>('timeline');
const toChange = ref<DatasetName>('expense-categories');
const latency = ref(0);

const VIEWS = [
  ['timeline', 'Timeline'],
  ['datasets', 'Datasets'],
  ['runs', 'Loads'],
] as const;

let timer: ReturnType<typeof setInterval>;
onMounted(async () => {
  timer = setInterval(() => (counters.value = gateway.counters()), 250);
  latency.value = config.value?.latencyMs ?? 0;
  await finishPendingScenario();
});
onUnmounted(() => clearInterval(timer));

const hitRate = computed(() => {
  const { cacheHits, cacheMisses } = counters.value;
  if (cacheHits === null || cacheMisses === null) return 'No cache';
  const lookups = cacheHits + cacheMisses;
  return lookups === 0
    ? 'n/a'
    : `${Math.round((cacheHits / lookups) * 100)}% (${cacheHits} of ${lookups})`;
});

const facts = computed(() => {
  const c = counters.value;
  const count = (value: number | null) => (value === null ? 'Not used' : String(value));
  return [
    ['Notification channel', c.connection ?? 'Not used'],
    [
      'Notifications received',
      c.notifications === null
        ? 'Not used'
        : `${c.notifications}, ${c.redundantNotifications} without effect`,
    ],
    ['Changes found without a notification', count(c.missedUpdates)],
    ['Datasets taken over from other tabs', count(c.adoptedFromTabs)],
    ['Datasets replaced by newer data', String(c.updates)],
    ['Reconnects', count(c.reconnects)],
    ['Channel traffic', c.socketBytes === null ? 'Not used' : formatBytes(c.socketBytes)],
    ['Errors', String(c.errors)],
  ];
});

const STATE: Record<DatasetRow['state'], string> = {
  waiting: 'Not loaded',
  loading: 'Loading',
  ready: 'Ready',
  unavailable: 'No access',
  error: 'Failed',
};
const FRESHNESS: Record<DatasetRow['freshness'], [Tone, string]> = {
  current: ['positive', 'Matches server'],
  unverified: ['attention', 'Not verified'],
  outdated: ['attention', 'Outdated'],
  unknown: ['neutral', 'Not tracked'],
};

async function perform(id: string, task: () => Promise<readonly string[] | void>) {
  if (running.value) return;
  running.value = id;
  failure.value = null;
  try {
    const lines = await task();
    if (lines) saveOutcome(id, lines);
  } catch (error) {
    failure.value = (error as Error).message;
  } finally {
    running.value = null;
  }
}

async function setLatency() {
  failure.value = null;
  try {
    await app.setLatency(latency.value);
  } catch (error) {
    failure.value = (error as Error).message;
    latency.value = config.value?.latencyMs ?? 0;
  }
}

const run = (scenario: Scenario) =>
  perform(scenario.id, () => scenario.run({ app, gateway, router }));
const change = () => perform('custom-change', () => changeOnServer(gateway, [toChange.value]));
const reset = () =>
  perform('reset', async () => {
    await api('/lab/reset', { method: 'POST' });
    gateway.channel?.restore();
    await app.refreshSession();
    await gateway.edited();
    return ['Reference data, roles and invoices are back to their initial state.'];
  });
</script>

<template>
  <div class="page-head">
    <h1>Performance Lab</h1>
    <form class="latency" @submit.prevent>
      <label for="latency">Simulated latency per API request</label>
      <select id="latency" v-model.number="latency" class="input" @change="setLatency">
        <option v-for="value in [0, 40, 80, 150, 300]" :key="value" :value="value">
          {{ value === 0 ? 'None' : `${value} ms` }}
        </option>
      </select>
    </form>
  </div>

  <section class="panel measures" aria-label="Latest load">
    <dl v-if="latest">
      <div>
        <dt>Interface ready</dt>
        <dd>{{ formatMs(latest.readyMs) }}</dd>
      </div>
      <div>
        <dt>Data verified</dt>
        <dd>{{ formatMs(latest.verifiedMs) }}</dd>
      </div>
      <div>
        <dt>Reference requests</dt>
        <dd>{{ latest.requests }}</dd>
      </div>
      <div>
        <dt>Transferred</dt>
        <dd>{{ formatBytes(latest.bytes) }}</dd>
      </div>
      <div>
        <dt>Datasets downloaded</dt>
        <dd>{{ latest.downloaded }}</dd>
      </div>
      <div>
        <dt>Cache hit rate</dt>
        <dd>{{ hitRate }}</dd>
      </div>
    </dl>
    <p class="muted">
      <template v-if="latest">
        {{ latest.kind }} at {{ formatTime(latest.startedAt) }}. Measured in this browser with
        Resource Timing.
      </template>
      <template v-else>The first load is still being measured.</template>
    </p>
  </section>

  <div class="layout">
    <section class="panel scenarios" aria-label="Scenarios">
      <p v-if="failure" class="notice negative" role="alert">{{ failure }}</p>
      <div v-for="group in SCENARIO_GROUPS" :key="group.title" class="group">
        <h2>{{ group.title }}</h2>
        <ul>
          <li v-for="scenario in group.scenarios" :key="scenario.id" :data-scenario="scenario.id">
            <div class="scenario">
              <div>
                <h3>{{ scenario.title }}</h3>
                <p class="muted">{{ scenario.unavailable?.(gateway) ?? scenario.description }}</p>
              </div>
              <button
                class="button small"
                type="button"
                :disabled="running !== null || Boolean(scenario.unavailable?.(gateway))"
                @click="run(scenario)"
              >
                {{ running === scenario.id ? 'Running' : scenario.action }}
              </button>
            </div>
            <div v-if="outcomes.get(scenario.id)" class="outcome" role="status">
              <p v-for="line in outcomes.get(scenario.id)!.lines" :key="line">{{ line }}</p>
            </div>
          </li>
        </ul>
      </div>
      <div class="group">
        <h2>Your own changes</h2>
        <form class="custom" @submit.prevent="change">
          <select v-model="toChange" class="input" aria-label="Dataset to change">
            <option v-for="name in DATASETS" :key="name" :value="name">
              {{ DATASET_TITLES[name] }}
            </option>
          </select>
          <button class="button" type="submit" :disabled="running !== null">
            Change on the server
          </button>
        </form>
        <div v-if="outcomes.get('custom-change')" class="outcome" role="status">
          <p v-for="line in outcomes.get('custom-change')!.lines" :key="line">{{ line }}</p>
        </div>
        <p class="muted">
          You can also edit any entry under <RouterLink to="/reference">Reference data</RouterLink>,
          ideally in a second window next to this one.
        </p>
        <div>
          <button class="button" type="button" :disabled="running !== null" @click="reset">
            Restore demo data
          </button>
        </div>
        <div v-if="outcomes.get('reset')" class="outcome" role="status">
          <p v-for="line in outcomes.get('reset')!.lines" :key="line">{{ line }}</p>
        </div>
      </div>
    </section>

    <div class="observations">
      <dl class="panel facts">
        <div v-for="[name, value] in facts" :key="name">
          <dt>{{ name }}</dt>
          <dd>{{ value }}</dd>
        </div>
      </dl>

      <div class="tabs" role="tablist" aria-label="Observations">
        <button
          v-for="[id, title] in VIEWS"
          :id="`tab-${id}`"
          :key="id"
          role="tab"
          type="button"
          :aria-selected="view === id"
          :aria-controls="`view-${id}`"
          @click="view = id"
        >
          {{ title }}
        </button>
      </div>

      <div
        v-if="view === 'timeline'"
        id="view-timeline"
        role="tabpanel"
        aria-labelledby="tab-timeline"
      >
        <Timeline :entries="recorder.timeline" />
      </div>

      <div
        v-else-if="view === 'datasets'"
        id="view-datasets"
        role="tabpanel"
        aria-labelledby="tab-datasets"
        class="table-frame"
      >
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Dataset</th>
              <th scope="col">State</th>
              <th scope="col">Freshness</th>
              <th scope="col">Local</th>
              <th scope="col">Server</th>
              <th scope="col" class="number">Entries</th>
              <th scope="col">Source</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in gateway.datasets.value" :key="row.name">
              <td>{{ DATASET_TITLES[row.name] }}</td>
              <td :title="row.error ?? undefined">{{ STATE[row.state] }}</td>
              <td>
                <StatusText v-if="row.state === 'ready'" :tone="FRESHNESS[row.freshness][0]">
                  {{ FRESHNESS[row.freshness][1] }}
                </StatusText>
              </td>
              <td class="mono" :title="row.localVersion ?? undefined">
                {{ shortVersion(row.localVersion) }}
              </td>
              <td class="mono" :title="row.serverVersion ?? undefined">
                {{ shortVersion(row.serverVersion) }}
              </td>
              <td class="number">{{ row.entries }}</td>
              <td>{{ row.source }}</td>
              <td>{{ row.updatedAt ? formatTime(row.updatedAt) : '' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else id="view-runs" role="tabpanel" aria-labelledby="tab-runs">
        <div class="table-frame">
          <table class="table">
            <thead>
              <tr>
                <th scope="col">Load</th>
                <th scope="col" class="number">Interface ready</th>
                <th scope="col" class="number">Data wait</th>
                <th scope="col" class="number">Verified</th>
                <th scope="col" class="number">Requests</th>
                <th scope="col" class="number">Transferred</th>
                <th scope="col" class="number">From cache</th>
                <th scope="col" class="number">Downloaded</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in recorder.runs" :key="item.id">
                <td>{{ item.kind }}, {{ formatTime(item.startedAt) }}</td>
                <td class="number">{{ formatMs(item.readyMs) }}</td>
                <td class="number">{{ formatMs(item.dataMs) }}</td>
                <td class="number">{{ formatMs(item.verifiedMs) }}</td>
                <td class="number">{{ item.requests }}</td>
                <td class="number">{{ formatBytes(item.bytes) }}</td>
                <td class="number">{{ item.fromCache }}</td>
                <td class="number">{{ item.downloaded }}</td>
              </tr>
              <tr v-if="recorder.runs.length === 0">
                <td colspan="8" class="muted">Nothing measured yet.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="muted below">
          {{ plural(recorder.runs.length, 'load') }} in this browser tab. "Data wait" is the part of
          the time spent waiting for reference data.
          <button
            v-if="recorder.runs.length"
            class="button small"
            type="button"
            @click="recorder.clearRuns()"
          >
            Clear
          </button>
        </p>
      </div>
    </div>
  </div>
  <p v-if="session?.user.role === 'auditor'" class="muted below">
    You are an auditor and cannot edit data yourself. Scenarios act on behalf of other users.
  </p>
</template>

<style scoped>
.latency {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.latency .input {
  width: 100px;
}

.measures {
  display: grid;
  gap: 8px;
  margin-bottom: 16px;
  padding: 14px 16px;
}

.measures p {
  font-size: 13px;
}

.measures dl {
  display: grid;
  grid-template-columns: repeat(6, auto);
  justify-content: space-between;
  gap: 12px 24px;
}

.measures dt {
  font-size: 13px;
  color: var(--ink-3);
}

.measures dd {
  font-size: 18px;
  line-height: 26px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.layout {
  display: grid;
  grid-template-columns: 400px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.group {
  display: grid;
  gap: 10px;
  padding: 14px 16px;
}

.group + .group {
  border-top: 1px solid var(--line);
}

.scenarios > .notice {
  margin: 12px 16px 0;
}

.group ul {
  display: grid;
  gap: 14px;
}

.scenario {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 12px;
  align-items: start;
}

h3 {
  font-size: 14px;
  font-weight: 500;
}

.group .muted {
  font-size: 13px;
}

.outcome {
  margin-top: 6px;
  padding: 6px 10px;
  border-left: 2px solid var(--accent);
  background: #f6f7fb;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.custom {
  display: flex;
  gap: 8px;
}

.observations {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 32px;
  padding: 12px 16px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.facts div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.facts dt {
  color: var(--ink-3);
}

.tabs {
  display: flex;
  gap: 20px;
  border-bottom: 1px solid var(--line-strong);
}

.tabs button {
  margin-bottom: -1px;
  padding: 6px 0;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--ink-2);
  font: inherit;
  cursor: pointer;
}

.tabs button[aria-selected='true'] {
  border-bottom-color: var(--accent);
  color: var(--ink);
  font-weight: 500;
}

.below {
  margin-top: 10px;
  font-size: 13px;
}

@media (max-width: 1080px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .measures dl {
    grid-template-columns: repeat(3, auto);
  }
}

@media (max-width: 560px) {
  .measures dl {
    grid-template-columns: repeat(2, auto);
  }

  .facts {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
