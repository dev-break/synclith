# Synclith

**Synclith caches reference data in the browser and keeps it in sync with the server.** Reference data means the lists that
almost every screen needs: countries, currencies, tax rates, statuses, categories.

This is the package for the browser. It keeps the lists in IndexedDB, shows them at once, checks with one small request whether
they are still current, and updates them when somebody changes them.

No dependencies. Works without a framework, with composables for Vue 3 and bindings for existing Pinia and Vuex stores.
It needs the [Python package](https://pypi.org/project/synclith/) or another server that speaks the
[protocol](https://github.com/dev-break/synclith/blob/main/docs/protocol.md).

```bash
npm install synclith
```

```ts
import { createSynclith } from 'synclith';
import { createComposables } from 'synclith/vue';

interface ReferenceData {
  countries: { code: string; name: string }[];
  'tax-rates': { code: string; percent: number }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: {
    countries: {},
    'tax-rates': { policy: 'verify-first' },
  },
});

export const { useDataset } = createComposables(reference);

// After sign-in, with the context key from your server
await reference.activate(contextKey);

// In a component
const { data: countries, isReady } = useDataset('countries', []);
```

- [Website and live demonstration](https://synclith.devbreak.dev)
- [Getting started](https://github.com/dev-break/synclith/blob/main/docs/getting-started.md)
- [Client guide](https://github.com/dev-break/synclith/blob/main/docs/client.md)
- [How consistency is guaranteed](https://github.com/dev-break/synclith/blob/main/docs/consistency.md)
- [Security, and the limits of browser storage](https://github.com/dev-break/synclith/blob/main/docs/security.md)

MIT license © 2026 DevBreak
