// Keeps the documentation honest: every TypeScript, React and Vue example is type-checked against
// the built packages, and every relative link has to lead somewhere.
//
//   node scripts/check-docs.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const files = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'conformance/README.md',
  'examples/README.md',
  'packages/client/README.md',
  'packages/react/README.md',
  'packages/server-node/README.md',
  'packages/server/README.md',
  'packages/vue/README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`),
];
const problems = [];

// -- Links -----------------------------------------------------------------------------------

const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
const withoutCode = (text) => text.replace(/^```[\s\S]*?^```/gm, '');
const anchorsOf = (path) =>
  new Set(
    [...withoutCode(readFileSync(path, 'utf8')).matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
      slug(match[1]),
    ),
  );

for (const file of files) {
  const text = withoutCode(readFileSync(join(root, file), 'utf8'));
  const targets = [
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]),
    ...[...text.matchAll(/(?:src|srcset|href)="([^"]+)"/g)].map((match) => match[1]),
  ];
  for (const target of targets) {
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [path, anchor] = target.split('#');
    const absolute = path ? join(root, dirname(file), path) : join(root, file);
    if (!existsSync(absolute)) problems.push(`${file}: ${target} does not exist`);
    else if (anchor && absolute.endsWith('.md') && !anchorsOf(absolute).has(anchor)) {
      problems.push(`${file}: ${target} has no such heading`);
    }
  }
}

// -- Examples ----------------------------------------------------------------------------------

/** What the examples take for granted in the surrounding application. */
const CONTEXT = `
interface ReferenceData {
  countries: { code: string; name: string }[];
  currencies: { code: string }[];
  departments: { id: number; name: string }[];
  'tax-rates': { code: string; percent: number }[];
}
declare const router: import('vue-router').Router;
declare const store: { commit(type: string, payload: unknown): void };
declare const auth: { accessToken: string };
declare const socket: WebSocket;
declare const form: Record<string, unknown>;
declare const contextKey: string;
declare const useTaxStore: () => { rates: { code: string; percent: number }[] };
declare const analytics: { timing(name: string, value: number): void; count(name: string): void };
declare const Sentry: { captureException(error: unknown): void };
declare const reduxStore: { dispatch(action: { type: string; payload: unknown }): void };
declare const zustandStore: { setState(state: object): void };
declare const render: (countries: { code: string }[]) => void;
`;
/** The same for examples of the server in Node.js. */
const SERVER_CONTEXT = `
import type { SynclithServer } from '@synclith/server';
import type { Express, NextFunction, Request, Response } from 'express';
import type { IncomingMessage, Server } from 'node:http';
import type { PoolClient, Pool } from 'pg';
interface User { id: number; orgId: number; role: string; canSeePrices: boolean }
declare const sync: SynclithServer<User, any, any>;
declare const user: User;
declare const app: Express;
declare const server: Server;
declare const pool: Pool;
declare const client: PoolClient;
declare const name: string;
declare const code: string;
declare const request: IncomingMessage;
declare const socket: import('ws').WebSocket;
declare const events: { labels(name: string): { inc(amount: number): void } };
declare const logger: { error(details: object, message: string): void };
declare const loadPriceLists: (orgId: number, role: string) => Promise<unknown>;
declare const userFromCookie: (cookie: string | undefined) => Promise<User | null>;
declare const userFromToken: (token: string | undefined) => Promise<User | null>;
declare const runNightlyImport: () => Promise<void>;
interface Transaction {
  country: { update(change: object): Promise<void> };
  $queryRawUnsafe(text: string, ...values: unknown[]): Promise<unknown[]>;
}
declare const prisma: { $transaction(work: (transaction: Transaction) => Promise<void>): Promise<void> };
`;
const isAboutNode = (file) => file.includes('server-node');

/** Names an example may use without importing them, and where they come from. */
const importsFor = (file, language) => {
  if (isAboutNode(file)) {
    return {
      createSynclithServer: '@synclith/server',
      createProtocolHandler: '@synclith/server',
      createNodeHandler: '@synclith/server/node',
      attachWebSocket: '@synclith/server/ws',
      PostgresVersionStore: '@synclith/server/postgres',
    };
  }
  const integration = language === 'tsx' ? './react' : './reference';
  return {
    createSynclith: 'synclith',
    bindDatasets: 'synclith',
    externalChannel: 'synclith',
    createComposables: '@synclith/vue',
    createHooks: '@synclith/react',
    computed: 'vue',
    defineStore: 'pinia',
    reference: './reference',
    useDataset: integration,
    useDatasetData: integration,
    useDatasets: integration,
    useSyncStatus: integration,
  };
};
const REFERENCE = `
import { createComposables } from '@synclith/vue';
import { createSynclith } from 'synclith';
${CONTEXT}
export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {}, currencies: {}, departments: {}, 'tax-rates': {} },
});
export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
`;
const REACT = `
import { createHooks } from '@synclith/react';
import { reference } from './reference';
export const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(reference);
`;

/** Without what the example declares or imports itself. */
function serverContextFor(code) {
  const isModule = /^(import|export) /m.test(code);
  const isDeclared = (symbol) => new RegExp(`(const|function) ${symbol}\\b`).test(code);
  const adapt = (line) => {
    const symbol = /^declare const (\w+)/.exec(line)?.[1];
    if (symbol) return isModule && isDeclared(symbol) ? '' : line;
    if (line.startsWith('interface User ')) return code.includes('interface User') ? '' : line;
    return line.startsWith('import type { IncomingMessage') &&
      code.includes('import type { IncomingMessage }')
      ? "import type { Server } from 'node:http';"
      : line;
  };
  return SERVER_CONTEXT.split('\n').map(adapt).join('\n');
}

// Inside of an application, so that its packages can be resolved.
const directory = join(root, 'apps/optimized/web/docs-check');
rmSync(directory, { recursive: true, force: true });
mkdirSync(directory);
writeFileSync(join(directory, 'reference.ts'), REFERENCE);
writeFileSync(join(directory, 'react.ts'), REACT);
let count = 0;
for (const file of files) {
  const text = readFileSync(join(root, file), 'utf8');
  for (const match of text.matchAll(/^```(tsx?|vue)\n([\s\S]*?)^```/gm)) {
    // In the guides, both integrations have a file "reference". Only one can be here.
    const code = match[1] === 'tsx' ? match[2].replace("'./reference'", "'./react'") : match[2];
    const language = match[1];
    const line = text.slice(0, match.index).split('\n').length;
    const name = `${file.replace(/\W+/g, '-')}-${line}`;
    count += 1;
    if (language === 'vue') {
      writeFileSync(join(directory, `${name}.vue`), code);
      continue;
    }
    const needed = Object.entries(importsFor(file, language)).filter(
      ([symbol]) =>
        new RegExp(`\\b${symbol}\\b`).test(code) &&
        !new RegExp(`import[^;]*\\b${symbol}\\b|(const|let) (\\{[^}]*\\b)?${symbol}\\b`).test(code),
    );
    const imports = needed.map(([symbol, source]) => `import { ${symbol} } from '${source}';`);
    // An example that creates a client without saying what the data looks like shows just
    // one dataset, so that is all there is.
    const declaration = code.includes('interface ReferenceData')
      ? ''
      : code.includes('createSynclith<ReferenceData>')
        ? 'interface ReferenceData { countries: { code: string; name: string }[] }\n'
        : undefined;
    const context = isAboutNode(file)
      ? serverContextFor(code)
      : declaration === undefined
        ? CONTEXT
        : CONTEXT.replace(/interface ReferenceData \{[\s\S]*?\n\}\n/, declaration);
    // Several fragments in one block may declare the same names, so each one gets a scope.
    const isFragment = !/^(import|export) /m.test(code);
    const body = isFragment ? `async function example() {\n${code}\n}\nvoid example;` : code;
    writeFileSync(
      join(directory, `${name}.${language}`),
      `${imports.join('\n')}\n${context}\n${body}\nexport {};\n`,
    );
  }
}
writeFileSync(
  join(directory, 'tsconfig.json'),
  JSON.stringify({
    extends: '../../../shared/tsconfig.web.json',
    compilerOptions: {
      noUnusedLocals: false,
      noUnusedParameters: false,
      noImplicitAny: false,
      jsx: 'react-jsx',
      types: ['vite/client', 'node'],
    },
    include: ['.'],
  }),
);
const check = spawnSync('npx', ['vue-tsc', '--noEmit', '-p', join(directory, 'tsconfig.json')], {
  cwd: root,
  encoding: 'utf8',
});
rmSync(directory, { recursive: true, force: true });
if (check.error) throw check.error;
if (check.status !== 0) problems.push(check.stdout.replace(/^npm notice.*\n/gm, ''));

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${files.length} documents and ${count} examples are fine.`);
