<script setup lang="ts">
import { ref } from 'vue';
import { placeOrder } from '../../shared/api.js';
import { useDataset, useDatasets } from './synclith.js';

const { data: countries } = useDataset('countries', []);
const { data: rates } = useDataset('tax-rates', []);
const { isReady } = useDatasets(['countries', 'tax-rates']);
const country = ref('KZ');
const taxCode = ref('standard');
const net = ref(100);
const message = ref('');

async function submit() {
  message.value = '';
  try {
    const result = await placeOrder({
      country: country.value,
      net: net.value,
      taxCode: taxCode.value,
    });
    message.value =
      result.status === 'accepted'
        ? `Accepted. Total: ${result.total.toFixed(2)}`
        : 'The tax rate has changed in the meantime. Please check it and send the order again.';
  } catch (reason) {
    message.value = (reason as Error).message;
  }
}
</script>

<template>
  <section>
    <h2>Order</h2>
    <form @submit.prevent="submit">
      <label>
        Country
        <select v-model="country" :disabled="!isReady">
          <option v-for="{ code, name } in countries" :key="code" :value="code">{{ name }}</option>
        </select>
      </label>
      <label>
        Tax rate
        <select v-model="taxCode" :disabled="!isReady">
          <option v-for="{ code, name, percent } in rates" :key="code" :value="code">
            {{ name }}, {{ percent }}%
          </option>
        </select>
      </label>
      <label>
        Net amount
        <input v-model.number="net" type="number" min="1" required />
      </label>
      <button type="submit" class="primary" :disabled="!isReady">Place order</button>
      <p v-if="message" class="note" role="alert">{{ message }}</p>
    </form>
  </section>
</template>
