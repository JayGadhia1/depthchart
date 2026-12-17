import { defineConfig } from 'vitest/config';

// Tests that need `pnpm build` to have run. Use: pnpm test:build
export default defineConfig({
  test: {
    include: ['test/build/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
