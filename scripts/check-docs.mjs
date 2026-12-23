// Keeps the documentation honest: every TypeScript and Vue example is type-checked against
// the built package, and every relative link has to lead somewhere.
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
  'packages/client/README.md',
  'packages/server/README.md',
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
`;
/** Names an example may use without importing them, and where they come from. */
const IMPORTS = {
  createSynclith: 'synclith',
  bindDatasets: 'synclith',
  externalChannel: 'synclith',
  createComposables: 'synclith/vue',
  computed: 'vue',
  defineStore: 'pinia',
  reference: './reference',
  useDataset: './reference',
  useDatasets: './reference',
  useSyncStatus: './reference',
};
const REFERENCE = `
import { createSynclith } from 'synclith';
import { createComposables } from 'synclith/vue';
${CONTEXT}
export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {}, currencies: {}, departments: {}, 'tax-rates': {} },
});
export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
`;

// Inside of an application, so that its packages can be resolved.
const directory = join(root, 'apps/optimized/web/docs-check');
rmSync(directory, { recursive: true, force: true });
mkdirSync(directory);
writeFileSync(join(directory, 'reference.ts'), REFERENCE);
let count = 0;
for (const file of files) {
  const text = readFileSync(join(root, file), 'utf8');
  for (const match of text.matchAll(/^```(ts|vue)\n([\s\S]*?)^```/gm)) {
    const [, language, code] = match;
    const line = text.slice(0, match.index).split('\n').length;
    const name = `${file.replace(/\W+/g, '-')}-${line}`;
    count += 1;
    if (language === 'vue') {
      writeFileSync(join(directory, `${name}.vue`), code);
      continue;
    }
    const needed = Object.entries(IMPORTS).filter(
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
    const context =
      declaration === undefined
        ? CONTEXT
        : CONTEXT.replace(/interface ReferenceData \{[\s\S]*?\n\}\n/, declaration);
    // Several fragments in one block may declare the same names, so each one gets a scope.
    const isFragment = !/^(import|export) /m.test(code);
    const body = isFragment ? `async function example() {\n${code}\n}\nvoid example;` : code;
    writeFileSync(
      join(directory, `${name}.ts`),
      `${imports.join('\n')}\n${context}\n${body}\nexport {};\n`,
    );
  }
}
writeFileSync(
  join(directory, 'tsconfig.json'),
  JSON.stringify({
    extends: '../../../shared/tsconfig.web.json',
    compilerOptions: { noUnusedLocals: false, noUnusedParameters: false, noImplicitAny: false },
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
