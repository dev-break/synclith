<script setup lang="ts">
/** The two halves of the logo: the original on the server and the copy in the browser. */
defineProps<{ apart: boolean }>();
</script>

<template>
  <svg class="sync-mark" :class="{ apart }" viewBox="14 28 228 200" aria-hidden="true">
    <path
      class="original"
      d="M120.04 37.2H235.01C236.68 37.2 237.03 37.88 236.08 39.24L215.82 68.03C209.17 77.49 200.01 89.55 188.31 89.55H136.15C122.76 89.55 110.25 99.69 104.26 109.31L86.74 137.41C81.09 146.47 78.4 152.16 69.01 152.16C54.35 152.16 42.95 134.99 42.95 114.52C42.95 77.12 80.9 37.2 120.04 37.2Z"
    />
    <path
      class="copy"
      d="M144.68 218.77H21.09C19.43 218.77 19.07 218.09 20.03 216.72L46.79 178.5C51.41 171.89 64.05 162.71 74.09 162.71H123.55C138.53 162.71 149.77 153.55 156.23 143.37L177.51 109.8C182.07 102.61 186.89 99.86 193.76 99.86C209.78 99.86 222.8 117.83 222.8 140.44C222.8 176.96 182.38 218.77 144.68 218.77Z"
    />
  </svg>
</template>

<style scoped>
.sync-mark {
  display: block;
  overflow: visible;
}

path {
  transition: transform 0.5s cubic-bezier(0.3, 1.4, 0.5, 1);
}

.original {
  fill: var(--sl-original);
}

.copy {
  fill: var(--sl-copy);
}

.apart .original {
  transform: translate(-16px, -20px);
}

.apart .copy {
  transform: translate(16px, 20px);
}
</style>
