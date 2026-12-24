# @synclith/vue

Vue 3 composables for [Synclith](https://synclith.devbreak.dev): reference data that is cached in the browser, shown at once,
and always in sync with the server.

```bash
npm install synclith @synclith/vue
```

```ts
import { createComposables } from '@synclith/vue';
import { createSynclith } from 'synclith';

interface ReferenceData {
  countries: { code: string; name: string }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {} },
});

export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
```

```vue
<script setup lang="ts">
import { useDataset } from './reference';

const { data: countries, isReady } = useDataset('countries', []);
</script>

<template>
  <select :disabled="!isReady">
    <option v-for="country in countries" :key="country.code">{{ country.name }}</option>
  </select>
</template>
```

No plugin is needed. The composables also work in Pinia stores and router guards. If you have used `synclith/vue` so far, this
is the same under a new name.

The server can be written in [Python](https://pypi.org/project/synclith/) or
[Node.js](https://www.npmjs.com/package/@synclith/server).

- [Getting started](https://github.com/dev-break/synclith/blob/main/docs/getting-started.md)
- [Client guide](https://github.com/dev-break/synclith/blob/main/docs/client.md#vue)
- [Example](https://github.com/dev-break/synclith/tree/main/examples)

MIT license © 2026 DevBreak
