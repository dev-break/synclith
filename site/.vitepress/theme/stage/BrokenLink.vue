<script setup lang="ts">
/** A plug pulled out of its socket. Sits between the halves while there is no connection. */
</script>

<template>
  <svg viewBox="0 0 64 36" aria-hidden="true">
    <path d="M1 18h10M11 9h6a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5h-6zM22 14h6M22 22h6" />
    <path d="M63 18H53M53 9h-6a5 5 0 0 0-5 5v8a5 5 0 0 0 5 5h6z" />
    <path class="sparks" d="M35 7V1M30 8l-3-4M40 8l3-4M35 29v6M30 28l-3 4M40 28l3 4" />
  </svg>
</template>

<style scoped>
svg {
  display: block;
  fill: none;
  stroke: currentcolor;
  stroke-width: 2.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
