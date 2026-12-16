import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import fs from 'node:fs';
import path from 'node:path';

const PUBLIC_DATA_FILES = ['site-data.json', 'history.json'] as const;

/**
 * Serves data/generated/{site-data,history}.json at /data/* during dev/preview
 * and copies them into dist/data/ during production build so Git never stores duplicates.
 */
function serveGeneratedDataPlugin(): Plugin {
  const generatedDir = path.resolve(__dirname, 'data/generated');

  const serveMiddleware = (
    req: { url?: string },
    res: { setHeader: (k: string, v: string) => void; end: (b: string | Buffer) => void; statusCode: number },
    next: () => void
  ) => {
    const cleanUrl = (req.url ?? '').split('?')[0] ?? '';
    const match = cleanUrl.match(/\/data\/(site-data\.json|history\.json)$/);
    if (!match) return next();
    const filePath = path.join(generatedDir, match[1]!);
    if (!fs.existsSync(filePath)) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `Generated data file ${match[1]} not found. Run pnpm fetch first.` }));
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(fs.readFileSync(filePath));
  };

  return {
    name: 'dg-hiscores-generated-data',
    configureServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    closeBundle() {
      const distDataDir = path.resolve(__dirname, 'dist/data');
      fs.mkdirSync(distDataDir, { recursive: true });
      for (const file of PUBLIC_DATA_FILES) {
        const src = path.join(generatedDir, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(distDataDir, file));
        }
      }
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const isBuild = command === 'build';
  const base = isBuild ? '/dg-hiscores/' : '/';

  return {
    base,
    plugins: [svelte(), serveGeneratedDataPlugin()],
    resolve: {
      alias: {
        '@lib': path.resolve(__dirname, 'src/lib'),
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      // Explicitly ONLY build index.html for production GitHub Pages.
      // admin.html is strictly local-only and excluded from production builds.
      rollupOptions: {
        input: {
          main: path.resolve(__dirname, 'index.html'),
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: false,
      proxy:
        mode === 'admin'
          ? {
              '/api/admin': {
                target: `http://127.0.0.1:${process.env.ADMIN_API_PORT || '4179'}`,
                changeOrigin: false,
              },
            }
          : undefined,
    },
  };
});
