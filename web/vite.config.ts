import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

// Modes:
//   default  -> live build served by the Node backend (same origin, base "/")
//   static   -> GitHub Pages fallback: replays recorded experiments, relative base so it works under /<repo>/
export default defineConfig(({ mode }) => ({
  base: mode === 'static' ? './' : '/',
  publicDir: mode === 'static' ? 'public-static' : 'public',
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.resolve(here, '../server/src/shared'),
      '@server': path.resolve(here, '../server/src'),
    },
  },
  define: { __STATIC__: JSON.stringify(mode === 'static') },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8080', '/healthz': 'http://127.0.0.1:8080' } },
  build: { outDir: mode === 'static' ? 'dist-static' : 'dist', chunkSizeWarningLimit: 900 },
  test: { include: ['src/**/*.test.ts'] },
}));
