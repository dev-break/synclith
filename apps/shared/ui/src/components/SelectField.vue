<script setup lang="ts" generic="T extends Item">
import type { Item } from '../types.js';
import Field from './Field.vue';

const model = defineModel<string>({ required: true });
defineProps<{
  label: string;
  items: readonly T[];
  hint?: string | undefined;
  error?: string | undefined;
  optional?: boolean;
  describe?: (item: T) => string;
}>();
</script>

<template>
  <Field v-slot="{ id, invalid, describedBy }" :label="label" :hint="hint" :error="error">
    <select
      :id="id"
      v-model="model"
      class="input"
      :aria-invalid="invalid"
      :aria-describedby="describedBy"
      :required="!optional"
    >
      <option value="" :disabled="!optional">{{ optional ? 'None' : 'Choose' }}</option>
      <option
        v-for="item in items"
        :key="item.code"
        :value="item.code"
        :disabled="!item.active && item.code !== model"
      >
        {{ describe ? describe(item) : item.label }}{{ item.active ? '' : ' (not available)' }}
      </option>
    </select>
  </Field>
</template>
