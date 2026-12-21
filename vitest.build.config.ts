import { defineConfig } from 'vitest/config';

// Tests that need `pnpm build` to have run. Use: pnpm test:build
export default defineConfig({
  test: {
    // keeps every test away from the user's own config folder, where Depth Chart keeps its key
    setupFiles: ['test/setup.ts'],
    include: ['test/build/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
