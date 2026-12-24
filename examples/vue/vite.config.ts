import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [vue()],
  // `ws` lets the notifications through as well.
  server: { proxy: { '/api': { target: 'http://127.0.0.1:8000', ws: true } } },
});
