<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import type { User } from '../../shared/api.js';
import { onSessionLost, resume, signIn, signOut } from '../../shared/api.js';
import OrderForm from './OrderForm.vue';
import SyncState from './SyncState.vue';
import TaxRates from './TaxRates.vue';
import { useDataset } from './synclith.js';

const user = ref<User | null>(null);
const problem = ref('');
const report = (reason: Error) => (problem.value = reason.message);
const { data: discounts, isReady: hasDiscounts } = useDataset('discounts', []);

resume().then(
  (found) => (user.value = found),
  () => undefined,
);
onScopeDispose(onSessionLost(() => (user.value = null)));

function enter(name: string) {
  problem.value = '';
  signIn(name).then((found) => (user.value = found), report);
}
function leave() {
  user.value = null;
  signOut().catch(report);
}
</script>

<template>
  <header>
    <h1>Synclith with Vue</h1>
    <template v-if="user">
      <SyncState />
      <button type="button" @click="leave">Sign out {{ user.name }}</button>
    </template>
  </header>
  <main v-if="user">
    <TaxRates :can-edit="user.role === 'manager'" />
    <OrderForm />
    <section v-if="hasDiscounts">
      <h2>Discounts</h2>
      <p v-for="{ name, percent } in discounts" :key="name" class="note">
        {{ name }}: {{ percent }}%
      </p>
    </section>
  </main>
  <main v-else>
    <section>
      <h2>Who are you?</h2>
      <p class="note">Alice may change tax rates and see discounts. Bob may not.</p>
      <p>
        <button v-for="name in ['alice', 'bob']" :key="name" type="button" @click="enter(name)">
          Sign in as {{ name }}
        </button>
      </p>
      <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
    </section>
  </main>
</template>
