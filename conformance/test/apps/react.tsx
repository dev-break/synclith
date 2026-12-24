import { createHooks } from '@synclith/react';
import { StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Mount } from './screen.js';
import { LINES, reader } from './screen.js';

export const mountReact: Mount = (client) => {
  const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(client);
  function Screen() {
    const countries = useDataset('countries', []);
    const values = {
      countries: countries.data,
      countriesState: countries.state,
      departments: useDatasetData('departments', []),
      limits: useDataset('limits').state,
      payroll: useDataset('payroll').state,
      currencies: useDatasetData('currencies', []),
      isReady: useDatasets(['countries', 'departments', 'payroll']).isReady,
      status: useSyncStatus(),
    };
    return Object.entries(LINES).map(([line, describe]) => (
      <p key={line} data-line={line}>
        {describe(values)}
      </p>
    ));
  }
  const container = document.body.appendChild(document.createElement('main'));
  const root = createRoot(container);
  flushSync(() =>
    root.render(
      <StrictMode>
        <Screen />
      </StrictMode>,
    ),
  );
  return {
    read: reader(container),
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
};
