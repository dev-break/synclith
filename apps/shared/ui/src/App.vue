<script setup lang="ts">
import { computed } from 'vue';
import { useApp } from './app-state.js';
import SignIn from './pages/SignIn.vue';
import Shell from './components/Shell.vue';

const { phase, failure, retry } = useAppPhase();

function useAppPhase() {
  const app = useApp();
  return {
    phase: computed(() => app.phase.value),
    failure: computed(() => app.failure.value),
    retry: () => app.retry(),
  };
}
</script>

<template>
  <SignIn v-if="phase === 'signed-out'" />
  <Shell v-else-if="phase === 'ready' || phase === 'loading' || phase === 'starting'" />
  <main v-else class="failed">
    <h1>Halden could not load its reference data</h1>
    <p>{{ failure }}</p>
    <button class="button primary" type="button" @click="retry">Try again</button>
  </main>
</template>

<style scoped>
.failed {
  display: grid;
  gap: 12px;
  justify-items: start;
  max-width: 440px;
  margin: 20vh auto 0;
  padding: 0 24px;
}
</style>
