<script setup lang="ts">
import { version } from '../../../../../packages/client/package.json';
import { useApp } from '../app-state.js';

/** Where to get the library this demo is about. Both packages have the same version. */
const isOptimized = useApp().gateway.mode === 'optimized';
</script>

<template>
  <p class="packages">
    <span>{{
      isOptimized ? 'This demo runs on Synclith' : 'This is the version without Synclith'
    }}</span>
    <a href="https://www.npmjs.com/package/synclith"><b>npm</b> {{ version }}</a>
    <a href="https://pypi.org/project/synclith/"><b>PyPI</b> {{ version }}</a>
    <a href="https://github.com/dev-break/synclith"><b>GitHub</b></a>
  </p>
</template>

<style scoped>
.packages {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--ink-3);
  font-size: 13px;
}

span {
  margin-right: 4px;
}

a {
  padding: 2px 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--ink-2);
  text-decoration: none;
  font-variant-numeric: tabular-nums;
}

a:hover {
  border-color: var(--ink-3);
  color: var(--ink);
}

b {
  font-weight: 600;
}
</style>
