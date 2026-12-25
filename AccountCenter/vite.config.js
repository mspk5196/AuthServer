import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 4003,
    proxy: {
      '/api': {
        target: process.env.VITE_ACCOUNT_CENTER_API_BASE_URL || 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
});
