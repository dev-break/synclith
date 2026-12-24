// Publishes the packages on npm that are not there yet, and waits until everybody can install
// them. Can be repeated after a failure.
//
//   node scripts/publish.mjs [--dry-run] [--provenance=false]
import { spawnSync } from 'node:child_process';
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

const published = new Set();
for (const { name, version } of packages) {
  const found = ask('view', `${name}@${version}`, 'version');
  if (found.status === 0 && found.stdout.trim() === version) {
    console.log(`${name}@${version} is published already.`);
    continue;
  }
  if (found.error) throw found.error;
  // "Not found" is what we hope for. With any other problem, publishing would fail as well.
  if (found.status !== 0 && !found.stderr.includes('E404')) {
    console.error(found.stderr);
    process.exit(1);
  }
  // A version such as 2.0.0-beta.1 must not become what "npm install" chooses.
  const tag = version.includes('-') ? ['--tag', 'next'] : [];
  const { status } = npm(['publish', '-w', name, ...tag, ...options], 'inherit');
  if (status !== 0) process.exit(status ?? 1);
  published.add(name);
}
if (isRehearsal) process.exit();

/** What keeps a package from being installed, or `null`. */
function problemOf(name, version) {
  // The version is listed before its file can be downloaded.
  if (ask('pack', `${name}@${version}`, '--dry-run').status !== 0)
    return 'cannot be downloaded yet';
  if (!isSigned || !published.has(name)) return null;
  const { stdout } = ask(
    'view',
    `${name}@${version}`,
    'dist.attestations.provenance.predicateType',
  );
  return stdout.includes('slsa.dev/provenance') ? null : 'has no signed provenance';
}

const deadline = Date.now() + PATIENCE_MS;
for (const { name, version } of packages) {
  for (let last = null; ; await wait(10_000)) {
    const problem = problemOf(name, version);
    if (problem === null) break;
    if (Date.now() > deadline) {
      console.error(
        `${name}@${version} ${problem}. It is published, so do not change the version.`,
      );
      process.exit(1);
    }
    if (problem !== last) console.log(`${name}@${version} ${problem}, waiting.`);
    last = problem;
  }
  console.log(`${name}@${version} can be installed.`);
}
