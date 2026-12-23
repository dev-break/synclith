<script setup lang="ts">
import { computed, ref } from 'vue';
import { formatBytes, formatMs } from '../format.js';
import type { EntryKind, TimelineEntry } from '../recorder.js';

const props = defineProps<{ entries: readonly TimelineEntry[] }>();

const LABELS: Record<EntryKind, string> = {
  request: 'Request',
  notice: 'Notification',
  update: 'Update',
  connection: 'Connection',
  step: 'Step',
  error: 'Error',
};
const FILTERS = [
  ['all', 'Everything'],
  ['reference', 'Reference data'],
  ['requests', 'Requests'],
] as const;

const filter = ref<(typeof FILTERS)[number][0]>('reference');

const isReference = ({ kind, title }: TimelineEntry) =>
  kind !== 'request' || title.startsWith('/reference/') || title.startsWith('/synclith/');

/** Newest first, because that is what a running scenario produces. */
const visible = computed(() =>
  props.entries
    .filter(
      (entry) =>
        filter.value === 'all' ||
        (filter.value === 'requests' ? entry.kind === 'request' : isReference(entry)),
    )
    .slice(-120)
    .reverse(),
);
const longest = computed(() =>
  Math.max(1, ...visible.value.map(({ durationMs }) => durationMs ?? 0)),
);

const time = (at: number) => `${(at / 1000).toFixed(3)} s`;
</script>

<template>
  <div class="panel">
    <fieldset>
      <legend class="visually-hidden">Show</legend>
      <label v-for="[value, label] in FILTERS" :key="value">
        <input v-model="filter" type="radio" name="timeline-filter" :value="value" /> {{ label }}
      </label>
    </fieldset>
    <ol tabindex="0" aria-label="Timeline, newest first">
      <li v-for="entry in visible" :key="entry.id" :class="`is-${entry.kind}`">
        <span class="time mono">{{ time(entry.at) }}</span>
        <span class="kind">{{ LABELS[entry.kind] }}</span>
        <span class="what">
          <span class="title">{{ entry.title }}</span>
          <span v-if="entry.detail" class="muted">{{ entry.detail }}</span>
        </span>
        <span v-if="entry.durationMs !== null" class="cost mono">
          {{ formatMs(entry.durationMs) }}, {{ formatBytes(entry.bytes) }}
          <span class="track"
            ><span :style="{ width: `${(entry.durationMs / longest) * 100}%` }"></span
          ></span>
        </span>
      </li>
      <li v-if="visible.length === 0" class="empty muted">Nothing has happened yet.</li>
    </ol>
  </div>
</template>

<style scoped>
fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  margin: 0;
  padding: 8px 14px;
  border: 0;
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}

label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

input {
  margin: 0;
  accent-color: var(--accent);
}

ol {
  max-height: 640px;
  overflow-y: auto;
}

li {
  display: grid;
  grid-template-columns: 76px 88px minmax(0, 1fr) 150px;
  gap: 10px;
  padding: 5px 14px;
  font-size: 13px;
  line-height: 18px;
}

li + li {
  border-top: 1px solid #eff1f3;
}

.time {
  color: var(--ink-3);
  text-align: right;
}

.kind::before {
  content: '';
  display: inline-block;
  width: 3px;
  height: 11px;
  margin-right: 7px;
  vertical-align: -1px;
  background: var(--line-strong);
}

.is-notice .kind::before,
.is-connection .kind::before {
  background: #7d4fb8;
}

.is-update .kind::before {
  background: #23925a;
}

.is-request .kind::before {
  background: var(--accent);
}

.is-step .kind::before {
  background: var(--ink);
}

.is-error .kind::before {
  background: #cf4337;
}

.what {
  display: grid;
  overflow-wrap: anywhere;
}

.cost {
  text-align: right;
  white-space: nowrap;
}

.track {
  display: block;
  height: 3px;
  margin-top: 3px;
  background: var(--neutral-soft);
}

.track span {
  display: block;
  height: 100%;
  min-width: 1px;
  background: var(--accent);
}

.empty {
  display: block;
  padding: 16px 14px;
}

@media (max-width: 560px) {
  li {
    grid-template-columns: 66px minmax(0, 1fr);
  }

  .kind {
    grid-row: 1;
    grid-column: 2;
  }

  .what,
  .cost {
    grid-column: 2;
    text-align: left;
  }
}
</style>
