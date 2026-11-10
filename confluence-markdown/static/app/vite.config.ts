import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './', // Forge serves Custom UI from a nested path
  plugins: [react()],
  build: { outDir: 'dist', chunkSizeWarningLimit: 900 },
  test: { environment: 'jsdom' },
});
