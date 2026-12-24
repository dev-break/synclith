<script setup lang="ts">
import { onBeforeUnmount, ref, useId } from 'vue';
import { LOGOS } from './logos.js';
import { data } from './packages.data.js';
import type { HomeTexts, PackageKey } from './texts.js';
import { fill } from './texts.js';

/** What to type for each technology, and where to read on. */
defineProps<{ texts: HomeTexts['packages']; docs: (page: string) => string }>();

interface Package {
  key: PackageKey;
  /** The technology, which is written the same in all languages. */
  name: string;
  command: string;
  registry: 'npm' | 'PyPI';
  page: string;
  guide: string;
}
const npm = (key: PackageKey, name: string, id: string, guide: string): Package => ({
  key,
  name,
  // The integrations need the core next to them.
  command: `npm install ${key === 'vue' || key === 'react' ? `synclith ${id}` : id}`,
  registry: 'npm',
  page: `https://www.npmjs.com/package/${id}`,
  guide,
});
const PACKAGES: readonly Package[] = [
  npm('vue', 'Vue', '@synclith/vue', 'client#vue'),
  npm('react', 'React', '@synclith/react', 'client#react'),
  npm('typescript', 'TypeScript', 'synclith', 'client'),
  npm('node', 'Node.js', '@synclith/server', 'server-node'),
  {
    key: 'python',
    name: 'Python',
    command: 'pip install synclith',
    registry: 'PyPI',
    page: 'https://pypi.org/project/synclith/',
    guide: 'server',
  },
];

const id = useId();
const selected = ref(0);
const tabs = ref<HTMLButtonElement[]>([]);

/** As the ARIA Authoring Practices describe it: arrows go around, and select at once. */
function onKeydown(event: KeyboardEvent): void {
  const last = PACKAGES.length - 1;
  const next = {
    ArrowRight: selected.value === last ? 0 : selected.value + 1,
    ArrowLeft: selected.value === 0 ? last : selected.value - 1,
    Home: 0,
    End: last,
  }[event.key];
  // With a modifier, these keys belong to the browser.
  if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  selected.value = next;
  tabs.value[next]?.focus();
}

const copied = ref<string | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;

async function copy(command: string): Promise<void> {
  await navigator.clipboard.writeText(command);
  copied.value = command;
  clearTimeout(timer);
  timer = setTimeout(() => (copied.value = null), 2000);
}

onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <div class="packages">
    <div class="tabs" role="tablist" :aria-label="texts.label" @keydown="onKeydown">
      <button
        v-for="({ key, name }, index) in PACKAGES"
        :id="`${id}-tab-${key}`"
        :key="key"
        ref="tabs"
        type="button"
        role="tab"
        :aria-selected="index === selected"
        :aria-controls="`${id}-panel-${key}`"
        :tabindex="index === selected ? 0 : -1"
        @click="selected = index"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path v-for="shape in LOGOS[key]" :key="shape.fill" :fill="shape.fill" :d="shape.d" />
        </svg>
        {{ name }}
      </button>
    </div>
    <div class="panels">
      <div
        v-for="({ key, command, registry, page, guide }, index) in PACKAGES"
        :id="`${id}-panel-${key}`"
        :key="key"
        role="tabpanel"
        :aria-labelledby="`${id}-tab-${key}`"
        :class="{ hidden: index !== selected }"
      >
        <p>{{ texts.about[key] }}</p>
        <div class="command">
          <code>{{ command }}</code>
          <button
            type="button"
            :aria-label="fill(texts.copy, { command })"
            :title="fill(texts.copy, { command })"
            @click="copy(command)"
          >
            <svg v-if="copied === command" viewBox="0 0 20 20" aria-hidden="true">
              <path d="m4 10.5 4 4 8-9" />
            </svg>
            <svg v-else viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7.5 7.5h9v9h-9zM12.5 7.5v-4h-9v9h4" />
            </svg>
          </button>
        </div>
        <p class="links">
          <a :href="docs(guide)">{{ texts.guide }}</a>
          <a :href="page">{{ registry }} {{ data.version }}</a>
        </p>
      </div>
    </div>
    <p class="visually-hidden" role="status">{{ copied ? texts.copied : '' }}</p>
  </div>
</template>

<style scoped>
.packages {
  --logo-react: #087ea4;
  --logo-python: #3776ab;

  max-width: 720px;
  margin: 32px 0 0;
  border: 1px solid var(--vp-c-border);
  border-radius: 14px;
}

.dark .packages {
  --logo-react: #58c4dc;
  --logo-python: #4b8bbe;
}

p {
  margin: 0;
}

.tabs {
  display: flex;
  flex-wrap: wrap;
  padding: 0 8px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.tabs button {
  position: relative;
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 52px;
  padding: 0 8px;
  border: 0;
  border-radius: 10px;
  background: none;
  color: var(--vp-c-text-2);
  font: inherit;
  font-size: 15px;
  font-weight: 550;
  white-space: nowrap;
  cursor: pointer;
}

.tabs button:hover,
.tabs button[aria-selected='true'] {
  color: var(--vp-c-text-1);
}

.tabs button[aria-selected='true']::after {
  content: '';
  position: absolute;
  inset: auto 8px -1px;
  /* Not a background, which disappears in high contrast. */
  border-bottom: 2px solid var(--vp-c-brand-1);
}

.tabs svg {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
}

/* All in one place, so that the page does not jump when another one is shown. */
.panels,
.panels > div {
  display: grid;
  /* Without this, long commands would make the page wider than a phone. */
  grid-template-columns: minmax(0, 1fr);
}

.panels > div {
  grid-area: 1 / 1;
  align-content: start;
  gap: 14px;
  padding: 20px;
}

.panels > .hidden {
  visibility: hidden;
}

.panels p {
  color: var(--vp-c-text-2);
  font-size: 16px;
  line-height: 24px;
}

.command {
  display: flex;
  align-items: center;
  min-height: 44px;
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
}

code {
  flex: 1;
  min-width: 0;
  padding: 10px 4px 10px 14px;
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  line-height: 24px;
  overflow-wrap: anywhere;
}

.command button {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--vp-c-text-2);
  cursor: pointer;
}

.command button:hover {
  color: var(--vp-c-text-1);
}

.command svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentcolor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.panels .links {
  display: flex;
  gap: 20px;
  font-size: 15px;
}

.links a {
  color: var(--vp-c-brand-1);
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  text-decoration: underline;
  text-underline-offset: 4px;
}

a:focus-visible,
button:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: -3px;
  border-radius: 10px;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}

/* Nothing can be chosen then, so everything is shown. */
@media (scripting: none) {
  .tabs,
  .command button {
    display: none;
  }

  .panels > div {
    grid-area: auto;
  }

  .panels > .hidden {
    visibility: visible;
  }
}

@media (max-width: 640px) {
  .tabs {
    padding: 0 4px;
  }

  .tabs button {
    flex-direction: column;
    gap: 4px;
    height: 64px;
    padding: 0 2px;
    font-size: 12px;
  }

  .tabs svg {
    width: 24px;
    height: 24px;
  }

  .panels > div {
    padding: 16px;
  }

  code {
    padding-left: 12px;
    font-size: 13px;
  }
}
</style>
