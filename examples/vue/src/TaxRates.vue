<script setup lang="ts">
import { ref } from 'vue';
import { changeTaxRate } from '../../shared/api.js';
import { useDataset } from './synclith.js';

defineProps<{ canEdit: boolean }>();

const { data: rates, isReady, error } = useDataset('tax-rates', []);
const problem = ref('');

/** Nothing has to be updated here. The commit on the server announces itself. */
async function change(code: string, event: Event) {
  const { value } = event.target as HTMLInputElement;
  // An empty field is not 0%. The old rate is still valid, and still on the left.
  if (value === '') return;
  problem.value = '';
  await changeTaxRate(code, Number(value)).catch((reason: Error) => {
    problem.value = reason.message;
  });
}
</script>

<template>
  <section>
    <h2>Tax rates</h2>
    <p v-if="!isReady" class="note">{{ error ? 'Not available right now.' : 'Loading …' }}</p>
    <table v-else>
      <tbody>
        <tr v-for="{ code, name, percent } in rates" :key="code">
          <th scope="row">{{ name }}</th>
          <td>{{ percent }}%</td>
          <td v-if="canEdit">
            <input
              type="number"
              min="0"
              max="100"
              :aria-label="`Percent for ${name}`"
              :value="percent"
              @change="change(code, $event)"
            />
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
  </section>
</template>
