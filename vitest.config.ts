import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['.raw-data/**', 'node_modules/**', 'dist/**'],
  },
});
