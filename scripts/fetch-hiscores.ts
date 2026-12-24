import { fetchOfficialSnapshot } from '../src/lib/acquisition/fetcher.js';
import { processSnapshot } from '../src/lib/engine/processor.js';
import { buildSiteData } from '../src/lib/engine/site-builder.js';
import { getDataPaths, loadStore, saveGeneratedStore } from '../src/lib/storage.js';
import type { FetchSource } from '../src/lib/types.js';

interface CliOptions {
  limit: number;
  source: FetchSource;
  delayMs: number;
  apiPageSize: number;
  dryRun: boolean;
  forceTimestamp: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    limit: 1000,
    source: 'api',
    delayMs: 1000,
    apiPageSize: 100,
    dryRun: false,
    forceTimestamp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force-timestamp') {
      opts.forceTimestamp = true;
    } else if (arg.startsWith('--limit=')) {
      opts.limit = Number.parseInt(arg.slice('--limit='.length), 10);
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--source=')) {
      const val = arg.slice('--source='.length);
      if (val !== 'api' && val !== 'html') throw new Error(`Invalid --source: ${val}`);
      opts.source = val;
    } else if (arg === '--source' && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== 'api' && val !== 'html') throw new Error(`Invalid --source: ${val}`);
      opts.source = val;
    } else if (arg.startsWith('--delay=')) {
      opts.delayMs = Number.parseInt(arg.slice('--delay='.length), 10);
    } else if (arg === '--delay' && argv[i + 1]) {
      opts.delayMs = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--page-size=')) {
      opts.apiPageSize = Number.parseInt(arg.slice('--page-size='.length), 10);
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: pnpm run fetch -- [options]

Options:
  --limit <N>          Number of top accounts to fetch (default: 1000)
  --source <api|html>  Data source: 'api' (Jagex JSON API, default) or 'html' (Cheerio SSR)
  --delay <ms>         Delay between sequential requests in ms (default: 1000)
  --page-size <N>      API page size up to 100 (default: 100)
  --dry-run            Fetch and validate without writing any data files
  --force-timestamp    Update site-data sync timestamp even if rankings did not change
`);
      process.exit(0);
    }
  }

  if (!Number.isInteger(opts.limit) || opts.limit <= 0) {
    throw new Error(`--limit must be a positive integer, got ${opts.limit}`);
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const paths = getDataPaths();

  console.log(
    `[fetch] Starting RuneScape 3 Solo Dungeoneering hiscores acquisition (source=${opts.source}, limit=${opts.limit}, delay=${opts.delayMs}ms, dryRun=${opts.dryRun})`
  );

  const { snapshot, duplicatesRemoved, pagesFetched } = await fetchOfficialSnapshot({
    limit: opts.limit,
    source: opts.source,
    apiPageSize: opts.apiPageSize,
    delayMs: opts.delayMs,
    onProgress: (msg) => console.log(`[fetch] ${msg}`),
  });

  console.log(
    `[fetch] Validated snapshot: ${snapshot.entries.length} entries across ${pagesFetched} page(s), ${duplicatesRemoved} boundary duplicate(s) removed, hash=${snapshot.dataHash.slice(0, 12)}`
  );
  console.log(
    `[fetch] Rank #1: ${snapshot.entries[0]!.rsn} (${snapshot.entries[0]!.timeSeconds}s) | Rank #${snapshot.entries[snapshot.entries.length - 1]!.globalRank}: ${snapshot.entries[snapshot.entries.length - 1]!.rsn} (${snapshot.entries[snapshot.entries.length - 1]!.timeSeconds}s)`
  );

  if (opts.dryRun) {
    console.log('[fetch] Dry run complete — no files written.');
    return;
  }

  const store = loadStore(paths);
  const result = processSnapshot({
    snapshot,
    previousSnapshot: store.latestRaw,
    registry: store.registry,
    history: store.history,
    curation: store.curation,
    previousSuggestions: store.suggestions,
  });

  if (!result.changed && !opts.forceTimestamp) {
    console.log(
      '[fetch] No meaningful changes detected (identical data hash and curation). Existing files preserved idempotently.'
    );
    return;
  }

  const effectiveLatest = result.changed ? snapshot : { ...store.latestRaw!, fetchedAt: snapshot.fetchedAt };
  const siteData = buildSiteData({
    latestSnapshot: effectiveLatest,
    registry: result.registry,
    history: result.history,
    curation: result.effectiveCuration,
    generatedAt: snapshot.fetchedAt,
  });

  saveGeneratedStore(paths, {
    latestRaw: effectiveLatest,
    registry: result.registry,
    history: result.history,
    suggestions: result.changed ? result.suggestions : store.suggestions,
    siteData,
  });

  console.log(
    `[fetch] Updated generated data: +${result.newAccountsCount} new accounts, ${result.pbImprovementsCount} PB improvements, ${result.autoRenamesCount} auto-renames (Jagex ID), ${result.leftRangeCount} left range, ${result.eventsAdded} history events, ${result.suggestions.suggestions.length} rename suggestions.`
  );
  console.log(
    `[fetch] Curated counts — Legit: ${siteData.current.counts.legit}, Bought: ${siteData.current.counts.bought}, Not sure: ${siteData.current.counts.not_sure}, All: ${siteData.current.counts.all}`
  );
}

main().catch((err) => {
  console.error('[fetch] Acquisition failed (existing data preserved untouched):', err);
  process.exitCode = 1;
});
