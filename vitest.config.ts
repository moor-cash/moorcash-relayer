import { defineConfig } from 'vitest/config';

// The end-to-end test needs anvil, forge, the contracts' sources and the UNSAFE proving key; it runs with `test:e2e`
// (vitest.e2e.config.ts).
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**'],
  },
});
