import type { ReferenceData } from '@halden/ui';
import { createSynclith } from 'synclith';
import { createComposables } from '@synclith/vue';
import { openSocket } from './lab-socket.js';

/** The complete client-side setup of Synclith in this application. */
export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  namespace: 'halden',
  datasets: {
    countries: {},
    currencies: {},
    customers: {},
    'customer-categories': {},
    departments: {},
    'cost-centers': {},
    'document-types': {},
    'transaction-statuses': {},
    'payment-methods': {},
    'payment-terms': {},
    'tax-rates': {},
    'expense-categories': {},
    'account-types': {},
    'chart-of-accounts': {},
    'approval-limits': {},
  },
  // Only needed so that the Performance Lab can cut the connection and count its bytes.
  channel: { create: openSocket },
});

export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
