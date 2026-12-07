import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'web/src/**/*.test.ts'],
    exclude: ['test/real/**'],
    // TMPDIR of the run is a directory of its own, removed once the run is over.
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 30_000,
  },
});
