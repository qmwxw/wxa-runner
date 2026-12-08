import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: dirname,
  plugins: [vue()],
  resolve: { alias: { '@shared': path.resolve(dirname, '../src/shared') } },
  build: {
    outDir: path.resolve(dirname, '../dist/web'),
    emptyOutDir: false,
    sourcemap: false
  },
  server: {
    port: 3301,
    proxy: { '/api': 'http://127.0.0.1:3300' }
  }
});