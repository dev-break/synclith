import { readFileSync } from 'node:fs';
import { defineLoader } from 'vitepress';

/** Both packages always have the same version, see docs/releasing.md. */
export interface PackagesData {
  version: string;
}

declare const data: PackagesData;
export { data };

export default defineLoader({
  watch: ['../../../../packages/client/package.json'],
  load([file]): PackagesData {
    return { version: (JSON.parse(readFileSync(file!, 'utf8')) as PackagesData).version };
  },
});
