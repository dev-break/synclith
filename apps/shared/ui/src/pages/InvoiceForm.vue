<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, api } from '../api.js';
import { useApp } from '../app-state.js';
import Field from '../components/Field.vue';
import SelectField from '../components/SelectField.vue';
import { formatMoney, formatNumber, invoiceAmounts } from '../format.js';
import { recorder } from '../recorder.js';
import type { DatasetName, Invoice } from '../types.js';

/** Everything the server relies on when it calculates and approves the document. */
const CRITICAL: DatasetName[] = ['tax-rates', 'expense-categories', 'approval-limits'];

const { gateway, session } = useApp();
const route = useRoute();
const router = useRouter();

const documentTypes = gateway.data('document-types');
const customers = gateway.data('customers');
const customerCategories = gateway.data('customer-categories');
const countries = gateway.data('countries');
const categories = gateway.data('expense-categories');
const departments = gateway.data('departments');
const costCenters = gateway.data('cost-centers');
const accounts = gateway.data('chart-of-accounts');
const paymentMethods = gateway.data('payment-methods');
const paymentTerms = gateway.data('payment-terms');
const currencies = gateway.data('currencies');
const taxRates = gateway.data('tax-rates');
const limits = gateway.data('approval-limits');

/** Today where the user is. `toISOString()` alone gives the date in UTC, a day off at night. */
function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

const form = reactive({
  documentType: 'INV',
  customer: '',
  category: '',
  department: '',
  costCenter: '',
  paymentMethod: 'SEPA',
  paymentTerms: 'D30',
  currency: 'EUR',
  issuedOn: today(),
  net: '',
  taxCode: 'STD',
});
// The Performance Lab has cut the notifications, so that this form keeps its outdated rate.
const staged = route.query['scenario'] === 'stale';
if (staged) {
  Object.assign(form, {
    customer: 'C1001',
    category: 'SOFT',
    department: departments.value[0]?.code ?? '',
    currency: 'NOK',
    net: '4800',
  });
}

const errors = ref<Record<string, string>>({});
const problem = ref<string | null>(null);
const changes = ref<string[] | null>(null);
const saving = ref(false);
const created = ref<Invoice | null>(null);

const customer = computed(() => customers.value.find(({ code }) => code === form.customer));
const customerHint = computed(() => {
  if (!customer.value) return undefined;
  const country = countries.value.find(({ code }) => code === customer.value!.country)?.label;
  const kind = customerCategories.value.find(({ code }) => code === customer.value!.category);
  return `${country}. ${kind?.label}, ${kind?.note.toLowerCase()}`;
});
const category = computed(() => categories.value.find(({ code }) => code === form.category));
const accountHint = computed(() => {
  const account = accounts.value.find(({ code }) => code === String(category.value?.account));
  return account ? `Posted to ${account.code} ${account.label}` : undefined;
});
const currency = computed(() => currencies.value.find(({ code }) => code === form.currency));
const tax = computed(() => taxRates.value.find(({ code }) => code === form.taxCode));
const limit = computed(() => limits.value[0]?.limit);
const amounts = computed(() =>
  invoiceAmounts(form.net, tax.value?.percent ?? 0, currency.value?.decimals ?? 2),
);
const due = computed(() => {
  const days = paymentTerms.value.find(({ code }) => code === form.paymentTerms)?.days;
  const issued = Date.parse(form.issuedOn);
  if (days === undefined || Number.isNaN(issued)) return 'n/a';
  return new Date(issued + days * 86_400_000).toISOString().slice(0, 10);
});
const money = (value: string) => `${formatMoney(value, currency.value?.decimals)} ${form.currency}`;

// Follows the selection, not the entry: new reference data brings new objects, and those must
// not put back a currency the user has changed.
watch(
  () => form.customer,
  () => {
    if (customer.value) form.currency = customer.value.currency;
  },
);

// Once the invoice exists, or the form is left, nothing has to be held back any more.
const reconnect = () => {
  if (staged) gateway.channel?.restore();
};
onUnmounted(reconnect);

/** What the user can see of the critical data, to explain afterwards what is different. */
const visibleTerms = () => ({
  tax: { name: tax.value?.label ?? 'Tax rate', value: `${tax.value?.percent}%` },
  category: {
    name: `Category ${category.value?.label ?? ''}`,
    value: category.value?.active ? 'available' : 'not available',
  },
  limit: { name: 'Your approval limit', value: formatNumber(limit.value ?? 0) },
});
type Terms = ReturnType<typeof visibleTerms>;

async function submit() {
  if (saving.value) return;
  saving.value = true;
  errors.value = {};
  problem.value = null;
  changes.value = null;
  const before = visibleTerms();
  try {
    created.value = await api<Invoice>('/invoices', {
      method: 'POST',
      body: {
        ...form,
        costCenter: form.costCenter || null,
        shownTaxPercent: tax.value?.percent ?? 0,
        versions: gateway.versions(CRITICAL) ?? {},
      },
    });
    reconnect();
  } catch (error) {
    await handle(error, before);
  } finally {
    saving.value = false;
  }
}

async function handle(error: unknown, before: Terms) {
  if (!(error instanceof ApiError)) throw error;
  if (error.status === 409) {
    recorder.note('step', 'The server refused outdated reference data');
    try {
      if (await gateway.recover(error.body)) {
        const after = visibleTerms();
        // Compared by what they are, not by their names: a name can change as well.
        changes.value = (Object.keys(after) as (keyof Terms)[])
          .filter((term) => before[term].value !== after[term].value)
          .map((term) => `${after[term].name}: ${before[term].value} is now ${after[term].value}.`);
        return;
      }
    } catch {
      problem.value = 'Reference data has changed and could not be refreshed. Try again shortly.';
      return;
    }
  }
  errors.value = error.fields;
  problem.value = error.message;
}

function another() {
  created.value = null;
  Object.assign(form, { customer: '', category: '', net: '' });
  void router.replace('/invoices/new');
}
</script>

<template>
  <div class="page-head"><h1>New invoice</h1></div>

  <p v-if="session?.user.role === 'auditor'" class="notice attention">
    Auditors can read documents but not create them.
  </p>

  <div v-else-if="created" class="notice positive done" role="status">
    <h2>{{ created.number }} was created</h2>
    <p>
      Total {{ formatMoney(created.total, currency?.decimals) }} {{ created.currency }} at
      {{ created.taxPercent }}% tax. It is waiting for approval.
    </p>
    <div class="actions">
      <RouterLink to="/invoices" class="button">Show invoices</RouterLink>
      <button class="button" type="button" @click="another">Create another</button>
    </div>
  </div>

  <form v-else class="layout" novalidate @submit.prevent="submit">
    <div class="panel fields">
      <fieldset>
        <legend>Document</legend>
        <SelectField
          v-model="form.documentType"
          label="Document type"
          :items="documentTypes"
          :error="errors['documentType']"
        />
        <Field v-slot="{ id }" label="Issue date">
          <input :id="id" v-model="form.issuedOn" class="input" type="date" required />
        </Field>
        <SelectField
          v-model="form.customer"
          label="Customer"
          :items="customers"
          :hint="customerHint"
          :error="errors['customer']"
          class="wide"
        />
      </fieldset>
      <fieldset>
        <legend>Allocation</legend>
        <SelectField
          v-model="form.category"
          label="Category"
          :items="categories"
          :hint="accountHint"
          :error="errors['category']"
        />
        <SelectField
          v-model="form.department"
          label="Department"
          :items="departments"
          :error="errors['department']"
        />
        <SelectField
          v-if="costCenters.length"
          v-model="form.costCenter"
          label="Cost center"
          :items="costCenters"
          :describe="(item) => `${item.code} ${item.label}`"
          :error="errors['costCenter']"
          optional
        />
      </fieldset>
      <fieldset>
        <legend>Amount and payment</legend>
        <Field
          v-slot="{ id, invalid, describedBy }"
          label="Net amount"
          :error="errors['net']"
          :hint="limit === undefined ? undefined : `Your approval limit is ${formatNumber(limit)}`"
        >
          <input
            :id="id"
            v-model="form.net"
            class="input"
            inputmode="decimal"
            autocomplete="off"
            :aria-invalid="invalid"
            :aria-describedby="describedBy"
          />
        </Field>
        <SelectField
          v-model="form.currency"
          label="Currency"
          :items="currencies"
          :describe="(item) => `${item.code} ${item.label}`"
          :error="errors['currency']"
        />
        <SelectField
          v-model="form.taxCode"
          label="Tax rate"
          :items="taxRates"
          :describe="(item) => `${item.label}, ${item.percent}%`"
          :error="errors['taxCode']"
        />
        <SelectField
          v-model="form.paymentMethod"
          label="Payment method"
          :items="paymentMethods"
          :error="errors['paymentMethod']"
        />
        <SelectField
          v-model="form.paymentTerms"
          label="Payment terms"
          :items="paymentTerms"
          :error="errors['paymentTerms']"
        />
      </fieldset>
    </div>

    <aside class="summary">
      <div class="panel totals">
        <h2>Summary</h2>
        <dl>
          <div>
            <dt>Net</dt>
            <dd>{{ money(amounts.net) }}</dd>
          </div>
          <div>
            <dt>Tax, {{ tax?.percent ?? 0 }}%</dt>
            <dd>{{ money(amounts.tax) }}</dd>
          </div>
          <div class="total">
            <dt>Total</dt>
            <dd>{{ money(amounts.total) }}</dd>
          </div>
          <div>
            <dt>Due</dt>
            <dd>{{ due }}</dd>
          </div>
        </dl>
        <button class="button primary" type="submit" :disabled="saving">
          {{ saving ? 'Creating' : changes ? 'Create with current data' : 'Create invoice' }}
        </button>
      </div>
      <div v-if="changes" class="notice attention" role="alert">
        <h2>Nothing was saved. The rules changed while you were typing.</h2>
        <ul>
          <li v-for="change in changes" :key="change">{{ change }}</li>
          <li v-if="changes.length === 0">Reference data has been refreshed.</li>
        </ul>
        <p>Check the new total, then create the invoice again.</p>
      </div>
      <p v-if="problem" class="notice negative" role="alert">{{ problem }}</p>
    </aside>
  </form>
</template>

<style scoped>
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 300px;
  gap: 16px;
  align-items: start;
  max-width: 1080px;
}

fieldset {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 16px;
  min-width: 0;
  margin: 0;
  padding: 16px;
  border: 0;
}

fieldset + fieldset {
  border-top: 1px solid var(--line);
}

legend {
  float: left;
  grid-column: 1 / -1;
  padding: 0;
  font-weight: 600;
}

.wide {
  grid-column: 1 / -1;
}

.summary {
  display: grid;
  gap: 12px;
  position: sticky;
  top: 16px;
}

.totals {
  display: grid;
  gap: 12px;
  padding: 16px;
}

dl {
  display: grid;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}

dl div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

dt {
  color: var(--ink-3);
}

.total {
  padding-top: 6px;
  border-top: 1px solid var(--line);
  font-weight: 600;
}

.total dt {
  color: inherit;
}

.notice {
  display: grid;
  gap: 6px;
}

.done {
  max-width: 520px;
}

.actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}

@media (max-width: 860px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .summary {
    position: static;
  }
}

@media (max-width: 480px) {
  fieldset {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
