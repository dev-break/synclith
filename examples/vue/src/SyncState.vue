<script setup lang="ts">
import { computed } from 'vue';
import { useSyncStatus } from './synclith.js';

const status = useSyncStatus();
const label = computed(() => {
  if (status.value.connection !== 'connected') return 'No live updates';
  return status.value.confirmed ? 'Up to date' : 'Updating';
});
</script>

<template>
  <p class="note" role="status">{{ label }}</p>
</template>
