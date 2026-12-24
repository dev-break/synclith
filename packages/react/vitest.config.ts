import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** A folder "node_modules" with another version of React, to test that one instead. */
const otherReact = process.env['SYNCLITH_REACT'];

export default defineConfig({
  resolve: {
    alias: [
      // The sources instead of the build. The tests share the simulated server of the core, and
      // its errors have to be instances of the same class.
      {
        find: 'synclith',
        replacement: fileURLToPath(new URL('../client/src/index.ts', import.meta.url)),
      },
      ...(otherReact ? [{ find: /^(react(-dom)?(\/.*)?)$/, replacement: `${otherReact}/$1` }] : []),
    ],
  },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    environment: 'happy-dom',
    testTimeout: 10_000,
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // SonarQube looks for the files from the root of the repository.
      reporter: ['text', ['lcovonly', { projectRoot: '../..' }]],
    },
  },
});
