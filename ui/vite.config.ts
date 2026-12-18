import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.resolve(__dirname, '../cache');

interface ManifestEntry {
  persistentId: string;
  uniqueId: string;
  size: number;
  sha256: string;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function buildCacheManifest(dir: string): ManifestEntry[] {
  if (!fs.existsSync(dir)) return [];
  const entries: ManifestEntry[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.header')) continue;
    const persistentId = name.slice(0, -'.header'.length);
    const dataPath = path.join(dir, persistentId);
    const headerPath = path.join(dir, name);
    if (!fs.existsSync(dataPath)) continue;
    const stat = fs.statSync(dataPath);
    if (!stat.isFile()) continue;
    const uniqueId = fs.readFileSync(headerPath, 'utf8').trim();
    if (!uniqueId) continue;
    entries.push({
      persistentId,
      uniqueId,
      size: stat.size,
      sha256: sha256File(dataPath),
    });
  }
  return entries;
}

function securityAndIsolationHeaders(): Plugin {
  const applyHeaders = (
    _req: unknown,
    res: { setHeader: (name: string, value: string) => void },
    next: () => void
  ) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  };

  return {
    name: 'security-and-isolation-headers',
    configureServer(server) {
      server.middlewares.use(applyHeaders);
    },
    configurePreviewServer(server) {
      server.middlewares.use(applyHeaders);
    },
  };
}

function serveZkCache(): Plugin {
  let isBuild = false;
  let outDir = path.resolve(__dirname, 'dist');

  const middleware = (
    req: { url?: string; method?: string },
    res: {
      statusCode: number;
      setHeader: (name: string, value: string) => void;
      end: (body?: string) => void;
    },
    next: () => void
  ) => {
    const reqPath = (req.url ?? '').split('?')[0];
    if (!reqPath.startsWith('/zk-cache/')) return next();

    if (reqPath === '/zk-cache/manifest.json') {
      const manifest = JSON.stringify(buildCacheManifest(CACHE_DIR));
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(manifest);
      return;
    }

    const rawName = reqPath.slice('/zk-cache/'.length);
    const safeName = path.basename(decodeURIComponent(rawName));
    const filePath = path.join(CACHE_DIR, safeName);
    if (
      !safeName ||
      safeName.endsWith('.header') ||
      !filePath.startsWith(CACHE_DIR + path.sep) ||
      !fs.existsSync(filePath)
    ) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res as unknown as NodeJS.WritableStream);
  };

  return {
    name: 'serve-zk-cache',
    configResolved(config) {
      isBuild = config.command === 'build';
      outDir = path.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
    closeBundle() {
      if (!isBuild || !fs.existsSync(CACHE_DIR)) return;
      const manifest = buildCacheManifest(CACHE_DIR);
      const targetDir = path.join(outDir, 'zk-cache');
      fs.mkdirSync(targetDir, { recursive: true });
      for (const entry of manifest) {
        const src = path.join(CACHE_DIR, entry.persistentId);
        const dst = path.join(targetDir, entry.persistentId);
        const srcStat = fs.statSync(src);
        const needsCopy =
          !fs.existsSync(dst) ||
          fs.statSync(dst).size !== srcStat.size ||
          fs.statSync(dst).mtimeMs < srcStat.mtimeMs;
        if (needsCopy) {
          fs.copyFileSync(src, dst);
        }
      }
      fs.writeFileSync(
        path.join(targetDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), securityAndIsolationHeaders(), serveZkCache()],
  resolve: {
    alias: {
      o1js: path.resolve(__dirname, '../node_modules/o1js'),
    },
  },
  define: {
    global: 'globalThis',
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
  },
  preview: {
    host: '127.0.0.1',
    port: 5174,
  },
  worker: {
    format: 'es',
  },
});
