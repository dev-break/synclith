<script setup lang="ts">
import type { Tone } from '../types.js';

defineProps<{ tone: Tone }>();
</script>

<template>
  <span class="status" :class="tone"><slot /></span>
</template>

<style scoped>
.status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  vertical-align: middle;
  color: var(--ink);
}

.status::before {
  content: '';
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ink-3);
}

.status.neutral::before {
  background: transparent;
  border: 1.5px solid var(--ink-3);
}

.status.progress::before {
  background: var(--accent);
}

.status.attention::before {
  background: #c98a1b;
}

.status.positive::before {
  background: #23925a;
}

.status.negative::before {
  background: #cf4337;
}
</style>
