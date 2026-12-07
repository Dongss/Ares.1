import { defineConfig } from 'vitest/config';

// Tests that call real agent CLIs. They cost money and need a logged-in CLI,
// so they are not part of `npm test`. Run with `npm run test:real`.
export default defineConfig({
  test: {
    include: ['test/real/**/*.test.ts'],
    // TMPDIR of the run is a directory of its own, removed once the run is over.
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 300_000,
  },
});
