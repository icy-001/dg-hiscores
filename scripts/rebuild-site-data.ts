import {
  applyConfirmedRenames,
  reconcileJagexGroupIdDuplicates,
  recordCurationDiffEvents,
} from '../src/lib/engine/processor.js';
import { buildSiteData } from '../src/lib/engine/site-builder.js';
import { validateCuration } from '../src/lib/engine/curation.js';
import {
  getDataPaths,
  loadStore,
  saveGeneratedStore,
  writeJsonAtomic,
} from '../src/lib/storage.js';

/**
 * Rebuild derived outputs (registry rename merges, curation history diff events, and site-data.json)
 * from data/manual/curation.json and the latest saved snapshot without making HTTP requests.
 */
function main(): void {
  const paths = getDataPaths();
  const store = loadStore(paths);

  if (!store.latestRaw) {
    throw new Error('No snapshot found at data/generated/latest-raw.json. Run `pnpm fetch` first.');
  }

  const validation = validateCuration(store.curation, store.registry);
  if (!validation.valid) {
    console.error('[rebuild] Curation validation failed:');
    for (const err of validation.errors) {
      console.error(`  - ${err.path}: ${err.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const registry = structuredClone(store.registry);
  const history = structuredClone(store.history);
  const curation = structuredClone(store.curation);

  // Ensure existing baseline checkpoints include human-readable labels & mainAccountId
  for (const cp of history.checkpoints) {
    if (!cp.curationSnapshot.accountLabels) {
      const labels: Record<string, string> = {};
      for (const [accId, rule] of Object.entries(curation.accounts)) {
        labels[accId] = rule.labelRsn;
      }
      cp.curationSnapshot.accountLabels = labels;
    }
    for (const p of cp.curationSnapshot.players) {
      if (!p.mainAccountId && p.accountIds.length > 0) {
        p.mainAccountId = p.accountIds[0]!;
      }
    }
  }

  const { appliedCount } = applyConfirmedRenames({ registry, history, curation });
  const { mergedCount } = reconcileJagexGroupIdDuplicates({ registry, history, curation });
  const diffEvents = recordCurationDiffEvents({ registry, history, curation });

  // Filter out rename suggestions that are now confirmed or rejected
  const confirmedToIds = new Set(
    curation.confirmedRenames.map((r) => r.accountId)
  );
  const rejectedPairs = new Set(
    curation.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`)
  );
  const filteredSuggestions = {
    ...store.suggestions,
    suggestions: store.suggestions.suggestions.filter(
      (s) =>
        !confirmedToIds.has(s.fromAccountId) &&
        !rejectedPairs.has(`${s.fromAccountId}::${s.toAccountId}`) &&
        !registry.accounts[s.toAccountId]?.mergedInto
    ),
  };

  const siteData = buildSiteData({
    latestSnapshot: store.latestRaw,
    registry,
    history,
    curation,
  });

  saveGeneratedStore(paths, {
    latestRaw: store.latestRaw,
    registry,
    history,
    suggestions: filteredSuggestions,
    siteData,
  });

  if (appliedCount > 0 || mergedCount > 0) {
    // Keep curation labelRsn and deduped accountIds synced after rename merges
    writeJsonAtomic(paths.curationPath, curation, true);
  }

  console.log(
    `[rebuild] Rebuilt site-data.json (${appliedCount} confirmed rename(s) applied, ${mergedCount} Jagex-ID duplicate(s) reconciled, ${diffEvents.length} curation history event(s) logged).`
  );
  console.log(
    `[rebuild] Curated counts — Legit: ${siteData.current.counts.legit}, Bought: ${siteData.current.counts.bought}, Not sure: ${siteData.current.counts.not_sure}, All: ${siteData.current.counts.all}`
  );
}

main();
