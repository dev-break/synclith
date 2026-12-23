<script setup lang="ts">
import { useId } from 'vue';

defineProps<{ label: string; hint?: string | undefined; error?: string | undefined }>();
const id = useId();
</script>

<template>
  <div class="field">
    <label :for="id">{{ label }}</label>
    <slot
      :id="id"
      :invalid="error !== undefined"
      :described-by="error || hint ? `${id}-note` : undefined"
    />
    <p v-if="error || hint" :id="`${id}-note`" :class="error ? 'error' : 'muted'">
      {{ error ?? hint }}
    </p>
  </div>
</template>

<style scoped>
.field {
  display: grid;
  gap: 4px;
  align-content: start;
  min-width: 0;
}

label {
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-2);
}

p {
  font-size: 12.5px;
  line-height: 18px;
}

.error {
  color: var(--negative);
}
</style>
