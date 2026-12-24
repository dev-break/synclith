// Every package has the same version, and carries a copy of the license and the changelog.
//
//   node scripts/versions.mjs            check
//   node scripts/versions.mjs 1.2.0      set, then update CHANGELOG.md and run "npm install"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
/** Published on npm, in this order: the others need the first one. */
export const NPM_PACKAGES = ['client', 'vue', 'react', 'server-node'];
const PYTHON = [
  ['packages/server/pyproject.toml', /^version = "(.+)"$/m],
  ['packages/server/src/synclith/__init__.py', /^__version__ = "(.+)"$/m],
];
const COPIES = ['CHANGELOG.md', 'LICENSE'];

const read = (path) => readFileSync(join(root, path), 'utf8');
const manifestOf = (name) => `packages/${name}/package.json`;

function set(version) {
  for (const name of NPM_PACKAGES) {
    const manifest = JSON.parse(read(manifestOf(name)));
    manifest.version = version;
    if (manifest.peerDependencies?.synclith) manifest.peerDependencies.synclith = `^${version}`;
    writeFileSync(join(root, manifestOf(name)), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  for (const [path, pattern] of PYTHON) {
    const text = read(path).replace(pattern, (line, old) => line.replace(old, version));
    writeFileSync(join(root, path), text);
  }
  for (const name of [...NPM_PACKAGES, 'server']) {
    for (const file of COPIES)
      copyFileSync(join(root, file), join(root, `packages/${name}/${file}`));
  }
}

function check() {
  const { version } = JSON.parse(read(manifestOf('client')));
  const problems = [];
  const expect = (path, found, wanted = version) => {
    if (found !== wanted) problems.push(`${path}: ${found} instead of ${wanted}`);
  };
  for (const name of NPM_PACKAGES) {
    const manifest = JSON.parse(read(manifestOf(name)));
    expect(manifestOf(name), manifest.version);
    if (name === 'vue' || name === 'react') {
      expect(`${manifestOf(name)}, synclith`, manifest.peerDependencies.synclith, `^${version}`);
    }
  }
  for (const [path, pattern] of PYTHON) expect(path, pattern.exec(read(path))?.[1]);
  for (const name of [...NPM_PACKAGES, 'server']) {
    for (const file of COPIES) {
      const path = `packages/${name}/${file}`;
      if (!existsSync(join(root, path)) || read(path) !== read(file)) {
        problems.push(`${path} is not a copy of ${file}`);
      }
    }
  }
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`Every package is at ${version}.`);
}

if (process.argv[1] === import.meta.filename) {
  const version = process.argv[2];
  if (version && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
    console.error(`"${version}" is not a version`);
    process.exit(1);
  }
  if (version) set(version);
  check();
}
