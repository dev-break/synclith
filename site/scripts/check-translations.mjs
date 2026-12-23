// Compares every translated page with its English source: same headings, links, code and
// tables. Also notices when a source has changed since the translation was last reviewed.
//
//   node site/scripts/check-translations.mjs            check
//   node site/scripts/check-translations.mjs --accept   record that translations are up to date
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const site = resolve(import.meta.dirname, '..');
const sources = resolve(site, '../docs');
const record = join(site, 'translations.json');
const NOT_ON_SITE = new Set(['README.md', 'releasing.md', 'website.md']);
const LANGUAGES = ['ru', 'kk'];

const slugify = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
/** Results of the benchmarks are generated, see benchmarks/report.mjs. */
const withoutResults = (text) =>
  text.replace(/<!-- results:start -->[\s\S]*?<!-- results:end -->/, '');
const blocksOf = (text) => [...text.matchAll(/^```(\w*)[^\n]*\n([\s\S]*?)^```/gm)];

function outline(text, translated) {
  const prose = text.replace(/^```[\s\S]*?^```/gm, '');
  const headings = [...prose.matchAll(/^(#{1,6}) (.+)$/gm)].map(([, level, title]) => {
    const id = /\{#([^}]+)\}\s*$/.exec(title)?.[1];
    return `${level} ${translated ? (id ?? `no id: ${title}`) : slugify(title.replace(/[`*]/g, ''))}`;
  });
  return {
    headings,
    links: [...prose.matchAll(/\]\(([^)\s]+)\)|<(https?:[^>]+)>/g)]
      .map(([, a, b]) => a ?? b)
      .sort(),
    tables: [...prose.matchAll(/^\|.*\|\s*$/gm)].map(([row]) => row.split(/(?<!\\)\|/).length),
    code: blocksOf(text).map(([, language, code]) =>
      // Labels of diagrams are translated, everything else has to be the same.
      language === 'mermaid' ? `mermaid, ${code.trim().split('\n').length} lines` : code,
    ),
  };
}

const problems = [];
const pages = readdirSync(sources).filter((name) => name.endsWith('.md') && !NOT_ON_SITE.has(name));
const hashes = Object.fromEntries(
  pages.map((name) => {
    // Formatting does not matter, words do.
    const words = withoutResults(readFileSync(join(sources, name), 'utf8')).replace(
      /[\s|-]+/g,
      ' ',
    );
    return [name, createHash('sha256').update(words).digest('hex').slice(0, 16)];
  }),
);

for (const language of LANGUAGES) {
  for (const name of pages) {
    const path = join(site, language, 'docs', name);
    const label = `${language}/${name}`;
    if (!existsSync(path)) {
      problems.push(`${label}: missing`);
      continue;
    }
    const original = outline(withoutResults(readFileSync(join(sources, name), 'utf8')), false);
    const translation = outline(withoutResults(readFileSync(path, 'utf8')), true);
    for (const part of ['headings', 'links', 'tables', 'code']) {
      const [a, b] = [original[part], translation[part]];
      const index = Array.from({ length: Math.max(a.length, b.length) }).findIndex(
        (_, i) => a[i] !== b[i],
      );
      if (index >= 0) {
        problems.push(
          `${label}: ${part} differ at ${index + 1}: ${JSON.stringify(a[index])?.slice(0, 90)} / ${JSON.stringify(b[index])?.slice(0, 90)}`,
        );
      }
    }
  }
}

if (process.argv.includes('--accept') && problems.length === 0) {
  writeFileSync(record, `${JSON.stringify(hashes, null, 2)}\n`);
} else {
  const accepted = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : {};
  for (const name of pages) {
    if (accepted[name] !== hashes[name]) {
      problems.push(
        `docs/${name} has changed. Update ${LANGUAGES.map((l) => `site/${l}/docs/${name}`).join(' and ')}, then run this script with --accept.`,
      );
    }
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${pages.length} pages match their source in ${LANGUAGES.length} languages.`);
