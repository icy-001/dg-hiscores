import type {
  Classification,
  CurationFile,
  HistoryFile,
  LeaderboardAccountDetail,
  PlayerProfileSummary,
  RawSnapshot,
  RegistryFile,
  SiteData,
} from '../types.js';
import { JAGEX_HTML_BASE_URL } from '../acquisition/api-client.js';
import {
  buildAccountOwnerMap,
  getPlayerMainAccountId,
  resolveEffectiveClassification,
  resolvePlayerForAccount,
} from './curation.js';
import {
  buildRecentChangesFeed,
  computePreviousRankBaseline,
  describeHistoryEvent,
  listHistoricalTimestamps,
} from './history.js';
import { computeLeaderboards, type ActiveTrackedAccount } from './leaderboard.js';

/**
 * Build the precomputed SiteData payload consumed by the public static website.
 */
export function buildSiteData(params: {
  latestSnapshot: RawSnapshot;
  registry: RegistryFile;
  history: HistoryFile;
  curation: CurationFile;
  generatedAt?: string;
}): SiteData {
  const { latestSnapshot, registry, history, curation } = params;
  const generatedAt = params.generatedAt ?? new Date().toISOString();

  const activeAccounts: ActiveTrackedAccount[] = Object.values(registry.accounts)
    .filter((a) => !a.mergedInto && a.inTrackedRange && a.currentGlobalRank != null && a.currentTimeSeconds != null)
    .map((a) => ({
      accountId: a.id,
      rsn: a.currentRsn,
      previousRsns: a.previousRsns.map((p) => p.rsn),
      globalRank: a.currentGlobalRank!,
      timeSeconds: a.currentTimeSeconds!,
      exactTimeSeconds: a.currentExactTimeSeconds ?? null,
      officialCompletedAt: a.currentOfficialCompletedAt ?? null,
    }));

  const previousBaseline = computePreviousRankBaseline(history, curation);

  const current = computeLeaderboards({
    asOf: latestSnapshot.fetchedAt,
    trackedLimit: latestSnapshot.trackedLimit,
    activeAccounts,
    knownAccounts: registry.accounts,
    curation,
    previousBaseline,
  });

  const recentChanges = buildRecentChangesFeed(history, curation, 300);
  const historicalDates = listHistoricalTimestamps(history);

  // Build player profiles for every active/curated player
  const players: Record<string, PlayerProfileSummary> = {};
  const ownerMap = buildAccountOwnerMap(curation);

  // Index category ranks by playerId
  const categoryRanksByPlayer = new Map<string, Partial<Record<Classification, number>>>();
  for (const cat of ['legit', 'bought', 'not_sure'] as const) {
    for (const row of current.categories[cat]) {
      const existing = categoryRanksByPlayer.get(row.playerId) ?? {};
      existing[cat] = row.categoryRank;
      categoryRanksByPlayer.set(row.playerId, existing);
    }
  }

  // Group events by accountId for fast player timeline construction
  const eventsByAccount = new Map<string, typeof history.events>();
  for (const ev of history.events) {
    if ('accountId' in ev) {
      const list = eventsByAccount.get(ev.accountId) ?? [];
      list.push(ev);
      eventsByAccount.set(ev.accountId, list);
    }
  }

  // Collect all player groups (both explicit ManualPlayers and active/curated standalone accounts)
  const playerGroups = new Map<
    string,
    { displayName: string; mainAccountId: string; accountIds: string[] }
  >();

  for (const mp of curation.players) {
    playerGroups.set(mp.id, {
      displayName: mp.displayName,
      mainAccountId: getPlayerMainAccountId(mp),
      accountIds: [...mp.accountIds],
    });
  }

  for (const acc of Object.values(registry.accounts)) {
    if (acc.mergedInto) continue;
    const owner = resolvePlayerForAccount(acc.id, acc.currentRsn, ownerMap);
    if (!playerGroups.has(owner.playerId)) {
      playerGroups.set(owner.playerId, {
        displayName: owner.displayName,
        mainAccountId: owner.mainAccountId,
        accountIds: owner.ownedAccountIds,
      });
    }
  }

  for (const [playerId, group] of playerGroups.entries()) {
    const accounts: LeaderboardAccountDetail[] = [];
    let bestGlobalRank: number | null = null;
    let bestTimeSeconds: number | null = null;

    const pbSeries: PlayerProfileSummary['pbSeries'] = [];
    const playerEvents: PlayerProfileSummary['history'] = [];

    for (const accId of group.accountIds) {
      const acc = registry.accounts[accId];
      const rule = curation.accounts[accId];
      const rsn = acc?.currentRsn ?? rule?.labelRsn ?? accId;
      const timeSeconds = acc?.currentTimeSeconds ?? null;
      const officialCompletedAt = acc?.currentOfficialCompletedAt ?? null;
      const eff = resolveEffectiveClassification(accId, timeSeconds, officialCompletedAt, curation);
      const isMain = accId === group.mainAccountId;

      accounts.push({
        accountId: accId,
        rsn,
        previousRsns: acc?.previousRsns.map((p) => p.rsn) ?? [],
        role: isMain ? 'main' : 'alt',
        isMain,
        globalRank: acc?.inTrackedRange ? acc.currentGlobalRank : null,
        timeSeconds,
        exactTimeSeconds: acc?.currentExactTimeSeconds ?? null,
        officialCompletedAt,
        inTrackedRange: Boolean(acc?.inTrackedRange),
        accountClassification: eff.accountClassification,
        effectiveClassification: eff.effectiveClassification,
        hasPerformanceOverride: eff.hasPerformanceOverride,
        autoLegitByThreshold: eff.autoLegitByThreshold,
        isFastestInCategory: false,
      });

      if (acc?.inTrackedRange && acc.currentGlobalRank != null && acc.currentTimeSeconds != null) {
        if (
          bestTimeSeconds === null ||
          acc.currentTimeSeconds < bestTimeSeconds ||
          (acc.currentTimeSeconds === bestTimeSeconds &&
            (bestGlobalRank === null || acc.currentGlobalRank < bestGlobalRank))
        ) {
          bestTimeSeconds = acc.currentTimeSeconds;
          bestGlobalRank = acc.currentGlobalRank;
        }
      }

      if (acc) {
        for (const perf of acc.performances) {
          pbSeries.push({
            timestamp: perf.officialCompletedAt ?? perf.observedAt,
            dateSource: perf.officialCompletedAt ? 'official' : 'observed',
            timeSeconds: perf.timeSeconds,
            accountId: accId,
            rsn: acc.currentRsn,
            globalRank: perf.globalRank,
          });
        }

        const accEvents = eventsByAccount.get(accId) ?? [];
        for (const ev of accEvents) {
          playerEvents.push({
            id: ev.id,
            timestamp: ev.timestamp,
            type: ev.type,
            accountId: accId,
            rsn: 'rsn' in ev ? ev.rsn : 'toRsn' in ev ? ev.toRsn : rsn,
            summary: describeHistoryEvent(ev),
            timeSeconds:
              ev.type === 'pb_improved'
                ? ev.newTimeSeconds
                : ev.type === 'first_observed' || ev.type === 'entered_range'
                  ? ev.timeSeconds
                  : undefined,
            oldTimeSeconds: ev.type === 'pb_improved' ? ev.oldTimeSeconds : undefined,
            improvementSeconds: ev.type === 'pb_improved' ? ev.improvementSeconds : undefined,
            globalRank:
              ev.type === 'pb_improved'
                ? ev.newGlobalRank
                : ev.type === 'first_observed' || ev.type === 'entered_range'
                  ? ev.globalRank
                  : undefined,
            oldGlobalRank: ev.type === 'pb_improved' ? ev.oldGlobalRank : undefined,
            officialCompletedAt: 'officialCompletedAt' in ev ? ev.officialCompletedAt ?? null : null,
          });
        }
      }
    }

    accounts.sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      if (a.inTrackedRange !== b.inTrackedRange) return a.inTrackedRange ? -1 : 1;
      if (a.timeSeconds != null && b.timeSeconds != null && a.timeSeconds !== b.timeSeconds) {
        return a.timeSeconds - b.timeSeconds;
      }
      return (a.globalRank ?? 999999) - (b.globalRank ?? 999999);
    });

    pbSeries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    playerEvents.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    const mainAccDetail = accounts.find((a) => a.isMain) ?? accounts[0];

    players[playerId] = {
      playerId,
      displayName: group.displayName,
      mainAccountId: group.mainAccountId,
      mainAccountRsn: mainAccDetail?.rsn ?? group.displayName,
      accounts,
      categoryRanks: categoryRanksByPlayer.get(playerId) ?? {},
      bestGlobalRank,
      bestTimeSeconds,
      history: playerEvents.slice(0, 80),
      pbSeries,
    };
  }

  const lastDataChangeAt =
    history.syncs.length > 0
      ? history.syncs[history.syncs.length - 1]!.timestamp
      : latestSnapshot.fetchedAt;

  return {
    schemaVersion: 1,
    generatedAt,
    lastSyncedAt: latestSnapshot.fetchedAt,
    lastDataChangeAt,
    source: latestSnapshot.source,
    officialHiscoresUrl: JAGEX_HTML_BASE_URL,
    trackedLimit: latestSnapshot.trackedLimit,
    totalOfficialEntries: latestSnapshot.totalOfficialEntries ?? null,
    current,
    recentChanges,
    players,
    historicalDates,
  };
}
