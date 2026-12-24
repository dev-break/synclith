# Synclith

**Synclith caches reference data in the browser and keeps it in sync with the server.** Reference data is any
data that almost every screen needs and that rarely changes.

This is the package for the browser. It keeps the data in IndexedDB, shows it at once, checks with one small request whether it
is still current, and updates it when somebody changes it.

No dependencies, and no framework needed. It fills existing Pinia, Vuex, Redux and Zustand stores. For components, add
[`@synclith/vue`](https://www.npmjs.com/package/@synclith/vue) or
[`@synclith/react`](https://www.npmjs.com/package/@synclith/react).

On the server, use the package for [Python](https://pypi.org/project/synclith/), the one for
[Node.js](https://www.npmjs.com/package/@synclith/server), or anything else that speaks the
[protocol](https://github.com/dev-break/synclith/blob/main/docs/protocol.md).

```bash
npm install synclith
```

```ts
import { bindDatasets, createSynclith } from 'synclith';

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

// After sign-in, with the context key from your server
await reference.activate(contextKey);
const countries = await reference.load('countries');

// Or keep a store up to date
bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []),
});
```

- [Website and live demonstration](https://synclith.devbreak.dev)
- [Getting started](https://github.com/dev-break/synclith/blob/main/docs/getting-started.md)
- [Client guide](https://github.com/dev-break/synclith/blob/main/docs/client.md)
- [How consistency is guaranteed](https://github.com/dev-break/synclith/blob/main/docs/consistency.md)
- [Security, and the limits of browser storage](https://github.com/dev-break/synclith/blob/main/docs/security.md)

MIT license © 2026 DevBreak
