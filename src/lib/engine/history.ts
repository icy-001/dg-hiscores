import { formatFloorTime, normalizeRsn } from '../normalize.js';
import type {
  AccountRecord,
  Classification,
  ComputedLeaderboards,
  CurationFile,
  HistoryEvent,
  HistoryFile,
  ManualAccountRule,
  ManualPlayer,
  PerformanceOverride,
  RecentChangeItem,
} from '../types.js';
import { buildAccountOwnerMap, resolveEffectiveClassification, resolvePlayerForAccount } from './curation.js';
import {
  computeLeaderboards,
  extractRankBaseline,
  type ActiveTrackedAccount,
  type RankBaseline,
} from './leaderboard.js';

export interface ReconstructedActiveEntry {
  accountId: string;
  rsn: string;
  previousRsns: string[];
  timeSeconds: number;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
  jagexGroupId?: number | null;
  rankHint: number;
}

export interface ReconstructedState {
  timestamp: string;
  trackedLimit: number;
  activeAccounts: ActiveTrackedAccount[];
  knownAccounts: Record<string, AccountRecord>;
  curation: CurationFile;
}

/**
 * Deterministic ordering matching Jagex solo Dungeoneering hiscores ranking:
 *   1. Floor time (integer seconds, then tick-exact seconds when available)
 *   2. Official completion timestamp (earlier timeOfKill wins true tick ties)
 *   3. Last known globalRank hint / sparse rank adjustment
 *   4. Jagex record ID / accountId fallback
 */
export function sortActiveForRanks<
  T extends {
    accountId: string;
    timeSeconds: number;
    exactTimeSeconds?: number | null;
    officialCompletedAt?: string | null;
    rankHint: number;
    jagexGroupId?: number | null;
  },
>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    if (a.timeSeconds !== b.timeSeconds) return a.timeSeconds - b.timeSeconds;
    const aExact = a.exactTimeSeconds ?? a.timeSeconds;
    const bExact = b.exactTimeSeconds ?? b.timeSeconds;
    if (aExact !== bExact) return aExact - bExact;
    const aComp = a.officialCompletedAt ?? '';
    const bComp = b.officialCompletedAt ?? '';
    if (aComp && bComp && aComp !== bComp) return aComp.localeCompare(bComp);
    if (a.rankHint !== b.rankHint) return a.rankHint - b.rankHint;
    if (a.jagexGroupId != null && b.jagexGroupId != null && a.jagexGroupId !== b.jagexGroupId) {
      return a.jagexGroupId - b.jagexGroupId;
    }
    return a.accountId.localeCompare(b.accountId);
  });
}

function clonePlayers(players: ManualPlayer[]): ManualPlayer[] {
  return players.map((p) => ({
    ...p,
    mainAccountId: p.mainAccountId || p.accountIds[0] || '',
    accountIds: [...p.accountIds],
  }));
}

function buildCurationFromSnapshot(
  timestamp: string,
  players: ManualPlayer[],
  accountClassifications: Record<string, Classification>,
  performanceOverrides: Record<string, PerformanceOverride[]>,
  knownAccounts: Record<string, AccountRecord>
): CurationFile {
  const accounts: Record<string, ManualAccountRule> = {};
  const allIds = new Set([
    ...Object.keys(accountClassifications),
    ...Object.keys(performanceOverrides),
  ]);
  for (const accId of allIds) {
    accounts[accId] = {
      accountId: accId,
      labelRsn: knownAccounts[accId]?.currentRsn ?? accId,
      classification: accountClassifications[accId] ?? 'not_sure',
      classificationUpdatedAt: timestamp,
      performanceOverrides: performanceOverrides[accId]
        ? performanceOverrides[accId]!.map((o) => ({ ...o }))
        : undefined,
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: timestamp,
    players: clonePlayers(players),
    accounts,
    confirmedRenames: [],
    rejectedRenames: [],
  };
}

/**
 * Reconstruct the exact observed leaderboard state (entries, names, ownership,
 * classifications, and performance overrides) at any ISO UTC timestamp using
 * the sparse checkpoint + append-only event log.
 */
export function reconstructStateAt(
  history: HistoryFile,
  targetTimestamp: string,
  fallbackCuration?: CurationFile
): ReconstructedState | null {
  if (history.checkpoints.length === 0) {
    return null;
  }

  // Pick the latest checkpoint at or before targetTimestamp
  let checkpoint = history.checkpoints[0]!;
  for (const cp of history.checkpoints) {
    if (cp.timestamp <= targetTimestamp && cp.timestamp >= checkpoint.timestamp) {
      checkpoint = cp;
    }
  }
  if (checkpoint.timestamp > targetTimestamp) {
    return null;
  }

  const activeMap = new Map<string, ReconstructedActiveEntry>();
  const knownAccounts: Record<string, AccountRecord> = {};

  for (const entry of checkpoint.entries) {
    activeMap.set(entry.accountId, {
      accountId: entry.accountId,
      rsn: entry.rsn,
      previousRsns: [],
      timeSeconds: entry.timeSeconds,
      exactTimeSeconds: entry.exactTimeSeconds ?? null,
      officialCompletedAt: entry.officialCompletedAt ?? null,
      jagexGroupId: entry.jagexGroupId ?? null,
      rankHint: entry.globalRank,
    });
    knownAccounts[entry.accountId] = {
      id: entry.accountId,
      currentRsn: entry.rsn,
      normalizedCurrentRsn: normalizeRsn(entry.rsn),
      previousRsns: [],
      jagexGroupId: entry.jagexGroupId ?? null,
      firstSeenAt: checkpoint.timestamp,
      lastSeenAt: checkpoint.timestamp,
      inTrackedRange: true,
      currentGlobalRank: entry.globalRank,
      currentTimeSeconds: entry.timeSeconds,
      currentExactTimeSeconds: entry.exactTimeSeconds ?? null,
      currentOfficialCompletedAt: entry.officialCompletedAt ?? null,
      performances: [
        {
          timeSeconds: entry.timeSeconds,
          exactTimeSeconds: entry.exactTimeSeconds,
          globalRank: entry.globalRank,
          observedAt: checkpoint.timestamp,
          officialCompletedAt: entry.officialCompletedAt ?? null,
        },
      ],
    };
  }

  let players = clonePlayers(checkpoint.curationSnapshot.players);
  const accountClassifications: Record<string, Classification> = {
    ...checkpoint.curationSnapshot.accountClassifications,
  };
  const performanceOverrides: Record<string, PerformanceOverride[]> = {};
  for (const [k, v] of Object.entries(checkpoint.curationSnapshot.performanceOverrides)) {
    performanceOverrides[k] = v.map((o) => ({ ...o }));
  }

  // Ensure any pre-seeded accounts owned by checkpoint players exist in knownAccounts
  for (const p of players) {
    for (const accId of p.accountIds) {
      if (!knownAccounts[accId]) {
        const label =
          checkpoint.curationSnapshot.accountLabels?.[accId] ??
          fallbackCuration?.accounts[accId]?.labelRsn ??
          accId;
        knownAccounts[accId] = {
          id: accId,
          currentRsn: label,
          normalizedCurrentRsn: normalizeRsn(label),
          previousRsns: [],
          firstSeenAt: checkpoint.timestamp,
          lastSeenAt: checkpoint.timestamp,
          inTrackedRange: false,
          currentGlobalRank: null,
          currentTimeSeconds: null,
          performances: [],
        };
      }
    }
  }

  // Build map of sync rank adjustments keyed by timestamp
  const syncsByTimestamp = new Map<string, Record<string, number>>();
  let trackedLimit = checkpoint.trackedLimit;
  for (const sync of history.syncs) {
    if (sync.timestamp > checkpoint.timestamp && sync.timestamp <= targetTimestamp) {
      trackedLimit = sync.trackedLimit;
      if (sync.rankAdjustments && Object.keys(sync.rankAdjustments).length > 0) {
        syncsByTimestamp.set(sync.timestamp, sync.rankAdjustments);
      }
    }
  }

  // Replay all events strictly after checkpoint and up to targetTimestamp
  const relevantEvents = history.events.filter(
    (e) => e.timestamp > checkpoint.timestamp && e.timestamp <= targetTimestamp
  );

  // Track which sync timestamps we have applied adjustments for
  const appliedSyncAdjustments = new Set<string>();

  for (const ev of relevantEvents) {
    switch (ev.type) {
      case 'first_observed': {
        const prevKnown = knownAccounts[ev.accountId];
        activeMap.set(ev.accountId, {
          accountId: ev.accountId,
          rsn: ev.rsn,
          previousRsns: prevKnown?.previousRsns.map((p) => p.rsn) ?? [],
          timeSeconds: ev.timeSeconds,
          exactTimeSeconds: ev.exactTimeSeconds ?? null,
          officialCompletedAt: ev.officialCompletedAt ?? null,
          jagexGroupId: ev.jagexGroupId ?? null,
          rankHint: ev.globalRank,
        });
        knownAccounts[ev.accountId] = {
          id: ev.accountId,
          currentRsn: ev.rsn,
          normalizedCurrentRsn: normalizeRsn(ev.rsn),
          previousRsns: prevKnown?.previousRsns ?? [],
          jagexGroupId: ev.jagexGroupId ?? null,
          firstSeenAt: prevKnown?.firstSeenAt ?? ev.timestamp,
          lastSeenAt: ev.timestamp,
          inTrackedRange: true,
          currentGlobalRank: ev.globalRank,
          currentTimeSeconds: ev.timeSeconds,
          currentExactTimeSeconds: ev.exactTimeSeconds ?? null,
          currentOfficialCompletedAt: ev.officialCompletedAt ?? null,
          performances: [
            ...(prevKnown?.performances ?? []),
            {
              timeSeconds: ev.timeSeconds,
              exactTimeSeconds: ev.exactTimeSeconds,
              globalRank: ev.globalRank,
              observedAt: ev.timestamp,
              officialCompletedAt: ev.officialCompletedAt ?? null,
            },
          ],
        };
        break;
      }

      case 'entered_range': {
        const known = knownAccounts[ev.accountId];
        activeMap.set(ev.accountId, {
          accountId: ev.accountId,
          rsn: ev.rsn,
          previousRsns: known?.previousRsns.map((p) => p.rsn) ?? [],
          timeSeconds: ev.timeSeconds,
          exactTimeSeconds: ev.exactTimeSeconds ?? null,
          officialCompletedAt: ev.officialCompletedAt ?? null,
          jagexGroupId: known?.jagexGroupId ?? null,
          rankHint: ev.globalRank,
        });
        if (known) {
          known.currentRsn = ev.rsn;
          known.normalizedCurrentRsn = normalizeRsn(ev.rsn);
          known.inTrackedRange = true;
          known.lastSeenAt = ev.timestamp;
          known.currentGlobalRank = ev.globalRank;
          known.currentTimeSeconds = ev.timeSeconds;
          known.currentExactTimeSeconds = ev.exactTimeSeconds ?? null;
          known.currentOfficialCompletedAt = ev.officialCompletedAt ?? null;
        } else {
          knownAccounts[ev.accountId] = {
            id: ev.accountId,
            currentRsn: ev.rsn,
            normalizedCurrentRsn: normalizeRsn(ev.rsn),
            previousRsns: [],
            firstSeenAt: ev.timestamp,
            lastSeenAt: ev.timestamp,
            inTrackedRange: true,
            currentGlobalRank: ev.globalRank,
            currentTimeSeconds: ev.timeSeconds,
            currentExactTimeSeconds: ev.exactTimeSeconds ?? null,
            currentOfficialCompletedAt: ev.officialCompletedAt ?? null,
            performances: [],
          };
        }
        break;
      }

      case 'pb_improved': {
        const active = activeMap.get(ev.accountId);
        if (active) {
          active.rsn = ev.rsn;
          active.timeSeconds = ev.newTimeSeconds;
          active.exactTimeSeconds = ev.newExactTimeSeconds ?? null;
          active.officialCompletedAt = ev.officialCompletedAt ?? active.officialCompletedAt ?? null;
          active.rankHint = ev.newGlobalRank;
        }
        const known = knownAccounts[ev.accountId];
        if (known) {
          known.currentRsn = ev.rsn;
          known.normalizedCurrentRsn = normalizeRsn(ev.rsn);
          known.lastSeenAt = ev.timestamp;
          known.currentGlobalRank = ev.newGlobalRank;
          known.currentTimeSeconds = ev.newTimeSeconds;
          known.currentExactTimeSeconds = ev.newExactTimeSeconds ?? null;
          known.currentOfficialCompletedAt = ev.officialCompletedAt ?? known.currentOfficialCompletedAt ?? null;
          known.performances.push({
            timeSeconds: ev.newTimeSeconds,
            exactTimeSeconds: ev.newExactTimeSeconds,
            globalRank: ev.newGlobalRank,
            observedAt: ev.timestamp,
            officialCompletedAt: ev.officialCompletedAt ?? null,
          });
        }
        break;
      }

      case 'left_range': {
        activeMap.delete(ev.accountId);
        const known = knownAccounts[ev.accountId];
        if (known) {
          known.inTrackedRange = false;
          known.currentGlobalRank = null;
        }
        break;
      }

      case 'renamed': {
        const target = knownAccounts[ev.accountId];
        const mergedSource = ev.mergedFromAccountId ? activeMap.get(ev.mergedFromAccountId) : undefined;
        if (ev.mergedFromAccountId) {
          activeMap.delete(ev.mergedFromAccountId);
          const mergedKnown = knownAccounts[ev.mergedFromAccountId];
          if (mergedKnown) {
            mergedKnown.mergedInto = ev.accountId;
            mergedKnown.inTrackedRange = false;
          }
        }

        const prevRsns = target ? [...target.previousRsns] : [];
        if (!prevRsns.some((p) => normalizeRsn(p.rsn) === normalizeRsn(ev.fromRsn))) {
          prevRsns.push({
            rsn: ev.fromRsn,
            normalizedRsn: normalizeRsn(ev.fromRsn),
            firstSeenAt: target?.firstSeenAt ?? ev.timestamp,
            lastSeenAt: ev.timestamp,
          });
        }

        const existingActive = activeMap.get(ev.accountId);
        if (mergedSource) {
          activeMap.set(ev.accountId, {
            ...mergedSource,
            accountId: ev.accountId,
            rsn: ev.toRsn,
            previousRsns: prevRsns.map((p) => p.rsn),
          });
        } else if (existingActive) {
          existingActive.rsn = ev.toRsn;
          existingActive.previousRsns = prevRsns.map((p) => p.rsn);
        }

        if (target) {
          target.currentRsn = ev.toRsn;
          target.normalizedCurrentRsn = normalizeRsn(ev.toRsn);
          target.previousRsns = prevRsns;
          if (mergedSource) {
            target.inTrackedRange = true;
            target.currentTimeSeconds = mergedSource.timeSeconds;
            target.currentExactTimeSeconds = mergedSource.exactTimeSeconds ?? null;
            target.currentOfficialCompletedAt = mergedSource.officialCompletedAt ?? null;
            target.currentGlobalRank = mergedSource.rankHint;
            target.lastSeenAt = ev.timestamp;
          }
        } else if (mergedSource) {
          knownAccounts[ev.accountId] = {
            id: ev.accountId,
            currentRsn: ev.toRsn,
            normalizedCurrentRsn: normalizeRsn(ev.toRsn),
            previousRsns: prevRsns,
            jagexGroupId: mergedSource.jagexGroupId ?? null,
            firstSeenAt: ev.timestamp,
            lastSeenAt: ev.timestamp,
            inTrackedRange: true,
            currentGlobalRank: mergedSource.rankHint,
            currentTimeSeconds: mergedSource.timeSeconds,
            currentExactTimeSeconds: mergedSource.exactTimeSeconds ?? null,
            currentOfficialCompletedAt: mergedSource.officialCompletedAt ?? null,
            performances: [
              {
                timeSeconds: mergedSource.timeSeconds,
                exactTimeSeconds: mergedSource.exactTimeSeconds ?? undefined,
                globalRank: mergedSource.rankHint,
                observedAt: ev.timestamp,
                officialCompletedAt: mergedSource.officialCompletedAt ?? null,
              },
            ],
          };
        }
        break;
      }

      case 'classification_changed': {
        accountClassifications[ev.accountId] = ev.newClassification;
        break;
      }

      case 'performance_override_changed': {
        const existing = performanceOverrides[ev.accountId] ?? [];
        const filtered = existing.filter((o) => o.timeSeconds !== ev.timeSeconds);
        if (ev.newClassification) {
          filtered.push({
            id: `ov_${ev.accountId}_${ev.timeSeconds}`,
            timeSeconds: ev.timeSeconds,
            classification: ev.newClassification,
            updatedAt: ev.timestamp,
          });
        }
        if (filtered.length > 0) {
          performanceOverrides[ev.accountId] = filtered;
        } else {
          delete performanceOverrides[ev.accountId];
        }
        break;
      }

      case 'ownership_changed': {
        // Remove from old player if present
        if (ev.oldPlayerId) {
          players = players
            .map((p) => {
              if (p.id !== ev.oldPlayerId) return p;
              const remaining = p.accountIds.filter((id) => id !== ev.accountId);
              const nextMain = remaining.includes(p.mainAccountId)
                ? p.mainAccountId
                : (remaining[0] ?? '');
              return { ...p, mainAccountId: nextMain, accountIds: remaining };
            })
            .filter((p) => p.accountIds.length > 0);
        }
        // Add to new player if present
        if (ev.newPlayerId) {
          const existingPlayer = players.find((p) => p.id === ev.newPlayerId);
          if (existingPlayer) {
            if (!existingPlayer.accountIds.includes(ev.accountId)) {
              existingPlayer.accountIds.push(ev.accountId);
            }
          } else {
            players.push({
              id: ev.newPlayerId,
              displayName: ev.newPlayerName ?? ev.rsn,
              mainAccountId: ev.accountId,
              accountIds: [ev.accountId],
            });
          }
        }
        break;
      }

      case 'player_renamed': {
        const player = players.find((p) => p.id === ev.playerId);
        if (player) {
          player.displayName = ev.newDisplayName;
        }
        break;
      }

      case 'player_main_changed': {
        const player = players.find((p) => p.id === ev.playerId);
        if (player && player.accountIds.includes(ev.newMainAccountId)) {
          player.mainAccountId = ev.newMainAccountId;
        }
        break;
      }
    }

    const adj = syncsByTimestamp.get(ev.timestamp);
    if (adj && !appliedSyncAdjustments.has(ev.timestamp)) {
      appliedSyncAdjustments.add(ev.timestamp);
      for (const [accId, exactRank] of Object.entries(adj)) {
        const active = activeMap.get(accId);
        if (active) active.rankHint = exactRank;
      }
    }
  }

  // Apply any remaining sync rank adjustments up to targetTimestamp
  for (const [ts, adj] of syncsByTimestamp.entries()) {
    if (!appliedSyncAdjustments.has(ts)) {
      for (const [accId, exactRank] of Object.entries(adj)) {
        const active = activeMap.get(accId);
        if (active) active.rankHint = exactRank;
      }
    }
  }

  const ordered = sortActiveForRanks(Array.from(activeMap.values()));
  const activeAccounts: ActiveTrackedAccount[] = ordered.map((entry, idx) => {
    const rank = idx + 1;
    const known = knownAccounts[entry.accountId];
    if (known) {
      known.currentGlobalRank = rank;
    }
    return {
      accountId: entry.accountId,
      rsn: entry.rsn,
      previousRsns: entry.previousRsns,
      globalRank: rank,
      timeSeconds: entry.timeSeconds,
      exactTimeSeconds: entry.exactTimeSeconds ?? null,
      officialCompletedAt: entry.officialCompletedAt ?? null,
    };
  });

  const curation = buildCurationFromSnapshot(
    targetTimestamp,
    players,
    accountClassifications,
    performanceOverrides,
    knownAccounts
  );

  return {
    timestamp: targetTimestamp,
    trackedLimit,
    activeAccounts,
    knownAccounts,
    curation,
  };
}

/**
 * Reconstruct a full ComputedLeaderboards snapshot as observed at targetTimestamp.
 */
export function reconstructLeaderboardAt(
  history: HistoryFile,
  targetTimestamp: string,
  fallbackCuration?: CurationFile
): ComputedLeaderboards | null {
  const state = reconstructStateAt(history, targetTimestamp, fallbackCuration);
  if (!state) return null;
  return computeLeaderboards({
    asOf: state.timestamp,
    trackedLimit: state.trackedLimit,
    activeAccounts: state.activeAccounts,
    knownAccounts: state.knownAccounts,
    curation: state.curation,
  });
}

/**
 * List distinct recorded historical timestamps (checkpoints + syncs + curation updates)
 * ordered newest first for the Historical Leaderboard date selector.
 */
export function listHistoricalTimestamps(history: HistoryFile): Array<{
  timestamp: string;
  dateKey: string;
  label: string;
  eventCount: number;
}> {
  const countByTs = new Map<string, number>();

  for (const cp of history.checkpoints) {
    countByTs.set(cp.timestamp, countByTs.get(cp.timestamp) ?? 0);
  }
  for (const sync of history.syncs) {
    countByTs.set(sync.timestamp, Math.max(countByTs.get(sync.timestamp) ?? 0, sync.eventCount));
  }
  for (const ev of history.events) {
    countByTs.set(ev.timestamp, (countByTs.get(ev.timestamp) ?? 0) + 1);
  }

  return Array.from(countByTs.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([timestamp, eventCount]) => {
      const dateKey = timestamp.slice(0, 10);
      const timePart = timestamp.slice(11, 16);
      return {
        timestamp,
        dateKey,
        label: `${dateKey} ${timePart} UTC`,
        eventCount,
      };
    });
}

/**
 * Build chronological Recent Changes feed (newest first), accurately distinguishing
 * performance rank movements from administrative reclassification changes.
 */
export function buildRecentChangesFeed(
  history: HistoryFile,
  currentCuration: CurationFile,
  maxItems = 250
): RecentChangeItem[] {
  const interesting = history.events.filter(
    (e) =>
      e.type === 'pb_improved' ||
      e.type === 'first_observed' ||
      e.type === 'entered_range' ||
      e.type === 'renamed' ||
      e.type === 'classification_changed' ||
      e.type === 'performance_override_changed'
  );

  if (interesting.length === 0) return [];

  // Group timestamps to avoid reconstructing redundantly for every single event in a batch
  const recentSlice = interesting.slice(-maxItems);
  const timestamps = Array.from(new Set(recentSlice.map((e) => e.timestamp))).sort();

  // Map each timestamp to before/after leaderboards so category rank deltas are accurate
  const allTimestamps = Array.from(
    new Set([
      ...history.checkpoints.map((c) => c.timestamp),
      ...history.syncs.map((s) => s.timestamp),
      ...history.events.map((e) => e.timestamp),
    ])
  ).sort();

  const boardCache = new Map<string, ComputedLeaderboards | null>();
  const getBoard = (ts: string): ComputedLeaderboards | null => {
    if (!boardCache.has(ts)) {
      boardCache.set(ts, reconstructLeaderboardAt(history, ts, currentCuration));
    }
    return boardCache.get(ts) ?? null;
  };

  const prevTsOf = new Map<string, string | null>();
  for (let i = 0; i < allTimestamps.length; i++) {
    prevTsOf.set(allTimestamps[i]!, i > 0 ? allTimestamps[i - 1]! : null);
  }

  // Precompute boards for needed timestamps
  for (const ts of timestamps) {
    getBoard(ts);
    const prev = prevTsOf.get(ts);
    if (prev) getBoard(prev);
  }

  const items: RecentChangeItem[] = [];
  const ownerMap = buildAccountOwnerMap(currentCuration);

  for (const ev of [...recentSlice].reverse()) {
    const afterBoard = getBoard(ev.timestamp);
    const prevTs = prevTsOf.get(ev.timestamp);
    const beforeBoard = prevTs ? getBoard(prevTs) : null;

    const owner = resolvePlayerForAccount(
      ev.accountId,
      'rsn' in ev ? ev.rsn : ev.toRsn,
      ownerMap
    );

    const findCatRank = (board: ComputedLeaderboards | null, cat: Classification, playerId: string) =>
      board?.categories[cat].find((r) => r.playerId === playerId)?.categoryRank ?? null;

    if (ev.type === 'pb_improved') {
      const eff = resolveEffectiveClassification(
        ev.accountId,
        ev.newTimeSeconds,
        ev.officialCompletedAt,
        currentCuration
      ).effectiveClassification;
      const oldCat = findCatRank(beforeBoard, eff, owner.playerId);
      const newCat = findCatRank(afterBoard, eff, owner.playerId);

      items.push({
        id: ev.id,
        timestamp: ev.timestamp,
        type: 'pb_improved',
        cause: 'performance',
        accountId: ev.accountId,
        playerId: owner.playerId,
        playerName: owner.displayName,
        rsn: ev.rsn,
        classification: eff,
        oldTimeSeconds: ev.oldTimeSeconds,
        newTimeSeconds: ev.newTimeSeconds,
        improvementSeconds: ev.improvementSeconds,
        oldGlobalRank: ev.oldGlobalRank,
        newGlobalRank: ev.newGlobalRank,
        globalRankDelta: ev.oldGlobalRank - ev.newGlobalRank,
        oldCategoryRank: oldCat,
        newCategoryRank: newCat,
        categoryRankDelta: oldCat !== null && newCat !== null ? oldCat - newCat : null,
        officialCompletedAt: ev.officialCompletedAt ?? null,
      });
    } else if (ev.type === 'first_observed' || ev.type === 'entered_range') {
      const eff = resolveEffectiveClassification(
        ev.accountId,
        ev.timeSeconds,
        ev.officialCompletedAt,
        currentCuration
      ).effectiveClassification;
      const newCat = findCatRank(afterBoard, eff, owner.playerId);

      items.push({
        id: ev.id,
        timestamp: ev.timestamp,
        type: 'new_entry',
        cause: 'performance',
        accountId: ev.accountId,
        playerId: owner.playerId,
        playerName: owner.displayName,
        rsn: ev.rsn,
        classification: eff,
        newTimeSeconds: ev.timeSeconds,
        newGlobalRank: ev.globalRank,
        newCategoryRank: newCat,
        officialCompletedAt: ev.officialCompletedAt ?? null,
      });
    } else if (ev.type === 'renamed') {
      const afterAcc =
        afterBoard?.all.find((a) => a.accountId === ev.accountId) ??
        beforeBoard?.all.find((a) => a.accountId === ev.accountId);
      const eff = resolveEffectiveClassification(
        ev.accountId,
        afterAcc?.timeSeconds ?? null,
        afterAcc?.officialCompletedAt ?? null,
        currentCuration
      ).effectiveClassification;
      items.push({
        id: ev.id,
        timestamp: ev.timestamp,
        type: 'renamed',
        cause: 'rename',
        accountId: ev.accountId,
        playerId: owner.playerId,
        playerName: owner.displayName,
        rsn: ev.toRsn,
        classification: eff,
        fromRsn: ev.fromRsn,
        toRsn: ev.toRsn,
      });
    } else if (ev.type === 'classification_changed') {
      const oldCat = findCatRank(beforeBoard, ev.oldClassification, owner.playerId);
      const newCat = findCatRank(afterBoard, ev.newClassification, owner.playerId);
      items.push({
        id: ev.id,
        timestamp: ev.timestamp,
        type: 'reclassified',
        cause: 'reclassification',
        accountId: ev.accountId,
        playerId: owner.playerId,
        playerName: owner.displayName,
        rsn: ev.rsn,
        classification: ev.newClassification,
        oldClassification: ev.oldClassification,
        oldCategoryRank: oldCat,
        newCategoryRank: newCat,
        categoryRankDelta: null,
      });
    } else if (ev.type === 'performance_override_changed' && ev.newClassification) {
      const newCat = findCatRank(afterBoard, ev.newClassification, owner.playerId);
      items.push({
        id: ev.id,
        timestamp: ev.timestamp,
        type: 'reclassified',
        cause: 'reclassification',
        accountId: ev.accountId,
        playerId: owner.playerId,
        playerName: owner.displayName,
        rsn: ev.rsn,
        classification: ev.newClassification,
        oldClassification: ev.oldClassification ?? undefined,
        newTimeSeconds: ev.timeSeconds,
        newCategoryRank: newCat,
      });
    }
  }

  return items;
}

/**
 * Compute the previous baseline leaderboard used to show rank movements on the live leaderboard,
 * distinguishing performance movements from administrative reclassification movements.
 */
export function computePreviousRankBaseline(
  history: HistoryFile,
  currentCuration: CurationFile
): RankBaseline | undefined {
  const allTimestamps = Array.from(
    new Set([
      ...history.checkpoints.map((c) => c.timestamp),
      ...history.syncs.map((s) => s.timestamp),
      ...history.events.map((e) => e.timestamp),
    ])
  ).sort();

  if (allTimestamps.length < 2) {
    return undefined;
  }

  const latestTs = allTimestamps[allTimestamps.length - 1]!;
  const prevTs = allTimestamps[allTimestamps.length - 2]!;
  const prevBoard = reconstructLeaderboardAt(history, prevTs, currentCuration);
  if (!prevBoard) return undefined;

  const latestEvents = history.events.filter((e) => e.timestamp === latestTs);
  const hasPerf = latestEvents.some(
    (e) =>
      e.type === 'pb_improved' ||
      e.type === 'first_observed' ||
      e.type === 'entered_range' ||
      e.type === 'left_range'
  );
  const hasAdmin = latestEvents.some(
    (e) =>
      e.type === 'classification_changed' ||
      e.type === 'performance_override_changed' ||
      e.type === 'ownership_changed'
  );

  const cause = hasPerf && hasAdmin ? 'mixed' : hasAdmin ? 'reclassification' : 'performance';
  return extractRankBaseline(prevBoard, cause);
}

export function describeHistoryEvent(ev: HistoryEvent): string {
  switch (ev.type) {
    case 'first_observed':
      return `First observed at #${ev.globalRank} with ${formatFloorTime(ev.timeSeconds)}`;
    case 'entered_range':
      return `Re-entered tracked range at #${ev.globalRank} with ${formatFloorTime(ev.timeSeconds)}`;
    case 'left_range':
      return `Left tracked range (last #${ev.lastGlobalRank}, ${formatFloorTime(ev.lastTimeSeconds)})`;
    case 'pb_improved':
      return `Improved PB from ${formatFloorTime(ev.oldTimeSeconds)} to ${formatFloorTime(ev.newTimeSeconds)} (-${ev.improvementSeconds}s, #${ev.oldGlobalRank} → #${ev.newGlobalRank})`;
    case 'renamed':
      return ev.confirmedBy === 'jagex_id'
        ? `Auto-detected rename (Jagex ID): ${ev.fromRsn} → ${ev.toRsn}`
        : `Confirmed rename: ${ev.fromRsn} → ${ev.toRsn}`;
    case 'classification_changed':
      return `Classification changed: ${ev.oldClassification} → ${ev.newClassification}`;
    case 'performance_override_changed':
      return ev.newClassification
        ? `Performance ${formatFloorTime(ev.timeSeconds)} override set to ${ev.newClassification}`
        : `Performance ${formatFloorTime(ev.timeSeconds)} override cleared`;
    case 'ownership_changed':
      return ev.newPlayerName
        ? `Assigned to player ${ev.newPlayerName}`
        : `Detached from player ${ev.oldPlayerName ?? 'group'}`;
    case 'player_renamed':
      return `Player display name updated: ${ev.oldDisplayName} → ${ev.newDisplayName}`;
    case 'player_main_changed':
      return `Main account changed to ${ev.newMainRsn}`;
  }
}
