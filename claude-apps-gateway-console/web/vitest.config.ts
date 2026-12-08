import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Test-only Vite config: same aliases as vite.config.ts (which stays untouched), jsdom environment,
// Testing Library setup in test/setup.ts. Run with `npm test` (vitest run) or `npm run test:watch`.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, '../api/src/shared'),
      '@desktop': path.resolve(__dirname, '../cdk/lib/desktop-config.ts'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    css: false,
    testTimeout: 15000,
  },
});
