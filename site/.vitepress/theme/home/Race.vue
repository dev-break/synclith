<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { data } from './race.data.js';
import type { HomeTexts } from './texts.js';
import { fill } from './texts.js';

const { texts, language, methodLink } = defineProps<{
  texts: HomeTexts['race'];
  language: string;
  methodLink: string;
}>();

const SLOWDOWN = 4;
/** The most interesting cases first. */
const NETWORKS = [
  'Office, 40 ms, 50 Mbit/s|h2',
  'Mobile, 150 ms, 4 Mbit/s|h2',
  'Office, 40 ms, 50 Mbit/s|http/1.1',
  'No added latency|h2',
].filter((name) => data.networks.includes(name));
const SITUATIONS = [
  'Everything current',
  '3 of 15 changed',
  'Signing in again',
  'Empty cache',
].filter((name) => data.situations.includes(name));

const network = ref('Mobile, 150 ms, 4 Mbit/s|h2');
const situation = ref(SITUATIONS[0]!);
const elapsed = ref(Number.POSITIVE_INFINITY);
const root = useTemplateRef<HTMLElement>('root');

const current = computed(() =>
  data.cases.find((item) => item.network === network.value && item.situation === situation.value)!,
);
/** The same scale for all situations of a network, so that they can be compared. */
const longest = computed(() =>
  Math.max(
    ...data.cases
      .filter((item) => item.network === network.value)
      .flatMap(({ baseline, synclith }) => [
        baseline.ready,
        baseline.verified,
        synclith.ready,
        synclith.verified,
      ]),
  ),
);
const rows = computed(() => [
  { id: 'without', label: texts.without, ...current.value.baseline },
  { id: 'with', label: texts.with, ...current.value.synclith },
]);
const share = (time: number) => `${(Math.min(time, elapsed.value) / longest.value) * 100}%`;
/** Not every browser knows how to format Kazakh. The conventions are the same as in Russian. */
const formatLanguage = language === 'kk' ? 'ru' : language;
const number = computed(
  () =>
    new Intl.NumberFormat(formatLanguage, { maximumFractionDigits: 1, minimumFractionDigits: 0 }),
);
const ms = (value: number) => fill(texts.ms, { n: number.value.format(Math.round(value)) });
const kb = (value: number) => fill(texts.kb, { n: number.value.format(value / 1000) });
const date = computed(() => {
  if (language === 'en') {
    return new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' }).format(
      Date.parse(data.date),
    );
  }
  return data.date.split('-').reverse().join('.');
});

let frame = 0;
function play() {
  cancelAnimationFrame(frame);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const started = performance.now();
  const step = (now: number) => {
    const time = Math.max(0, now - started) / SLOWDOWN;
    if (time > longest.value) {
      elapsed.value = Number.POSITIVE_INFINITY;
      return;
    }
    elapsed.value = time;
    frame = requestAnimationFrame(step);
  };
  elapsed.value = 0;
  frame = requestAnimationFrame(step);
}

let observer: IntersectionObserver | null = null;
onMounted(() => {
  observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      observer?.disconnect();
      play();
    },
    { threshold: 0.5 },
  );
  if (root.value) observer.observe(root.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
});
watch([network, situation], play);
</script>

<template>
  <div ref="root" class="race">
    <div class="choices">
      <label>
        {{ texts.network }}
        <select v-model="network">
          <option v-for="name in NETWORKS" :key="name" :value="name">
            {{ texts.networks[name] }}
          </option>
        </select>
      </label>
      <label>
        {{ texts.situation }}
        <select v-model="situation">
          <option v-for="name in SITUATIONS" :key="name" :value="name">
            {{ texts.situations[name] }}
          </option>
        </select>
      </label>
      <button type="button" @click="play">
        {{ elapsed === Infinity ? texts.play : texts.playing }}
      </button>
    </div>

    <div class="rows">
      <div v-for="row in rows" :key="row.id" class="row" :class="row.id">
        <h3>{{ row.label }}</h3>
        <div class="track">
          <span class="bar" :style="{ width: share(row.ready) }"></span>
          <span
            v-if="row.verified > row.ready + 2"
            class="rest"
            :style="{
              left: share(row.ready),
              width: `calc(${share(row.verified)} - ${share(row.ready)})`,
            }"
          ></span>
        </div>
        <p>
          <span :class="{ pending: elapsed < row.ready }"
            ><b>{{ ms(row.ready) }}</b> {{ texts.ready }}</span
          >
          <span v-if="row.verified > row.ready + 2" :class="{ pending: elapsed < row.verified }">
            <b>{{ ms(row.verified) }}</b> {{ texts.verified }}
          </span>
        </p>
        <dl>
          <div>
            <dt>{{ texts.requests }}</dt>
            <dd>{{ row.requests }}</dd>
          </div>
          <div>
            <dt>{{ texts.transferred }}</dt>
            <dd>{{ kb(row.bytes) }}</dd>
          </div>
        </dl>
      </div>
    </div>

    <p class="notes">
      <span v-if="situation === 'Empty cache'">{{ texts.firstVisit }}</span>
      {{ texts.slowed }} {{ fill(texts.source, { runs: data.runs, date }) }}
      <a :href="methodLink">{{ texts.method }}</a>
    </p>
  </div>
</template>

<style scoped>
.choices {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 16px;
  margin-bottom: 36px;
}

label {
  display: grid;
  gap: 4px;
  color: var(--vp-c-text-2);
  font-size: 14px;
}

select,
button {
  height: 42px;
  padding: 0 14px;
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 16px;
}

select {
  min-width: 220px;
  appearance: none;
  padding-right: 36px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='7' fill='none' stroke='%237a8494' stroke-width='1.8'%3E%3Cpath d='m1 1 5 5 5-5'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 14px center;
}

button {
  min-width: 124px;
  border-color: transparent;
  background: var(--sl-original);
  color: var(--sl-on-original);
  font-weight: 550;
  cursor: pointer;
}

.rows {
  display: grid;
  gap: 36px;
}

.row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 10px 40px;
}

h3 {
  grid-column: 1 / -1;
  margin: 0;
  font-family: var(--sl-font-display);
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
}

.track {
  position: relative;
  align-self: start;
  height: 26px;
  border-radius: 0 6px 6px 0;
  background: var(--vp-c-default-soft);
}

.bar,
.rest {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-radius: 0 6px 6px 0;
}

.without .bar {
  background: var(--sl-baseline);
}

.with .bar {
  background: var(--sl-copy);
}

.rest {
  margin-left: 2px;
  border-radius: 0 6px 6px 0;
  background: repeating-linear-gradient(-57deg, var(--sl-copy) 0 2px, transparent 2px 7px);
  opacity: 0.6;
}

.row p {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 28px;
  margin: 0;
  color: var(--vp-c-text-2);
  font-variant-numeric: tabular-nums;
}

.row p span {
  transition: opacity 0.2s;
}

.pending {
  opacity: 0;
}

b {
  color: var(--vp-c-text-1);
  font-weight: 650;
}

dl {
  grid-row: 2 / 4;
  grid-column: 2;
  display: grid;
  grid-template-columns: repeat(2, 150px);
  margin: -4px 0 0;
}

dt {
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 20px;
}

dd {
  margin: 0;
  font-family: var(--sl-font-display);
  font-size: 26px;
  line-height: 34px;
  font-weight: 550;
  font-variant-numeric: tabular-nums;
}

.notes {
  margin: 32px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15px;
}

.notes a {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.notes span {
  display: block;
  margin-bottom: 4px;
  color: var(--vp-c-text-1);
}

@media (max-width: 860px) {
  label,
  select {
    width: 100%;
  }

  .row {
    grid-template-columns: 1fr;
  }

  dl {
    grid-row: auto;
    grid-column: 1;
    margin: 0;
  }
}
</style>
