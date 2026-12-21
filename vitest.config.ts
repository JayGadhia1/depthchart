import { defineConfig } from 'vitest/config';

// test/build/** needs `pnpm build` first; it runs through vitest.build.config.ts.
export default defineConfig({
  test: {
    // keeps every test away from the user's own config folder, where Depth Chart keeps its key
    setupFiles: ['test/setup.ts'],
    include: ['test/**/*.test.ts'],
    exclude: ['test/build/**', '**/node_modules/**'],
    testTimeout: 10_000,
  },
});
