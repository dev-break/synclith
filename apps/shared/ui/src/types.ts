import type { ComputedRef, Ref } from 'vue';

export interface Item {
  code: string;
  label: string;
  active: boolean;
}

export interface ReferenceData {
  countries: (Item & { region: string })[];
  currencies: (Item & { symbol: string; decimals: number })[];
  customers: (Item & { country: string; currency: string; category: string })[];
  'customer-categories': (Item & { note: string })[];
  departments: (Item & { org: string })[];
  'cost-centers': (Item & { group: string })[];
  'document-types': (Item & { sign: number })[];
  'transaction-statuses': (Item & { tone: Tone })[];
  'payment-methods': Item[];
  'payment-terms': (Item & { days: number })[];
  'tax-rates': (Item & { percent: number })[];
  'expense-categories': (Item & { account: number })[];
  'account-types': (Item & { statement: string })[];
  'chart-of-accounts': (Item & { type: string })[];
  'approval-limits': (Item & { limit: number })[];
}

export type DatasetName = keyof ReferenceData;
export type Tone = 'neutral' | 'progress' | 'attention' | 'positive' | 'negative';

export const DATASET_TITLES: Readonly<Record<DatasetName, string>> = {
  countries: 'Countries',
  currencies: 'Currencies',
  customers: 'Customers',
  'customer-categories': 'Customer categories',
  departments: 'Departments',
  'cost-centers': 'Cost centers',
  'document-types': 'Document types',
  'transaction-statuses': 'Transaction statuses',
  'payment-methods': 'Payment methods',
  'payment-terms': 'Payment terms',
  'tax-rates': 'Tax rates',
  'expense-categories': 'Expense categories',
  'account-types': 'Account types',
  'chart-of-accounts': 'Chart of accounts',
  'approval-limits': 'Approval limits',
};

export const DATASETS = Object.keys(DATASET_TITLES) as DatasetName[];

export type Role = 'manager' | 'accountant' | 'auditor';

export const ROLE_TITLES: Readonly<Record<Role, string>> = {
  manager: 'Finance manager',
  accountant: 'Accountant',
  auditor: 'Auditor',
};

export interface SessionInfo {
  mode: 'baseline' | 'optimized';
  user: { id: string; name: string; role: Role; organization: string };
  /** Datasets this user may see. */
  datasets: DatasetName[];
  /** Cache context, sent by the Synclith backend only. */
  context?: string;
}

export interface Invoice {
  number: string;
  documentType: string;
  customer: string;
  category: string;
  department: string;
  costCenter: string | null;
  paymentMethod: string;
  paymentTerms: string;
  currency: string;
  issuedOn: string;
  net: string;
  taxCode: string;
  taxPercent: string;
  total: string;
  status: string;
  createdBy: string;
}

/** One line of the dataset table in the Performance Lab. */
export interface DatasetRow {
  name: DatasetName;
  state: 'waiting' | 'loading' | 'ready' | 'unavailable' | 'error';
  freshness: 'current' | 'unverified' | 'outdated' | 'unknown';
  entries: number | null;
  localVersion: string | null;
  serverVersion: string | null;
  source: string | null;
  updatedAt: number | null;
  error: string | null;
}

export interface SyncSummary {
  tone: Tone;
  label: string;
  detail: string;
}

/** Totals for the Performance Lab. `null` means that the mechanism does not exist here. */
export interface Counters {
  cacheHits: number | null;
  cacheMisses: number | null;
  updates: number;
  notifications: number | null;
  redundantNotifications: number | null;
  missedUpdates: number | null;
  adoptedFromTabs: number | null;
  reconnects: number | null;
  errors: number;
  connection: string | null;
  socketBytes: number | null;
}

/**
 * How the interface gets its reference data. Each application brings its own
 * implementation; everything else is shared.
 */
export interface ReferenceGateway {
  readonly mode: 'baseline' | 'optimized';
  /** Called after sign-in and on page load. Resolves when the interface can be used. */
  open(session: SessionInfo): Promise<void>;
  /** Called on sign-out. Clears everything visible before it returns. */
  close(): Promise<void>;
  data<K extends DatasetName>(name: K): ComputedRef<ReferenceData[K]>;
  readonly usable: ComputedRef<boolean>;
  /** The data is known to match the server. */
  readonly verified: ComputedRef<boolean>;
  readonly error: ComputedRef<string | null>;
  readonly summary: ComputedRef<SyncSummary>;
  readonly datasets: ComputedRef<DatasetRow[]>;
  counters(): Counters;
  refresh(): Promise<void>;
  clearCache(): Promise<void>;
  /** Called after this user has edited reference data. */
  edited(): Promise<void>;
  /** Sent along with critical operations. */
  versions(names: DatasetName[]): Record<string, string | null> | undefined;
  /** Refreshes what a rejected operation depended on. `false`: the error is something else. */
  recover(body: unknown): Promise<boolean>;
  /** Lets the Performance Lab interrupt the notification channel. */
  readonly channel: { readonly blocked: Ref<boolean>; block(): void; restore(): void } | null;
}
