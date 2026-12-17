import { defineConfig } from 'vitest/config';

// test/build/** needs `pnpm build` first; it runs through vitest.build.config.ts.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/build/**', '**/node_modules/**'],
    testTimeout: 10_000,
  },
});
