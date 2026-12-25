import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        // Another port when 8090 is taken: `SHIPWAY_API=http://127.0.0.1:4511 npm run dev`.
        target: process.env.SHIPWAY_API ?? 'http://127.0.0.1:8090',
        ws: true,
      },
    },
  },
});
