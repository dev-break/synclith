// Prints what CHANGELOG.md says about a version. This becomes the text of the GitHub release.
//
//   node scripts/release-notes.mjs 1.0.1
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const version = process.argv[2];
const changelog = readFileSync(resolve(import.meta.dirname, '../CHANGELOG.md'), 'utf8');
const section = changelog
  .split(/^## /m)
  .slice(1)
  .find((text) => text.split(/\s/, 1)[0] === version);
if (section && /unreleased/i.test(section.split('\n', 1)[0])) {
  console.error(`CHANGELOG.md has no date for version ${version} yet.`);
  process.exit(1);
}
const notes = section?.slice(section.indexOf('\n')).trim();
if (!notes) {
  console.error(`CHANGELOG.md says nothing about version ${version}.`);
  process.exit(1);
}
// GitHub shows line breaks inside a paragraph, so every paragraph has to be one line.
console.log(notes.replace(/(\S)\n {0,2}(?=[^\s\-#])/g, '$1 '));
