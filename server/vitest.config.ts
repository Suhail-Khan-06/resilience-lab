import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 60_000,
    // integration tests spawn real processes: run files one at a time for stable timing
    fileParallelism: false,
    pool: 'forks',
  },
});
