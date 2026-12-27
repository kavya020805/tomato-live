import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** The API of `pnpm dev`, so the page uses the same addresses as production. */
const api = process.env['TOMATO_API'] ?? 'http://127.0.0.1:3000';
const proxy = Object.fromEntries(
  ['/api', '/docs', '/health', '/ready'].map((path) => [path, { target: api }]),
);

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  worker: { format: 'es' },
  build: {
    target: 'es2023',
    // The map library is one lazy chunk and is meant to be this large.
    chunkSizeWarningLimit: 1200,
    license: true,
  },
});
