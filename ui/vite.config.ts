import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function crossOriginIsolation(): Plugin {
  const applyHeaders = (
    _req: unknown,
    res: { setHeader: (name: string, value: string) => void },
    next: () => void
  ) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  };

  return {
    name: 'cross-origin-isolation',
    configureServer(server) {
      server.middlewares.use(applyHeaders);
    },
    configurePreviewServer(server) {
      server.middlewares.use(applyHeaders);
    },
  };
}

export default defineConfig({
  plugins: [react(), crossOriginIsolation()],
  resolve: {
    alias: {
      o1js: path.resolve(__dirname, '../node_modules/o1js'),
    },
  },
  define: {
    global: 'globalThis',
  },
  server: {
    port: 5174,
  },
  preview: {
    port: 5174,
  },
  worker: {
    format: 'es',
  },
});
