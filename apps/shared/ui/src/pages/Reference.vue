<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef, watch } from 'vue';
import { ApiError, api } from '../api.js';
import { useApp } from '../app-state.js';
import { plural } from '../format.js';
import type { DatasetName, Item } from '../types.js';
import { DATASETS, DATASET_TITLES } from '../types.js';

type Row = Item & Record<string, unknown>;

const { gateway, session } = useApp();
const selected = ref<DatasetName>('tax-rates');
const list = useTemplateRef<HTMLUListElement>('list');
// On narrow screens the list scrolls sideways and the selection may be out of sight.
onMounted(() => {
  const current = list.value?.querySelector<HTMLElement>('[aria-current]');
  if (current) list.value!.scrollLeft = current.offsetLeft - 60;
});
const search = ref('');
const editing = ref<{ code: string; label: string; active: boolean; value: string } | null>(null);
const saving = ref(false);
const error = ref<string | null>(null);

const available = computed(() => new Set(session.value?.datasets));
const items = computed(() => gateway.data(selected.value).value as unknown as readonly Row[]);
const columns = computed(() =>
  Object.keys(items.value[0] ?? {}).filter((key) => !['code', 'label', 'active'].includes(key)),
);
/** The one number that can be edited, where a dataset has one. */
const numeric = computed(() =>
  selected.value === 'tax-rates'
    ? 'percent'
    : selected.value === 'approval-limits'
      ? 'limit'
      : null,
);
const canEdit = computed(() => session.value?.user.role !== 'auditor');
const visible = computed(() => {
  const text = search.value.trim().toLowerCase();
  return text
    ? items.value.filter(
        ({ code, label }) =>
          code.toLowerCase().includes(text) || label.toLowerCase().includes(text),
      )
    : items.value;
});
const heading = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);

watch(selected, () => {
  editing.value = null;
  error.value = null;
  search.value = '';
});
watch(available, (names) => {
  if (!names.has(selected.value)) selected.value = 'tax-rates';
});

function edit(item: Row) {
  error.value = null;
  editing.value = {
    code: item.code,
    label: item.label,
    active: item.active,
    value: numeric.value ? String(item[numeric.value]) : '',
  };
}

async function save() {
  const draft = editing.value;
  if (!draft || saving.value) return;
  // Number('') is 0, and what is not a number would be sent as null, which the server takes
  // for "leave it as it is": the editor would close as if the value had been saved.
  const value = draft.value.trim() === '' ? Number.NaN : Number(draft.value);
  if (numeric.value && !Number.isFinite(value)) {
    error.value = 'Enter a name and a valid number.';
    return;
  }
  saving.value = true;
  error.value = null;
  try {
    await api(`/reference-admin/${selected.value}/${encodeURIComponent(draft.code)}`, {
      method: 'PUT',
      body: {
        label: draft.label,
        active: draft.active,
        ...(numeric.value ? { [numeric.value]: value } : {}),
      },
    });
    editing.value = null;
    await gateway.edited();
  } catch (cause) {
    error.value =
      cause instanceof ApiError && cause.status === 422
        ? 'Enter a name and a valid number.'
        : (cause as Error).message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page-head"><h1>Reference data</h1></div>
  <div class="layout">
    <nav aria-label="Datasets">
      <ul ref="list">
        <li v-for="name in DATASETS" :key="name">
          <button
            type="button"
            :aria-current="name === selected ? 'true' : undefined"
            :disabled="!available.has(name)"
            @click="selected = name"
          >
            {{ DATASET_TITLES[name] }}
            <span class="muted">{{
              available.has(name) ? gateway.data(name).value.length : 'No access'
            }}</span>
          </button>
        </li>
      </ul>
    </nav>

    <section :aria-label="DATASET_TITLES[selected]">
      <div class="toolbar">
        <h2>{{ DATASET_TITLES[selected] }}</h2>
        <span class="muted">{{ plural(visible.length, 'entry', 'entries') }}</span>
        <input
          v-model="search"
          class="input"
          type="search"
          placeholder="Code or name"
          aria-label="Search entries"
        />
      </div>
      <p v-if="error" class="notice negative" role="alert">{{ error }}</p>
      <form class="table-frame" @submit.prevent="save">
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Code</th>
              <th scope="col">Name</th>
              <th
                v-for="column in columns"
                :key="column"
                scope="col"
                :class="{ number: column === numeric }"
              >
                {{ heading(column) }}
              </th>
              <th scope="col">Available</th>
              <th v-if="canEdit" scope="col"><span class="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in visible" :key="item.code">
              <template v-if="editing?.code === item.code">
                <td class="mono">{{ item.code }}</td>
                <td>
                  <input v-model="editing.label" class="input" aria-label="Name" maxlength="80" />
                </td>
                <td v-for="column in columns" :key="column" :class="{ number: column === numeric }">
                  <input
                    v-if="column === numeric"
                    v-model="editing.value"
                    class="input short"
                    inputmode="decimal"
                    :aria-label="heading(column)"
                  />
                  <template v-else>{{ item[column] }}</template>
                </td>
                <td><input v-model="editing.active" type="checkbox" aria-label="Available" /></td>
                <td class="row-actions">
                  <button class="button small primary" type="submit" :disabled="saving">
                    Save
                  </button>
                  <button class="button small" type="button" @click="editing = null">Cancel</button>
                </td>
              </template>
              <template v-else>
                <td class="mono">{{ item.code }}</td>
                <td>{{ item.label }}</td>
                <td v-for="column in columns" :key="column" :class="{ number: column === numeric }">
                  {{ item[column] }}
                </td>
                <td>{{ item.active ? 'Yes' : 'No' }}</td>
                <td v-if="canEdit" class="row-actions">
                  <button
                    class="button small"
                    type="button"
                    :aria-label="`Edit ${item.label}`"
                    @click="edit(item)"
                  >
                    Edit
                  </button>
                </td>
              </template>
            </tr>
            <tr v-if="visible.length === 0">
              <td :colspan="columns.length + 4" class="muted">No entry matches.</td>
            </tr>
          </tbody>
        </table>
      </form>
    </section>
  </div>
</template>

<style scoped>
.layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

nav button {
  display: flex;
  justify-content: space-between;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--radius);
  background: none;
  color: var(--ink);
  font: inherit;
  text-align: left;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

nav button:hover:not(:disabled) {
  background: #e9ebee;
}

nav button:disabled {
  color: var(--ink-3);
  cursor: default;
}

nav button[aria-current] {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 500;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.toolbar .input {
  width: 200px;
  margin-left: auto;
}

.notice {
  margin-bottom: 10px;
}

.table .input {
  height: 26px;
  min-width: 160px;
}

.table .short {
  min-width: 0;
  width: 90px;
  text-align: right;
}

.row-actions {
  text-align: right !important;
}

.row-actions .button + .button {
  margin-left: 6px;
}

@media (max-width: 860px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  nav ul {
    display: flex;
    position: relative;
    overflow-x: auto;
    margin: 0 -16px;
    padding: 0 16px 4px;
  }

  nav button {
    gap: 8px;
    white-space: nowrap;
  }

  .toolbar {
    flex-wrap: wrap;
  }

  .toolbar .input {
    width: 100%;
  }
}
</style>
