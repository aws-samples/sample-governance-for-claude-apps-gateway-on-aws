import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Local dev: the SPA talks to the local read-only API (api/ `npm run dev`) on :8787.
// In the deployed stack the same paths are served by API Gateway behind CloudFront.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, '../api/src/shared'),
      '@desktop': path.resolve(__dirname, '../cdk/lib/desktop-config.ts'),
    },
  },
  server: {
    port: 5180,
    // CONSOLE_API_PORT matches the API dev server's PORT when 8787 is taken.
    proxy: { '/api': { target: `http://127.0.0.1:${process.env.CONSOLE_API_PORT ?? 8787}`, changeOrigin: true } },
  },
  build: {
    outDir: 'dist', sourcemap: false,
    rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom', 'react-router-dom'], charts: ['recharts'], data: ['@tanstack/react-query', '@tanstack/react-table', '@tanstack/react-virtual'], motion: ['framer-motion', 'cmdk', 'lucide-react'] } } },
  },
});
