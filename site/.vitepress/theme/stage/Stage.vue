<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, useId, useTemplateRef } from 'vue';
import type { HomeTexts } from '../home/texts.js';
import { fill } from '../home/texts.js';
import BrokenLink from './BrokenLink.vue';
import type { ListName, Parcel, Place, Step, StepKey } from './engine.js';
import { LEG_MS, LISTS, Stage, VALUES, initialState } from './engine.js';
import SyncMark from './SyncMark.vue';

const { texts } = defineProps<{ texts: HomeTexts['stage'] }>();

const id = useId();
const state = reactive(initialState());
const started = ref(false);
const root = useTemplateRef<HTMLElement>('root');
const parcels = useTemplateRef<HTMLElement>('parcels');
let stage: Stage | null = null;
let observer: IntersectionObserver | null = null;
let opening: ReturnType<typeof setTimeout> | undefined;

const show = (name: ListName, value: number): string =>
  name === 'terms' ? fill(texts.days, { n: value }) : `${value}%`;

/** What a message says. Only an answer brings the value itself. */
function label({ kind, list, version, value }: Parcel): string {
  if (list && value !== null) return show(list, value);
  if (kind === 'question') return version === null ? '?' : `v${version}?`;
  return version === null ? '✓' : `v${version}`;
}

/** The steps wear the colors of the messages they are about. */
const KINDS: Record<StepKey, string> = {
  changed: 'origin',
  announced: 'notice',
  unheard: 'broken',
  asked: 'question',
  current: 'answer',
  sent: 'answer',
  sentAll: 'answer',
  handover: 'answer',
  cache: 'cache',
  cut: 'broken',
  restored: 'answer',
};

function badge({ key, list, version, value, count }: Step): string {
  if (list && value !== null) return show(list, value);
  if (key === 'asked') return version === null ? '?' : `v${version}?`;
  if (key === 'announced') return `v${version}`;
  if (key === 'cut' || key === 'unheard') return '×';
  return count > 0 ? `+${count}` : '✓';
}

const describe = ({ key, tab, list, version, value }: Step): string =>
  fill(texts.steps[key], {
    n: tab === null ? '' : tab + 1,
    list: list ? texts.lists[list] : '',
    value: list && value !== null ? show(list, value) : '',
    version: version ?? '',
    // Kazakh attaches endings to numbers with a hyphen. No line break there.
  }).replace(/(?<=\d)-/g, '-\u2060');

/** Lets a message travel from one element to another while the engine waits for it. */
async function fly(parcel: Parcel): Promise<void> {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  await nextTick();
  const layer = parcels.value;
  const from = anchor(parcel.from, parcel.list);
  const to = anchor(parcel.to, parcel.list);
  if (!layer || !from || !to) return;
  const chip = document.createElement('span');
  chip.className = `parcel ${parcel.kind}`;
  chip.textContent = label(parcel);
  layer.append(chip);
  const origin = layer.getBoundingClientRect();
  const position = (element: Element) => {
    const box = element.getBoundingClientRect();
    return `translate(${box.left - origin.left + box.width / 2 - chip.offsetWidth / 2}px, ${box.top - origin.top + box.height / 2 - chip.offsetHeight / 2}px)`;
  };
  const animation = chip.animate(
    [
      { transform: position(from), opacity: 0 },
      { transform: position(from), opacity: 1, offset: 0.12 },
      { transform: position(to), opacity: 1, offset: 0.9 },
      { transform: position(to), opacity: 0 },
    ],
    { duration: LEG_MS * 1.12, easing: 'cubic-bezier(0.45, 0, 0.3, 1)' },
  );
  animation.onfinish = animation.oncancel = () => chip.remove();
}

function anchor(at: Place, list: ListName | null): Element | null {
  const area = root.value?.querySelector(`[data-place="${at}"]`);
  return area?.querySelector(list ? `[data-list="${list}"] .version` : '[data-anchor]') ?? null;
}

function start(): void {
  if (stage) return;
  observer?.disconnect();
  stage = new Stage(state, (parcel) => void fly(parcel));
  started.value = true;
  stage.start();
}

function act(action: (stage: Stage) => void): void {
  clearTimeout(opening);
  start();
  action(stage!);
}

onMounted(() => {
  // The engine starts when the stage comes into view, so nobody misses the first load.
  observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      start();
      // One change to show how it works. After that, the visitor is in charge.
      opening = setTimeout(() => stage?.change('rate', 22), 5200);
    },
    { threshold: 0.35 },
  );
  if (root.value) observer.observe(root.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  clearTimeout(opening);
  stage?.destroy();
});
</script>

<template>
  <div ref="root" class="stage" :class="{ cut: !state.online }">
    <div class="halves">
      <section class="half original" :aria-label="texts.server">
        <div class="inside" data-place="server">
          <header>
            <h3 data-anchor>{{ texts.server }}</h3>
            <p>{{ texts.serverNote }}</p>
          </header>
          <div
            v-for="name in LISTS"
            :key="name"
            class="row"
            role="radiogroup"
            :aria-labelledby="`${id}-${name}`"
            :data-list="name"
          >
            <span :id="`${id}-${name}`" class="name">{{ texts.lists[name] }}</span>
            <span class="version">v{{ state.server[name].version }}</span>
            <div class="choice">
              <label v-for="value in VALUES[name]" :key="value">
                <input
                  type="radio"
                  :name="`${id}-${name}`"
                  :value="value"
                  :checked="state.server[name].value === value"
                  @change="act((s) => s.change(name, value))"
                />
                <span>{{ show(name, value) }}</span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <section class="half copy" :aria-label="texts.browser">
        <div class="inside">
          <header>
            <h3>{{ texts.browser }}</h3>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="state.online"
              @click="act((s) => (state.online ? s.cut() : s.restore()))"
            >
              {{ texts.connection }}
              <span class="track"></span>
            </button>
            <p>{{ texts.browserNote }}</p>
          </header>
          <article
            v-for="(tab, index) in state.tabs"
            :key="index"
            :data-place="`tab-${index}`"
            :aria-label="fill(texts.tab, { n: index + 1 })"
          >
            <div class="strip">
              <h4 data-anchor>
                <SyncMark class="mark" :apart="tab.state !== 'sync'" />
                {{ fill(texts.tab, { n: index + 1 }) }}
              </h4>
              <span class="state">{{ texts.states[tab.state] }}</span>
              <button
                type="button"
                class="reload"
                :aria-label="fill(texts.reload, { n: index + 1 })"
                :title="fill(texts.reload, { n: index + 1 })"
                @click="act((s) => s.reload(index))"
              >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M16.2 10a6.2 6.2 0 1 1-1.9-4.5M16.4 2.6v3.6h-3.6" />
                </svg>
              </button>
            </div>
            <ul>
              <li
                v-for="name in LISTS"
                :key="name"
                :data-list="name"
                :class="{ stale: tab.lists[name].stale }"
              >
                <span class="name">{{ texts.lists[name] }}</span>
                <span v-if="tab.lists[name].value === null" class="value empty"></span>
                <span
                  v-else
                  :key="tab.lists[name].version ?? 0"
                  class="value"
                  :class="{ fresh: started }"
                  >{{ show(name, tab.lists[name].value) }}</span
                >
                <span class="version">{{
                  tab.lists[name].version ? `v${tab.lists[name].version}` : ''
                }}</span>
              </li>
            </ul>
          </article>
        </div>
      </section>

      <BrokenLink class="broken-link" />
    </div>
    <div ref="parcels" class="parcels" aria-hidden="true"></div>

    <div class="story">
      <header>
        <h3>{{ texts.stepsTitle }}</h3>
        <p v-if="state.requests > 0" class="cost">
          {{ fill(texts.cost, { requests: state.requests, downloads: state.downloads }) }}
        </p>
      </header>
      <div role="log" :aria-label="texts.stepsTitle">
        <p v-if="state.steps.length === 0">{{ texts.stepsEmpty }}</p>
        <ol v-else>
          <li v-for="step in state.steps" :key="step.id">
            <span class="badge" aria-hidden="true">
              <span class="chip" :class="KINDS[step.key]">{{ badge(step) }}</span>
            </span>
            <p>{{ describe(step) }}</p>
          </li>
        </ol>
      </div>
      <p class="about">{{ texts.about }}</p>
    </div>
  </div>
</template>

<style scoped>
.stage {
  --slant: 132px;
  --gap: 34px;
  --apart: 26px;
  position: relative;
}

h3,
h4,
p {
  margin: 0;
}

h3 {
  font-family: var(--sl-font-display);
  font-weight: 600;
}

ul,
ol {
  margin: 0;
  padding: 0;
  list-style: none;
}

button {
  font: inherit;
  color: inherit;
  cursor: pointer;
}

/* The halves */

.halves {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
}

.half {
  transition: transform 0.55s cubic-bezier(0.3, 1.35, 0.5, 1);
}

.half.original {
  margin-right: calc(var(--slant) / -2 + var(--gap) / 2);
  border-radius: 20px 0 0 20px;
  background: var(--sl-original);
  color: var(--sl-on-original);
  clip-path: polygon(0 0, 100% 0, calc(100% - var(--slant)) 100%, 0 100%);
}

.half.copy {
  margin-left: calc(var(--slant) / -2 + var(--gap) / 2);
  border-radius: 0 20px 20px 0;
  background: var(--sl-copy-panel);
  color: #fff;
  clip-path: polygon(var(--slant) 0, 100% 0, 100% 100%, 0 100%);
}

.cut .half.original {
  transform: translateX(calc(-1 * var(--apart)));
}

.cut .half.copy {
  transform: translateX(var(--apart));
}

.broken-link {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 64px;
  height: 36px;
  margin: -18px 0 0 -32px;
  color: var(--sl-broken);
  opacity: 0;
  transform: scale(0.5);
  transition:
    opacity 0.2s,
    transform 0.2s;
  pointer-events: none;
}

.cut .broken-link {
  opacity: 1;
  transform: none;
  transition:
    opacity 0.25s 0.18s,
    transform 0.45s 0.18s cubic-bezier(0.3, 1.6, 0.5, 1);
}

.inside {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.original .inside {
  gap: 24px;
  padding: 32px calc(var(--slant) + 20px) 36px 40px;
}

.copy .inside {
  gap: 18px;
  padding: 32px 32px 32px calc(var(--slant) + 20px);
}

.half h3 {
  font-size: 26px;
  line-height: 32px;
}

.half header p {
  font-size: 15px;
  line-height: 22px;
}

/* The server */

.original header p,
.original .name,
.original .version {
  color: var(--sl-on-original-soft);
}

.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: baseline;
}

.row .name {
  font-size: 15px;
  line-height: 22px;
}

.choice {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--sl-on-original-line);
}

.choice label {
  position: relative;
  cursor: pointer;
}

.choice input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

.choice span {
  display: block;
  border-radius: 7px;
  font-size: 16px;
  font-weight: 550;
  line-height: 36px;
  text-align: center;
  white-space: nowrap;
}

.choice label:hover span {
  background: var(--sl-on-original-line);
}

.choice input:checked + span {
  background: var(--sl-copy-panel);
  color: #fff;
}

.choice input:focus-visible + span {
  outline: 2px solid var(--sl-on-original);
  outline-offset: 2px;
}

.version {
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 20px;
}

/* The browser */

.copy header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}

.copy header p {
  grid-column: 1 / -1;
}

.switch {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  height: 32px;
  padding: 0;
  border: 0;
  background: none;
  font-size: 15px;
  font-weight: 550;
}

.track {
  position: relative;
  width: 42px;
  height: 24px;
  border-radius: 12px;
  background: #fff;
  transition: background 0.2s;
}

.track::before {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--sl-copy-panel);
  content: '';
  transform: translateX(18px);
  transition:
    transform 0.2s,
    background 0.2s;
}

.switch[aria-checked='false'] .track {
  background: rgb(0 0 0 / 35%);
}

.switch[aria-checked='false'] .track::before {
  background: #fff;
  transform: none;
}

.switch:focus-visible,
.reload:focus-visible {
  outline: 2px solid #fff;
  outline-offset: 3px;
}

.strip {
  display: flex;
  align-items: center;
  gap: 8px;
}

.strip h4 {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 34px;
  padding: 0 18px 0 14px;
  border-radius: 10px 10px 0 0;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
}

.mark {
  width: 20px;
  height: 18px;
}

.state {
  min-width: 0;
  margin-left: auto;
  overflow: hidden;
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reload {
  display: grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  margin-right: -4px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: none;
}

.reload:hover {
  background: rgb(255 255 255 / 18%);
}

.reload svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentcolor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

article ul {
  padding: 6px 18px;
  border-radius: 0 12px 12px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
}

article li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 30px;
  gap: 8px;
  align-items: center;
  min-height: 34px;
  padding: 4px 0;
  font-size: 15px;
  line-height: 20px;
}

article li + li {
  border-top: 1px solid var(--vp-c-divider);
}

article .name,
article .version {
  color: var(--vp-c-text-2);
}

article .version {
  text-align: right;
}

.value {
  padding: 1px 8px;
  border-radius: 6px;
  font-weight: 600;
}

.stale .value {
  color: var(--vp-c-text-2);
  text-decoration: line-through;
}

.empty {
  width: 56px;
  height: 14px;
  background: var(--vp-c-default-soft);
}

.fresh {
  animation: arrive 2s ease-out;
}

@keyframes arrive {
  from,
  30% {
    background: rgb(46 184 116 / 38%);
  }
}

/* Messages on their way. Their shape is the slant of the logo. */

.parcels {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.chip,
.parcels :deep(.parcel) {
  padding: 3px 14px;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  white-space: nowrap;
  clip-path: polygon(9px 0, 100% 0, calc(100% - 9px) 100%, 0 100%);
}

.parcels :deep(.parcel) {
  position: absolute;
  top: 0;
  left: 0;
  will-change: transform;
}

.chip.origin {
  background: var(--sl-original);
  color: var(--sl-on-original);
}

.chip.notice,
.parcels :deep(.notice) {
  background: #ffd166;
  color: #2a1f00;
}

.chip.question,
.parcels :deep(.question) {
  background: #dfe6fb;
  color: #17308f;
}

.chip.answer,
.parcels :deep(.answer),
.parcels :deep(.handover) {
  background: #8df0b8;
  color: #04351c;
}

.chip.cache {
  background: var(--sl-copy-panel);
  color: #fff;
}

.chip.broken {
  background: var(--sl-broken);
  color: var(--vp-c-bg);
  font-size: 18px;
}

/* What follows from the last thing the visitor did, step by step */

.story {
  --column-gap: 28px;
  margin-top: 32px;
}

.story header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 32px;
  margin-bottom: 16px;
}

.story h3 {
  font-size: 19px;
  line-height: 28px;
}

.story p {
  color: var(--vp-c-text-2);
  font-size: 15px;
  line-height: 22px;
  text-wrap: pretty;
}

.story .about {
  margin-top: 20px;
  font-size: 14px;
}

.story .cost {
  font-variant-numeric: tabular-nums;
}

.story [role='log'] {
  min-height: 104px;
}

.story ol {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--column-gap);
}

.story li {
  display: grid;
  gap: 10px;
  align-content: start;
  animation: appear 0.3s ease-out;
}

.story li p {
  color: var(--vp-c-text-1);
}

.badge {
  display: flex;
  align-items: center;
}

/* Leads to the next step. */
.story li:not(:last-child) .badge::after {
  flex: 1;
  height: 1px;
  margin: 0 calc(8px - var(--column-gap)) 0 8px;
  background: var(--vp-c-border);
  content: '';
}

@keyframes appear {
  from {
    opacity: 0;
  }
}

@media (max-width: 960px) {
  .stage {
    --gap: 12px;
    --apart: 16px;
  }

  .halves {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--gap);
  }

  .half.original,
  .half.copy {
    margin: 0;
    clip-path: none;
  }

  .half.original {
    border-radius: 20px 20px 6px 6px;
  }

  .half.copy {
    border-radius: 6px 6px 20px 20px;
  }

  .cut .half.original {
    transform: translateY(calc(-1 * var(--apart)));
  }

  .cut .half.copy {
    transform: translateY(var(--apart));
  }

  .original .inside,
  .copy .inside {
    gap: 18px;
    padding: 22px 20px;
  }

  /* The gap is where the halves meet, and they are not equally high. */
  .broken-link {
    position: relative;
    grid-row: 2;
    top: 0;
    justify-self: center;
    left: 0;
    height: 32px;
    margin: -16px 0;
  }

  .half.copy {
    grid-row: 3;
  }

  .halves {
    row-gap: calc(var(--gap) / 2);
  }

  .story [role='log'] {
    min-height: 200px;
  }

  .story ol {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  .story li {
    grid-template-columns: 92px minmax(0, 1fr);
    gap: 12px;
    align-items: start;
  }

  .badge {
    justify-content: start;
  }

  .story li:not(:last-child) .badge::after {
    content: none;
  }

  .story li p {
    padding-top: 2px;
  }
}

@media (max-width: 400px) {
  .strip h4 {
    gap: 8px;
    padding: 0 12px;
  }

  .state {
    font-size: 13px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fresh,
  .story li {
    animation: none;
  }

  .half,
  .broken-link,
  .cut .broken-link,
  .track,
  .track::before {
    transition: none;
  }
}
</style>
