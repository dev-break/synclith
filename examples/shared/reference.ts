import { createSynclith } from 'synclith';

export interface ReferenceData {
  countries: { code: string; name: string }[];
  'tax-rates': { code: string; name: string; percent: number }[];
  discounts: { name: string; percent: number }[];
}

/** The same client for every framework. */
export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  namespace: 'examples',
  datasets: {
    countries: {},
    'tax-rates': {},
    // Confidential, so it is never written to the browser's storage.
    discounts: { persist: false },
  },
});
