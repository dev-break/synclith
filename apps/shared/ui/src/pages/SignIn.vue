<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '../api.js';
import { useApp } from '../app-state.js';
import Packages from '../components/Packages.vue';

const app = useApp();
const users = ref<{ id: string; name: string; organization: string }[]>([]);
const busy = ref<string | null>(null);
const error = ref<string | null>(null);

async function load() {
  error.value = null;
  try {
    users.value = await api('/users');
  } catch (cause) {
    error.value = (cause as Error).message;
  }
}

async function signIn(id: string) {
  busy.value = id;
  await app.signIn(id);
  busy.value = null;
}

onMounted(load);
</script>

<template>
  <main class="sign-in">
    <div class="box">
      <h1>
        Halden <span>{{ app.gateway.mode === 'optimized' ? 'Synclith' : 'Baseline' }}</span>
      </h1>
      <p>
        A demo back office for incoming and outgoing invoices. Choose who you want to be. You get a
        private copy of the data, so nobody else sees what you change.
      </p>
      <p v-if="error" class="notice negative" role="alert">
        {{ error }} <button class="button small" type="button" @click="load">Try again</button>
      </p>
      <ul>
        <li v-for="user in users" :key="user.id">
          <button type="button" :disabled="busy !== null" @click="signIn(user.id)">
            <span class="name">{{ user.name }}</span>
            <span class="muted">{{ user.organization }}</span>
            <span class="go">{{ busy === user.id ? 'Signing in' : 'Sign in' }}</span>
          </button>
        </li>
      </ul>
      <p class="muted small">
        No password is needed. Companies, people and tax rates are invented.
      </p>
      <Packages />
    </div>
  </main>
</template>

<style scoped>
.sign-in {
  display: grid;
  place-items: center;
  min-height: 100vh;
  padding: 24px;
}

.box {
  display: grid;
  gap: 16px;
  width: min(440px, 100%);
}

h1 {
  font-size: 24px;
  line-height: 32px;
}

h1 span {
  font-weight: 400;
  color: var(--ink-3);
}

ul {
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface);
}

li + li {
  border-top: 1px solid var(--line);
}

li button {
  display: grid;
  grid-template-columns: 1fr auto;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

li button:hover:not(:disabled) {
  background: var(--hover);
}

.name {
  font-weight: 500;
}

.go {
  grid-area: 1 / 2 / 3 / 3;
  align-self: center;
  color: var(--accent);
  font-weight: 500;
}

.small {
  font-size: 13px;
}
</style>
