// Publishes the packages on npm that are not there yet, and waits until everybody can install
// them. Can be repeated after a failure.
//
//   node scripts/publish.mjs [--dry-run] [--provenance=false]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { NPM_PACKAGES } from './versions.mjs';

const root = resolve(import.meta.dirname, '..');
const options = process.argv.slice(2);
const isRehearsal = options.includes('--dry-run');
const isSigned = !options.includes('--provenance=false');
/** npm examines what it gets, which has taken ten minutes for a new package. */
const PATIENCE_MS = 30 * 60_000;

/** The npm that belongs to this Node.js, whatever else is installed. */
const npmPath = join(dirname(process.execPath), 'npm');
const npm = (args, stdio, cwd = root) => spawnSync(npmPath, args, { cwd, encoding: 'utf8', stdio });
/** Asks the registry, and neither the workspace nor the cache. */
const ask = (...args) => npm([...args, '--prefer-online'], 'pipe', tmpdir());

const packages = NPM_PACKAGES.map((directory) => {
  const path = join(root, 'packages', directory);
  return { path, ...JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) };
});

// A version on npm can never be replaced, so everything is checked before the first one goes out.
const problems = packages.flatMap(({ path, name, exports }) =>
  Object.values(exports)
    .flatMap((entry) => (typeof entry === 'string' ? [entry] : Object.values(entry)))
    .filter((file) => !existsSync(join(path, file)))
    .map((file) => `${name} has no ${file}. Run "npm run build:packages" first.`),
);
const notes = spawnSync(process.execPath, ['scripts/release-notes.mjs', packages[0].version], {
  cwd: root,
  encoding: 'utf8',
});
if (notes.status !== 0) problems.push(notes.stderr.trim());
if (problems.length > 0) {
  console.error(problems.join('\n'));
  if (!isRehearsal) process.exit(1);
}

/** Runs a command that may ask questions, and still remembers what it complains about. */
function runVisibly(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(npmPath, args, { cwd: root, stdio: ['inherit', 'inherit', 'pipe'] });
    let complaints = '';
    child.stderr.on('data', (chunk) => {
      complaints += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, complaints }));
  });
}

async function publish({ name, version }) {
  const found = ask('view', `${name}@${version}`, 'version');
  if (found.status === 0 && found.stdout.trim() === version) {
    console.log(`${name}@${version} is published already.`);
    return;
  }
  if (found.error) throw found.error;
  // "Not found" is what we hope for. With any other problem, publishing would fail as well.
  if (found.status !== 0 && !found.stderr.includes('E404')) {
    console.error(found.stderr);
    process.exit(1);
  }
  // A version such as 2.0.0-beta.1 must not become what "npm install" chooses.
  const tag = version.includes('-') ? ['--tag', 'next'] : [];
  const { status, complaints } = await runVisibly(['publish', '-w', name, ...tag, ...options]);
  if (status === 0) return;
  // An earlier run has got it that far. npm does not show a version while it examines it.
  if (/cannot publish over .*previously (staged|published)/i.test(complaints)) {
    console.log(`${name}@${version} has been handed over already.`);
    return;
  }
  process.exit(status ?? 1);
}

/** What keeps a package from being installed, or `null`. */
function problemOf({ name, version }) {
  // The version is listed before its file can be downloaded.
  const download = ask('pack', `${name}@${version}`, '--dry-run');
  if (download.status !== 0) {
    const code = /npm error code (\w+)/.exec(download.stderr)?.[1] ?? 'no reason given';
    return { text: `cannot be downloaded yet (${code})`, details: download.stderr };
  }
  if (!isSigned) return null;
  const predicate = 'dist.attestations.provenance.predicateType';
  const { stdout, stderr } = ask('view', `${name}@${version}`, predicate);
  if (stdout.includes('slsa.dev/provenance')) return null;
  return {
    text: 'has no signed provenance',
    details: `${stderr}Only the workflow can sign. What was published by hand stays as it is.`,
  };
}

async function untilInstallable(item) {
  const label = `${item.name}@${item.version}`;
  const deadline = Date.now() + PATIENCE_MS;
  for (let last; ; await wait(10_000)) {
    const problem = problemOf(item);
    if (problem === null) break;
    if (Date.now() > deadline) {
      console.error(`${problem.details}\n${label} ${problem.text}.`);
      console.error('Start again later. If npm holds it for hours, only its support can help.');
      process.exit(1);
    }
    if (problem.text !== last) console.log(`${label} ${problem.text}, waiting.`);
    last = problem.text;
  }
  console.log(`${label} can be installed.`);
}

// The others need the first one, so nobody should get them before it.
const [core, ...others] = packages;
await publish(core);
if (!isRehearsal) await untilInstallable(core);
for (const item of others) await publish(item);
if (!isRehearsal) for (const item of others) await untilInstallable(item);
