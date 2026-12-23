import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const backend = process.env['BACKEND_URL'] ?? 'http://127.0.0.1:8102';

export default defineConfig({
  plugins: [vue()],
  publicDir: '../../shared/ui/public',
  build: { target: 'es2022' },
  server: {
    port: 5174,
    proxy: { '/api': { target: backend, ws: true } },
  },
});
