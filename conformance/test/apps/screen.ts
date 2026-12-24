import type { DatasetState, SyncStatus, SynclithClient } from 'synclith';

export interface Data {
  countries: string[];
  departments: string[];
  limits: { role: string; limit: number };
  payroll: string[];
  currencies: string[];
}

/** What a component has got from its framework's integration. */
export interface Values {
  countries: readonly string[];
  countriesState: DatasetState;
  departments: readonly string[];
  limits: DatasetState<Data['limits']>;
  payroll: DatasetState<string[]>;
  currencies: readonly string[];
  isReady: boolean;
  status: SyncStatus;
}

/** What is on the screen. The same for every framework, so that the same tests can read it. */
export const LINES = {
  countries: ({ countries }) => countries.join(', ') || 'none',
  'countries-state': ({ countriesState: { status, freshness } }) => `${status}, ${freshness}`,
  'countries-error': ({ countriesState: { error } }) => error?.code ?? 'none',
  departments: ({ departments }) => departments.join(', ') || 'none',
  limits: ({ limits }) =>
    limits.data ? `${limits.data.limit} for a ${limits.data.role}` : limits.status,
  payroll: ({ payroll }) => payroll.data?.join(', ') ?? payroll.status,
  currencies: ({ currencies }) => currencies.join(', ') || 'none',
  ready: ({ isReady }) => String(isReady),
  connection: ({ status }) => status.connection,
  session: ({ status }) =>
    status.context === null ? 'closed' : status.suspended ? 'suspended' : 'open',
  confirmed: ({ status }) => String(status.confirmed),
} satisfies Record<string, (values: Values) => string>;
export type Line = keyof typeof LINES;

export interface App {
  read(line: Line): string;
  unmount(): void;
}

/** Shows the application in the document. */
export type Mount = (client: SynclithClient<Data>) => App;

export const reader =
  (container: Element) =>
  (line: Line): string =>
    container.querySelector(`[data-line="${line}"]`)?.textContent ?? 'missing';
