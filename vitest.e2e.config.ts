import { defineConfig } from 'vitest/config';

// Each relayed transaction is proved with snarkjs, several seconds each.
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.e2e.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
