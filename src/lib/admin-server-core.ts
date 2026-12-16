import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { validateCuration } from './engine/curation.js';
import { applySpreadsheetImport } from './engine/importer.js';
import { applyConfirmedRenames, recordCurationDiffEvents } from './engine/processor.js';
import { buildSiteData } from './engine/site-builder.js';
import { getDataPaths, loadStore, saveGeneratedStore, writeJsonAtomic } from './storage.js';
import type { Classification, CurationFile } from './types.js';

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB safety limit

function isAllowedLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const hostname = hostHeader.split(':')[0]?.toLowerCase() ?? '';
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function isAllowedLocalOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser / same-origin proxy requests
  try {
    const parsed = new URL(originHeader);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('Request payload exceeds maximum allowed size.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export interface AdminServerHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

/**
 * Create a strictly localhost-only HTTP API server for the local curation administration UI.
 * Only reads/writes the fixed project data files under `rootDir/data/{manual,generated}`.
 */
export function createAdminApiServer(rootDir: string): http.Server {
  const paths = getDataPaths(rootDir);

  return http.createServer(async (req, res) => {
    if (!isAllowedLocalHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden: admin server only accepts localhost requests.' });
      return;
    }

    if (req.method !== 'GET' && !isAllowedLocalOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'Forbidden: cross-origin write rejected.' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/admin/state') {
        const store = loadStore(paths);
        // Find accounts first observed in the latest sync to highlight newly discovered accounts
        const latestSyncTs =
          store.history.syncs.length > 0
            ? store.history.syncs[store.history.syncs.length - 1]!.timestamp
            : null;
        const newlyDiscoveredIds = latestSyncTs
          ? store.history.events
              .filter(
                (e): e is Extract<(typeof store.history.events)[number], { type: 'first_observed' }> =>
                  e.timestamp === latestSyncTs && e.type === 'first_observed'
              )
              .map((e) => e.accountId)
          : [];

        sendJson(res, 200, {
          curation: store.curation,
          registry: store.registry,
          suggestions: store.suggestions,
          latestRaw: store.latestRaw
            ? {
                fetchedAt: store.latestRaw.fetchedAt,
                source: store.latestRaw.source,
                trackedLimit: store.latestRaw.trackedLimit,
                totalOfficialEntries: store.latestRaw.totalOfficialEntries ?? null,
                entryCount: store.latestRaw.entries.length,
              }
            : null,
          newlyDiscoveredIds,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/validate') {
        const body = (await readJsonBody(req)) as { curation?: unknown };
        const store = loadStore(paths);
        const validation = validateCuration(body.curation, store.registry);
        sendJson(res, 200, validation);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/preview-import') {
        const body = (await readJsonBody(req)) as {
          rawText?: unknown;
          curation?: unknown;
          defaultClassification?: unknown;
          applyClassificationToAlts?: unknown;
        };
        if (typeof body.rawText !== 'string') {
          sendJson(res, 400, { error: 'rawText must be a string.' });
          return;
        }
        const store = loadStore(paths);
        const baseCuration =
          body.curation && validateCuration(body.curation, store.registry).valid
            ? (body.curation as CurationFile)
            : store.curation;

        const defaultClassification: Classification | null =
          body.defaultClassification === 'legit' ||
          body.defaultClassification === 'bought' ||
          body.defaultClassification === 'not_sure'
            ? body.defaultClassification
            : null;

        const result = applySpreadsheetImport({
          rawText: body.rawText,
          curation: baseCuration,
          registry: store.registry,
          defaultClassification,
          applyClassificationToAlts: body.applyClassificationToAlts !== false,
        });

        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/save') {
        const body = (await readJsonBody(req)) as { curation?: unknown };
        const store = loadStore(paths);
        const validation = validateCuration(body.curation, store.registry);
        if (!validation.valid) {
          sendJson(res, 400, {
            error: 'Validation failed; no files were modified.',
            validation,
          });
          return;
        }

        const nextCuration: CurationFile = {
          ...(body.curation as CurationFile),
          updatedAt: new Date().toISOString(),
        };

        const nextRegistry = structuredClone(store.registry);
        const nextHistory = structuredClone(store.history);

        const { appliedCount } = applyConfirmedRenames({
          registry: nextRegistry,
          history: nextHistory,
          curation: nextCuration,
        });

        const diffEvents = recordCurationDiffEvents({
          registry: nextRegistry,
          history: nextHistory,
          curation: nextCuration,
        });

        // Write manual curation atomically ONLY to data/manual/curation.json
        writeJsonAtomic(paths.curationPath, nextCuration, true);

        // Filter resolved rename suggestions
        const confirmedIds = new Set(nextCuration.confirmedRenames.map((r) => r.accountId));
        const rejectedPairs = new Set(
          nextCuration.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`)
        );
        const nextSuggestions = {
          ...store.suggestions,
          suggestions: store.suggestions.suggestions.filter(
            (s) =>
              !confirmedIds.has(s.fromAccountId) &&
              !rejectedPairs.has(`${s.fromAccountId}::${s.toAccountId}`) &&
              !nextRegistry.accounts[s.toAccountId]?.mergedInto
          ),
        };

        if (store.latestRaw) {
          const siteData = buildSiteData({
            latestSnapshot: store.latestRaw,
            registry: nextRegistry,
            history: nextHistory,
            curation: nextCuration,
          });
          saveGeneratedStore(paths, {
            latestRaw: store.latestRaw,
            registry: nextRegistry,
            history: nextHistory,
            suggestions: nextSuggestions,
            siteData,
          });
        }

        sendJson(res, 200, {
          ok: true,
          renamesApplied: appliedCount,
          historyEventsLogged: diffEvents.length,
          curation: nextCuration,
          registry: nextRegistry,
          suggestions: nextSuggestions,
          validation,
        });
        return;
      }

      sendJson(res, 404, { error: `Unknown admin endpoint: ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: msg });
    }
  });
}

export async function startAdminApiServer(
  rootDir: string,
  port = 4179
): Promise<AdminServerHandle> {
  const server = createAdminApiServer(rootDir);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Strictly bind to loopback 127.0.0.1 only!
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}
