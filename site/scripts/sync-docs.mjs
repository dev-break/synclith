// The English documentation lives in /docs, where it can also be read on GitHub. The site
// takes a copy at build time. Translations live here, in ru/docs and kk/docs.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const site = resolve(import.meta.dirname, '..');
const root = resolve(site, '..');
export const NOT_ON_SITE = new Set(['README.md', 'releasing.md', 'website.md']);

const target = join(site, 'docs');
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const name of readdirSync(join(root, 'docs'))) {
  if (name.endsWith('.md') && !NOT_ON_SITE.has(name)) {
    copyFileSync(join(root, 'docs', name), join(target, name));
  }
}

const assets = join(site, 'public');
mkdirSync(assets, { recursive: true });
for (const name of [
  'favicon.svg',
  'favicon.ico',
  'apple-touch-icon.png',
  'logo.svg',
  'logo-dark.svg',
  'mark-on-black.png',
  'social-preview.png',
]) {
  copyFileSync(join(root, 'brand', name), join(assets, name));
}
writeFileSync(
  join(assets, 'robots.txt'),
  'User-agent: *\nAllow: /\nSitemap: https://synclith.devbreak.dev/sitemap.xml\n',
);
