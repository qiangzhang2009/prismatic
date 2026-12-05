/// <reference types="vitest" />
import { defineConfig } from 'vite';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Only run this project's own tests. Without an explicit `include`, vitest
    // globs the whole workspace and picks up scratch directories such as
    // `newsnow-local/` (gitignored, not part of this project), whose failing
    // tests then break the suite.
    include: ['src/**/*.{test,spec}.{ts,tsx,js,jsx}'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/corpus/**',
      'newsnow-local/**',
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
