import { spawn } from 'node:child_process';
import path from 'node:path';
import { startAdminApiServer } from '../src/lib/admin-server-core.js';

async function main(): Promise<void> {
  const requestedApiPort = Number.parseInt(process.env.ADMIN_API_PORT ?? '4179', 10);
  const uiPort = Number.parseInt(process.env.ADMIN_UI_PORT ?? '5174', 10);

  const api = await startAdminApiServer(process.cwd(), requestedApiPort);
  console.log(`[admin] Localhost-only API server listening on http://127.0.0.1:${api.port}`);

  const viteEntry = path.resolve(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js');

  const vite = spawn(
    process.execPath,
    [viteEntry, '--mode', 'admin', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        ADMIN_API_PORT: String(api.port),
      },
    }
  );

  console.log(`[admin] Admin interface:  http://127.0.0.1:${uiPort}/admin.html`);
  console.log(`[admin] Public preview:   http://127.0.0.1:${uiPort}/`);

  const shutdown = async () => {
    vite.kill();
    await api.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  vite.on('exit', async (code) => {
    await api.close();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[admin] Failed to start local admin server:', err);
  process.exitCode = 1;
});
