import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');

  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'local-static-html-rewrites',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url === '/' || req.url?.startsWith('/?')) {
              const homePath = path.resolve(__dirname, 'public', 'home.html');
              if (fs.existsSync(homePath)) {
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                return res.end(fs.readFileSync(homePath));
              }
            }
            if (
              req.url === '/vsl' ||
              req.url === '/vsl/' ||
              req.url?.startsWith('/vsl?') ||
              req.url?.startsWith('/vsl/?')
            ) {
              const vslPath = path.resolve(__dirname, 'public', 'vsl.html');
              if (fs.existsSync(vslPath)) {
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                return res.end(fs.readFileSync(vslPath));
              }
            }
            next();
          });
        },
      },
    ],
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
