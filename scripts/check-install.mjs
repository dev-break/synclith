// Installs the packages as users get them, from tarballs into an empty project. Then it checks
// every declaration file with TypeScript, and loads every entry point.
//
//   npm run build:packages && node scripts/check-install.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NPM_PACKAGES } from './versions.mjs';

const root = resolve(import.meta.dirname, '..');
const project = mkdtempSync(join(tmpdir(), 'synclith-install-'));

const EXAMPLE = `
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createHooks } from '@synclith/react';
import { createSynclithServer } from '@synclith/server';
import { createFastifyPlugin } from '@synclith/server/fastify';
import { createFetchHandler } from '@synclith/server/fetch';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { attachWebSocket } from '@synclith/server/ws';
import { createComposables } from '@synclith/vue';
import fastify from 'fastify';
import pg from 'pg';
import { createSynclith } from 'synclith';
import { createComposables as createComposablesAsBefore } from 'synclith/vue';

const client = createSynclith<{ countries: string[] }>({
  baseUrl: 'http://localhost/api/synclith',
  datasets: { countries: {} },
});
for (const create of [createComposables, createComposablesAsBefore]) {
  const countries: string[] = create(client).useDataset('countries', []).data.value;
  if (countries.length > 0) throw new Error('Nobody is signed in');
}
const { useDataset } = createHooks(client);
export const useCountries = (): string[] => useDataset('countries', []).data;
client.destroy();

const identify = (user: { id: number }) => user.id;
const store = new SqliteVersionStore(new DatabaseSync(':memory:'));
store.createTables();
const sync = createSynclithServer({ store, identify }).dataset('countries', { access: (user) => user.id > 0, load: () => ['KZ'] });
void sync.transaction((tx) => tx.exec('SELECT 1'));

const pool = new pg.Pool();
const shared = createSynclithServer({ store: new PostgresVersionStore(pool), identify });
export const count = () =>
  shared.transaction(async (tx) => {
    // The transaction is a client of pg, with everything it can do.
    const { rows } = await tx.query<{ n: number }>('SELECT 1 AS n');
    return rows[0]!.n + tx.escapeIdentifier('a').length;
  });

const authenticate = () => ({ id: 1 });
createNodeHandler(sync, { authenticate });
createFetchHandler(sync, { basePath: '/api/synclith', authenticate });
export const attach = attachWebSocket;
const app = fastify();
// Its types need "@types/ws". Ours must not, so that is not installed.
await app.register(createRequire(import.meta.url)('@fastify/websocket'));
await app.register(createFastifyPlugin(sync, { authenticate }), { prefix: '/api/synclith' });
const { statusCode } = await app.inject('/api/synclith/manifest');
if (statusCode !== 200) throw new Error('The plugin for Fastify does not answer');
if (sync.datasets.length !== 1) throw new Error('The dataset is missing');
`;

function run(command, args, cwd = project) {
  const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (status === 0) return stdout;
  console.error(`${command} ${args.join(' ')}\n${stdout}${stderr}`);
  throw new Error('The packages do not work as installed');
}

try {
  const tarballs = NPM_PACKAGES.map((name) => {
    const directory = join(root, 'packages', name);
    // A list, or since npm 12 an object with the names of the packages as keys.
    const [packed] = Object.values(
      JSON.parse(run('npm', ['pack', '--json', '--pack-destination', project], directory)),
    );
    for (const needed of ['README.md', 'LICENSE', 'CHANGELOG.md']) {
      const file = packed.files.find(({ path }) => path === needed);
      if (!file || file.size < 500) throw new Error(`${packed.name} has no ${needed}`);
    }
    return `./${packed.filename}`;
  });
  const { devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  writeFileSync(join(project, 'package.json'), '{ "type": "module", "private": true }');
  writeFileSync(join(project, 'index.ts'), EXAMPLE);
  const tools = ['typescript', '@types/node'].map((name) => `${name}@${devDependencies[name]}`);
  run('npm', [
    ...['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline'],
    ...[...tarballs, ...tools, 'vue', 'react', '@types/react', 'ws', 'pg', '@types/pg'],
    ...['fastify', '@fastify/websocket'],
  ]);
  for (const [module, resolution] of [
    ['nodenext', 'nodenext'],
    ['esnext', 'bundler'],
  ]) {
    run('npx', [
      ...['tsc', '--noEmit', '--strict', '--noUncheckedIndexedAccess', '--target', 'es2022'],
      ...['--lib', 'es2023,dom,dom.iterable', '--types', 'node', '--skipLibCheck', 'false'],
      ...['--module', module, '--moduleResolution', resolution, 'index.ts'],
    ]);
  }
  run(process.execPath, ['index.ts']);
  console.log(`${tarballs.length} packages work when installed.`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
