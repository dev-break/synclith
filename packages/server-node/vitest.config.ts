import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 10_000,
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // SonarQube looks for the files from the root of the repository.
      reporter: ['text', ['lcovonly', { projectRoot: '../..' }]],
    },
  },
});
