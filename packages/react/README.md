# @synclith/react

React hooks for [Synclith](https://synclith.devbreak.dev): reference data that is cached in the browser, shown at once, and
always in sync with the server.

```bash
npm install synclith @synclith/react
```

```tsx
import { createHooks } from '@synclith/react';
import { createSynclith } from 'synclith';

interface ReferenceData {
  countries: { code: string; name: string }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {} },
});

export const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(reference);
```

```tsx
import { useDataset } from './reference';

export function CountrySelect() {
  const { data: countries, isReady } = useDataset('countries', []);
  return (
    <select disabled={!isReady}>
      {countries.map(({ code, name }) => (
        <option key={code}>{name}</option>
      ))}
    </select>
  );
}
```

No provider is needed. React 18 and 19 are supported, with strict mode, concurrent rendering and rendering on a server.

The server can be written in [Python](https://pypi.org/project/synclith/) or
[Node.js](https://www.npmjs.com/package/@synclith/server).

- [Getting started](https://github.com/dev-break/synclith/blob/main/docs/getting-started.md#with-react)
- [Client guide](https://github.com/dev-break/synclith/blob/main/docs/client.md#react)
- [Example](https://github.com/dev-break/synclith/tree/main/examples)

MIT license © 2026 DevBreak
