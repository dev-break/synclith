<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { api } from '../api.js';
import { useApp } from '../app-state.js';
import StatusText from '../components/StatusText.vue';
import { formatMoney, plural } from '../format.js';
import type { Invoice, Item } from '../types.js';

const { gateway, session } = useApp();
const customers = gateway.data('customers');
const categories = gateway.data('expense-categories');
const departments = gateway.data('departments');
const statuses = gateway.data('transaction-statuses');
const currencies = gateway.data('currencies');
const documentTypes = gateway.data('document-types');

const invoices = shallowRef<Invoice[] | null>(null);
const error = ref<string | null>(null);
const search = ref('');
const status = ref('');
const category = ref('');

const byCode = <T extends Item>(items: readonly T[]) =>
  new Map(items.map((item) => [item.code, item]));
const customerOf = computed(() => byCode(customers.value));
const categoryOf = computed(() => byCode(categories.value));
const departmentOf = computed(() => byCode(departments.value));
const statusOf = computed(() => byCode(statuses.value));
const typeOf = computed(() => byCode(documentTypes.value));
const currencyOf = computed(() => byCode(currencies.value));

const visible = computed(() => {
  const text = search.value.trim().toLowerCase();
  return (invoices.value ?? []).filter(
    (invoice) =>
      (!status.value || invoice.status === status.value) &&
      (!category.value || invoice.category === category.value) &&
      (!text ||
        invoice.number.toLowerCase().includes(text) ||
        (customerOf.value.get(invoice.customer)?.label ?? '').toLowerCase().includes(text)),
  );
});

async function load() {
  error.value = null;
  try {
    invoices.value = await api<Invoice[]>('/invoices');
  } catch (cause) {
    error.value = (cause as Error).message;
  }
}

onMounted(load);
</script>

<template>
  <div class="page-head">
    <h1>Invoices</h1>
    <RouterLink v-if="session?.user.role !== 'auditor'" to="/invoices/new" class="button primary">
      New invoice
    </RouterLink>
  </div>

  <form class="filters" role="search" @submit.prevent>
    <input
      v-model="search"
      class="input"
      type="search"
      placeholder="Number or customer"
      aria-label="Search by number or customer"
    />
    <select v-model="status" class="input" aria-label="Status">
      <option value="">All statuses</option>
      <option v-for="item in statuses" :key="item.code" :value="item.code">{{ item.label }}</option>
    </select>
    <select v-model="category" class="input" aria-label="Category">
      <option value="">All categories</option>
      <option v-for="item in categories" :key="item.code" :value="item.code">
        {{ item.label }}
      </option>
    </select>
    <span v-if="invoices" class="muted count" aria-live="polite">{{
      plural(visible.length, 'document')
    }}</span>
  </form>

  <p v-if="error" class="notice negative" role="alert">
    {{ error }} <button class="button small" type="button" @click="load">Try again</button>
  </p>
  <div v-else class="table-frame" :aria-busy="invoices === null">
    <table class="table">
      <thead>
        <tr>
          <th scope="col">Number</th>
          <th scope="col">Type</th>
          <th scope="col">Issued</th>
          <th scope="col">Customer</th>
          <th scope="col">Category</th>
          <th scope="col">Department</th>
          <th scope="col">Status</th>
          <th scope="col" class="number">Net</th>
          <th scope="col" class="number">Tax</th>
          <th scope="col" class="number">Total</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="invoice in visible" :key="invoice.number">
          <td>{{ invoice.number }}</td>
          <td>{{ typeOf.get(invoice.documentType)?.label }}</td>
          <td>{{ invoice.issuedOn }}</td>
          <td>{{ customerOf.get(invoice.customer)?.label }}</td>
          <td>{{ categoryOf.get(invoice.category)?.label }}</td>
          <td>{{ departmentOf.get(invoice.department)?.label ?? invoice.department }}</td>
          <td>
            <StatusText :tone="statusOf.get(invoice.status)?.tone ?? 'neutral'">
              {{ statusOf.get(invoice.status)?.label }}
            </StatusText>
          </td>
          <td class="number">
            {{ formatMoney(invoice.net, currencyOf.get(invoice.currency)?.decimals) }}
          </td>
          <td class="number muted">{{ invoice.taxPercent }}%</td>
          <td class="number">
            {{ formatMoney(invoice.total, currencyOf.get(invoice.currency)?.decimals) }}
            <span class="muted currency">{{ invoice.currency }}</span>
          </td>
        </tr>
        <tr v-if="invoices && visible.length === 0">
          <td colspan="10" class="muted">No document matches these filters.</td>
        </tr>
        <tr v-if="!invoices">
          <td colspan="10" class="muted">Loading invoices</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.filters {
  display: grid;
  grid-template-columns: minmax(180px, 280px) 190px 190px auto;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}

.count {
  justify-self: end;
}

.currency {
  display: inline-block;
  width: 30px;
  text-align: right;
}

@media (max-width: 860px) {
  .filters {
    grid-template-columns: 1fr 1fr;
  }

  .filters input,
  .count {
    grid-column: 1 / -1;
    justify-self: start;
  }
}
</style>
