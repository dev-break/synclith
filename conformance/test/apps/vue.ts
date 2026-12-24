import { createComposables } from '@synclith/vue';
import { createApp, defineComponent, h } from 'vue';
import type { Mount } from './screen.js';
import { LINES, reader } from './screen.js';

export const mountVue: Mount = (client) => {
  const { useDataset, useDatasets, useSyncStatus } = createComposables(client);
  const Screen = defineComponent(() => {
    const countries = useDataset('countries', []);
    const departments = useDataset('departments', []);
    const limits = useDataset('limits');
    const payroll = useDataset('payroll');
    const currencies = useDataset('currencies', []);
    const { isReady } = useDatasets(['countries', 'departments', 'payroll']);
    const status = useSyncStatus();
    return () => {
      const values = {
        countries: countries.data.value,
        countriesState: countries.state.value,
        departments: departments.data.value,
        limits: limits.state.value,
        payroll: payroll.state.value,
        currencies: currencies.data.value,
        isReady: isReady.value,
        status: status.value,
      };
      return Object.entries(LINES).map(([line, describe]) =>
        h('p', { 'data-line': line }, describe(values)),
      );
    };
  });
  const container = document.body.appendChild(document.createElement('main'));
  const app = createApp(Screen);
  app.mount(container);
  return {
    read: reader(container),
    unmount: () => {
      app.unmount();
      container.remove();
    },
  };
};
