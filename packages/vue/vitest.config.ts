import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // The sources instead of the build. The tests share the simulated server of the core, and
      // its errors have to be instances of the same class.
      synclith: fileURLToPath(new URL('../client/src/index.ts', import.meta.url)),
    },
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
