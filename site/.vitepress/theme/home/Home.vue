<script setup lang="ts">
import { useData, withBase } from 'vitepress';
import { computed } from 'vue';
import type { Language } from '../../languages.js';
import Stage from '../stage/Stage.vue';
import Packages from './Packages.vue';
import Race from './Race.vue';
import { TEXTS } from './texts.js';

const { lang } = useData();
const language = computed(() => lang.value as Language);
const texts = computed(() => TEXTS[language.value]);
const docs = (page: string) =>
  withBase(`${language.value === 'en' ? '' : `/${language.value}`}/docs/${page}`);

const GITHUB = 'https://github.com/dev-break/synclith';
const DEMO = 'https://synclith-demo.devbreak.dev';
const BASELINE = 'https://synclith-baseline.devbreak.dev';
</script>

<template>
  <div class="home">
    <main>
      <section class="hero">
        <h1>{{ texts.title }}</h1>
        <p class="lead">{{ texts.lead }}</p>
        <div class="actions">
          <a class="button primary" :href="docs('getting-started')">{{ texts.start }}</a>
          <a class="button" :href="GITHUB">GitHub</a>
          <p class="facts">{{ texts.facts }}</p>
        </div>
        <Packages :texts="texts.packages" :docs="docs" />
      </section>

      <section class="live">
        <h2>{{ texts.stage.title }}</h2>
        <p class="hint">{{ texts.stage.hint }}</p>
        <Stage :texts="texts.stage" />
      </section>

      <section>
        <div class="section-head">
          <h2>{{ texts.race.title }}</h2>
          <p>{{ texts.race.lead }}</p>
        </div>
        <Race :texts="texts.race" :language="language" :method-link="docs('benchmarks')" />
      </section>

      <section>
        <div class="section-head">
          <h2>{{ texts.trouble.title }}</h2>
          <p>{{ texts.trouble.lead }}</p>
        </div>
        <ul class="trouble">
          <li v-for="[happens, answer, page] in texts.trouble.rows" :key="page">
            <a :href="docs(page)">
              <h3>{{ happens }}</h3>
              <p>{{ answer }}</p>
            </a>
          </li>
        </ul>
      </section>

      <section>
        <div class="section-head">
          <h2>{{ texts.code.title }}</h2>
          <p>{{ texts.code.lead }}</p>
        </div>
        <div class="code vp-doc">
          <div>
            <h3>{{ texts.code.server }}</h3>
            <slot name="server" />
          </div>
          <div>
            <h3>{{ texts.code.client }}</h3>
            <slot name="client" />
          </div>
        </div>
        <a class="more" :href="docs('getting-started')">{{ texts.code.more }}</a>
      </section>

      <section class="fit">
        <h2>{{ texts.fit.title }}</h2>
        <div>
          <h3>{{ texts.fit.good }}</h3>
          <ul>
            <li v-for="item in texts.fit.goodItems" :key="item">{{ item }}</li>
          </ul>
        </div>
        <div>
          <h3>{{ texts.fit.bad }}</h3>
          <ul>
            <li v-for="item in texts.fit.badItems" :key="item">{{ item }}</li>
          </ul>
        </div>
      </section>

      <section class="end">
        <h2>{{ texts.end.title }}</h2>
        <p>{{ texts.end.text }}</p>
        <div class="actions">
          <a class="button light" :href="DEMO">{{ texts.end.with }}</a>
          <a class="button outline" :href="BASELINE">{{ texts.end.without }}</a>
        </div>
      </section>
    </main>
    <footer>
      <p>
        {{ texts.footer.license }} <a :href="GITHUB">{{ texts.end.github }}</a>
      </p>
      <p>© 2026 DevBreak</p>
    </footer>
  </div>
</template>

<style scoped>
.home {
  max-width: 1280px;
  margin: 0 auto;
  padding: 0 32px;
}

section {
  padding: 72px 0;
}

h1,
h2,
h3 {
  margin: 0;
  font-family: var(--sl-font-display);
  text-wrap: balance;
}

h1 {
  font-size: clamp(36px, 5.7vw, 76px);
  line-height: 1.04;
  font-weight: 620;
  letter-spacing: -0.035em;
}

h2 {
  font-size: clamp(28px, 3.4vw, 42px);
  line-height: 1.12;
  font-weight: 600;
  letter-spacing: -0.022em;
}

p {
  margin: 0;
  text-wrap: pretty;
}

.hero {
  padding: 64px 0 72px;
}

.lead {
  max-width: 820px;
  margin: 24px 0 32px;
  font-size: 23px;
  line-height: 35px;
}

.hero .actions {
  align-items: center;
}

.facts {
  margin-left: 12px;
  color: var(--vp-c-text-2);
  font-size: 15px;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.button {
  display: inline-flex;
  align-items: center;
  height: 48px;
  padding: 0 24px;
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  color: var(--vp-c-text-1);
  font-size: 17px;
  font-weight: 600;
  text-decoration: none;
}

.button:hover {
  border-color: var(--vp-c-text-3);
}

.button.primary {
  border-color: transparent;
  background: var(--sl-copy-panel);
  color: #fff;
}

.button.primary:hover {
  background: var(--sl-copy-strong);
}

.live {
  padding-top: 0;
}

.live h2 {
  font-size: 26px;
  line-height: 34px;
  letter-spacing: -0.01em;
}

.hint {
  margin: 4px 0 20px;
  color: var(--vp-c-text-2);
}

.section-head {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 12px 64px;
  align-items: end;
  margin-bottom: 36px;
}

.section-head p {
  color: var(--vp-c-text-2);
  font-size: 16px;
  line-height: 25px;
}

.trouble {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 40px 48px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.trouble a {
  display: grid;
  gap: 8px;
  color: inherit;
  text-decoration: none;
}

.trouble h3 {
  font-size: 21px;
  line-height: 28px;
  font-weight: 600;
}

.trouble a:hover h3 {
  color: var(--vp-c-brand-1);
}

.trouble p {
  color: var(--vp-c-text-2);
  line-height: 25px;
}

.code {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
}

.code h3 {
  font-size: 17px;
  line-height: 24px;
  font-weight: 600;
  letter-spacing: 0;
}

.code :deep(div[class*='language-']) {
  margin: 12px 0 0;
  height: calc(100% - 36px);
}

.more {
  display: inline-block;
  margin-top: 24px;
  color: var(--vp-c-brand-1);
  font-weight: 550;
  text-underline-offset: 4px;
  text-decoration: underline;
}

.fit {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 32px 48px;
}

.fit h3 {
  margin: 8px 0 12px;
  font-size: 21px;
  line-height: 28px;
  font-weight: 600;
}

.fit ul {
  display: grid;
  gap: 12px;
  margin: 0;
  padding: 0 0 0 20px;
  list-style: disc;
}

.fit li::marker {
  color: var(--vp-c-text-3);
}

.end {
  display: grid;
  gap: 18px;
  margin: 24px 0 0;
  padding: 56px 48px;
  border-radius: 20px;
  background: var(--sl-copy-panel);
  color: #fff;
}

.end p {
  max-width: 620px;
  font-size: 18px;
  line-height: 28px;
}

.button.light {
  border-color: #fff;
  background: #fff;
  color: #141820;
}

.button.outline {
  border-color: rgb(255 255 255 / 55%);
  color: #fff;
}

.button.outline:hover {
  border-color: #fff;
}

footer {
  display: grid;
  gap: 6px;
  padding: 40px 0 56px;
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 22px;
}

footer a {
  color: var(--vp-c-text-1);
  text-decoration: underline;
  text-underline-offset: 3px;
}

@media (max-width: 960px) {
  .section-head,
  .code {
    grid-template-columns: minmax(0, 1fr);
  }

  .trouble,
  .fit {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .fit h2 {
    grid-column: 1 / -1;
  }
}

@media (max-width: 640px) {
  .home {
    padding: 0 20px;
  }

  section {
    padding: 48px 0;
  }

  .hero {
    padding: 40px 0 56px;
  }

  .lead {
    margin: 20px 0 28px;
    font-size: 20px;
    line-height: 30px;
  }

  .facts {
    margin: 8px 0 0;
  }

  .trouble,
  .fit {
    grid-template-columns: minmax(0, 1fr);
    gap: 28px;
  }

  .end {
    padding: 36px 24px;
  }
}
</style>
