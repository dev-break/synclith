<script setup lang="ts">
import { computed } from 'vue';
import { useApp } from '../app-state.js';
import { ROLE_TITLES } from '../types.js';
import Packages from './Packages.vue';
import StatusText from './StatusText.vue';

const app = useApp();
const { phase, session, config, gateway } = app;
const ready = computed(() => phase.value === 'ready' && gateway.usable.value);
const variant = gateway.mode === 'optimized' ? 'Synclith' : 'Baseline';
const counterpart = gateway.mode === 'optimized' ? 'baseline' : 'Synclith';
</script>

<template>
  <div class="shell">
    <header class="bar">
      <RouterLink to="/invoices" class="brand">
        Halden <span class="variant">{{ variant }}</span>
      </RouterLink>
      <nav aria-label="Main">
        <RouterLink to="/invoices" :class="{ active: $route.path.startsWith('/invoices') }"
          >Invoices</RouterLink
        >
        <RouterLink to="/reference">Reference data</RouterLink>
        <RouterLink to="/lab">Performance Lab</RouterLink>
      </nav>
      <div v-if="session" class="user">
        <span class="who">
          <span class="name">{{ session.user.name }}</span>
          <span class="role"
            >{{ ROLE_TITLES[session.user.role] }}, {{ session.user.organization }}</span
          >
        </span>
        <button class="sign-out" type="button" @click="app.signOut()">Sign out</button>
      </div>
    </header>

    <div class="strip" role="status">
      <StatusText :tone="gateway.summary.value.tone">
        {{ gateway.summary.value.label }}
        <span class="muted detail">{{ gateway.summary.value.detail }}</span>
      </StatusText>
      <span v-if="config?.latencyMs" class="latency">
        Simulated latency: {{ config.latencyMs }} ms per API request
      </span>
      <a v-if="config?.counterpartUrl" :href="config.counterpartUrl" class="other">
        Open the {{ counterpart }} version
      </a>
    </div>

    <main v-if="ready"><RouterView /></main>
    <main v-else class="skeleton" aria-busy="true">
      <p class="muted">Loading reference data</p>
      <div v-for="row in 9" :key="row" class="row"></div>
    </main>
    <footer><Packages /></footer>
  </div>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: stretch;
  gap: 28px;
  min-height: 48px;
  padding: 0 24px;
  background: var(--graphite);
  color: #e7eaee;
}

.bar :focus-visible {
  outline-color: #aebcf5;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  color: #fff;
  text-decoration: none;
}

.variant {
  padding: 1px 6px;
  border: 1px solid #59626d;
  border-radius: 3px;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  color: #cdd3da;
}

nav {
  display: flex;
  gap: 4px;
}

nav a {
  display: flex;
  align-items: center;
  padding: 0 10px;
  color: #c3cad2;
  text-decoration: none;
  white-space: nowrap;
  border-bottom: 2px solid transparent;
  border-top: 2px solid transparent;
}

nav a:hover {
  color: #fff;
}

nav a.router-link-active,
nav a.active {
  color: #fff;
  border-bottom-color: #8ea3f5;
}

.user {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-left: auto;
  min-width: 0;
}

.who {
  display: grid;
  text-align: right;
  font-size: 13px;
  line-height: 16px;
  min-width: 0;
}

.name {
  color: #fff;
}

.role {
  color: #aab2bc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sign-out {
  height: 28px;
  padding: 0 10px;
  border: 1px solid #59626d;
  border-radius: var(--radius);
  background: transparent;
  color: #e7eaee;
  font: inherit;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}

.sign-out:hover {
  background: var(--graphite-2);
}

.strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 20px;
  min-height: 34px;
  padding: 6px 24px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
  font-size: 13px;
}

.detail {
  font-variant-numeric: tabular-nums;
}

.latency {
  color: var(--attention);
}

.other {
  margin-left: auto;
}

main {
  flex: 1;
  width: 100%;
  max-width: 1440px;
  padding: 20px 24px 48px;
}

.shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

footer {
  padding: 14px 24px;
  border-top: 1px solid var(--line);
}

.skeleton .row {
  height: 34px;
  margin-top: 1px;
  background: #eceef1;
}

.skeleton p {
  margin-bottom: 16px;
}

@media (max-width: 860px) {
  .bar {
    flex-wrap: wrap;
    gap: 0 16px;
    padding: 0 16px;
  }

  .brand {
    min-height: 44px;
  }

  nav {
    order: 3;
    width: calc(100% + 32px);
    margin: 0 -16px;
    padding: 0 6px;
    overflow-x: auto;
    border-top: 1px solid var(--graphite-2);
  }

  nav a {
    height: 40px;
  }

  .role {
    display: none;
  }

  .strip {
    padding: 6px 16px;
  }

  .other {
    margin-left: 0;
  }

  main {
    padding: 16px 16px 40px;
  }

  footer {
    padding: 14px 16px;
  }
}
</style>
