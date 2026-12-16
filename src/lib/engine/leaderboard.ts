import { normalizeRsn } from '../normalize.js';
import type {
  AccountRecord,
  AllLeaderboardEntry,
  Classification,
  ComputedLeaderboards,
  CuratedLeaderboardEntry,
  CurationFile,
  LeaderboardAccountDetail,
  RankMovement,
} from '../types.js';
import {
  buildAccountOwnerMap,
  resolveEffectiveClassification,
  resolvePlayerForAccount,
} from './curation.js';

export interface ActiveTrackedAccount {
  accountId: string;
  rsn: string;
  previousRsns: string[];
  globalRank: number;
  timeSeconds: number;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
}

export interface RankBaseline {
  categoryRanks: {
    legit: Map<string, number>;
    bought: Map<string, number>;
    not_sure: Map<string, number>;
  };
  allGlobalRanks: Map<string, number>;
  cause: 'performance' | 'reclassification' | 'mixed';
}

export function extractRankBaseline(
  board: ComputedLeaderboards,
  cause: 'performance' | 'reclassification' | 'mixed'
): RankBaseline {
  const toMap = (entries: CuratedLeaderboardEntry[]) => {
    const m = new Map<string, number>();
    for (const e of entries) m.set(e.playerId, e.categoryRank);
    return m;
  };
  const allGlobalRanks = new Map<string, number>();
  for (const e of board.all) {
    allGlobalRanks.set(e.accountId, e.globalRank);
  }
  return {
    categoryRanks: {
      legit: toMap(board.categories.legit),
      bought: toMap(board.categories.bought),
      not_sure: toMap(board.categories.not_sure),
    },
    allGlobalRanks,
    cause,
  };
}

function computeMovement(
  prevRank: number | undefined,
  currRank: number,
  baseline: RankBaseline | undefined
): RankMovement {
  if (!baseline) {
    return { delta: 0, cause: 'none' };
  }
  if (prevRank === undefined) {
    return { delta: null, cause: 'new' };
  }
  const delta = prevRank - currRank;
  if (delta === 0) {
    return { delta: 0, cause: 'none' };
  }
  return { delta, cause: baseline.cause };
}

/**
 * Compute curated category leaderboards (Legit, Bought, Not sure) and the unfiltered All leaderboard.
 *
 * Rules enforced:
 * - Partition active performances by effective classification (honoring performance overrides).
 * - Group accounts within each category by human owner.
 * - Select each player's fastest qualifying performance in that category, using Jagex's
 *   globalRank as tiebreaker.
 * - A player may appear in multiple categories if their accounts have different classifications,
 *   but appears at most once per individual category.
 * - Assign consecutive category-specific ranks (1, 2, 3...).
 * - Attach ALL known accounts owned by that player (across all categories and even outside range).
 */
export function computeLeaderboards(params: {
  asOf: string;
  trackedLimit: number;
  activeAccounts: ActiveTrackedAccount[];
  knownAccounts: Record<string, AccountRecord>;
  curation: CurationFile;
  previousBaseline?: RankBaseline;
}): ComputedLeaderboards {
  const { asOf, trackedLimit, activeAccounts, knownAccounts, curation, previousBaseline } = params;
  const ownerMap = buildAccountOwnerMap(curation);

  // Index active accounts by accountId for quick lookup
  const activeById = new Map<string, ActiveTrackedAccount>();
  for (const a of activeAccounts) {
    activeById.set(a.accountId, a);
  }

  // Helper to build full account detail for any owned account (active or inactive/unobserved)
  const buildAccountDetail = (
    accountId: string,
    mainAccountId: string,
    bestAccountIdInCategory?: string
  ): LeaderboardAccountDetail => {
    const active = activeById.get(accountId);
    const known = knownAccounts[accountId];
    const manualRule = curation.accounts[accountId];

    const rsn = active?.rsn ?? known?.currentRsn ?? manualRule?.labelRsn ?? accountId;
    const previousRsns = active?.previousRsns ?? known?.previousRsns.map((p) => p.rsn) ?? [];
    const timeSeconds = active?.timeSeconds ?? known?.currentTimeSeconds ?? null;
    const exactTimeSeconds = active?.exactTimeSeconds ?? known?.currentExactTimeSeconds ?? null;
    const officialCompletedAt =
      active?.officialCompletedAt ?? known?.currentOfficialCompletedAt ?? null;
    const globalRank = active?.globalRank ?? null;
    const inTrackedRange = Boolean(active);
    const isMain = accountId === mainAccountId;

    const eff = resolveEffectiveClassification(accountId, timeSeconds, officialCompletedAt, curation);

    return {
      accountId,
      rsn,
      previousRsns,
      role: isMain ? 'main' : 'alt',
      isMain,
      globalRank,
      timeSeconds,
      exactTimeSeconds,
      officialCompletedAt,
      inTrackedRange,
      accountClassification: eff.accountClassification,
      effectiveClassification: eff.effectiveClassification,
      hasPerformanceOverride: eff.hasPerformanceOverride,
      autoLegitByThreshold: eff.autoLegitByThreshold,
      isFastestInCategory: accountId === bestAccountIdInCategory,
    };
  };

  // Sort active accounts by official globalRank ascending
  const sortedActive = [...activeAccounts].sort((a, b) => a.globalRank - b.globalRank);

  // Build All tab + partition into category buckets grouped by playerId
  const allEntries: AllLeaderboardEntry[] = [];
  const categoryBestByPlayer: Record<
    Classification,
    Map<
      string,
      {
        playerId: string;
        playerName: string;
        mainAccountId: string;
        ownedAccountIds: string[];
        bestAccount: ActiveTrackedAccount;
        hasPerformanceOverride: boolean;
        autoLegitByThreshold: boolean;
      }
    >
  > = {
    legit: new Map(),
    bought: new Map(),
    not_sure: new Map(),
  };

  for (const active of sortedActive) {
    const eff = resolveEffectiveClassification(
      active.accountId,
      active.timeSeconds,
      active.officialCompletedAt,
      curation
    );
    const owner = resolvePlayerForAccount(active.accountId, active.rsn, ownerMap);

    const searchTokenSet = new Set<string>([
      normalizeRsn(active.rsn),
      normalizeRsn(owner.displayName),
      ...active.previousRsns.map((p) => normalizeRsn(p)),
    ]);

    const isGroupedAlt = !owner.isMain;
    const isMainWithDifferentPlayerName =
      owner.isMain && normalizeRsn(active.rsn) !== normalizeRsn(owner.displayName);

    allEntries.push({
      globalRank: active.globalRank,
      accountId: active.accountId,
      rsn: active.rsn,
      previousRsns: active.previousRsns,
      playerId: owner.playerId,
      playerName: owner.displayName,
      accountRole: owner.isMain ? 'main' : 'alt',
      isGroupedAlt,
      isMainWithDifferentPlayerName,
      timeSeconds: active.timeSeconds,
      exactTimeSeconds: active.exactTimeSeconds ?? null,
      officialCompletedAt: active.officialCompletedAt ?? null,
      accountClassification: eff.accountClassification,
      effectiveClassification: eff.effectiveClassification,
      hasPerformanceOverride: eff.hasPerformanceOverride,
      autoLegitByThreshold: eff.autoLegitByThreshold,
      rankMovement: computeMovement(
        previousBaseline?.allGlobalRanks.get(active.accountId),
        active.globalRank,
        previousBaseline
      ),
      searchTokens: Array.from(searchTokenSet).filter(Boolean),
    });

    // Insert into category bucket, selecting fastest qualifying performance (globalRank tiebreaker)
    const bucket = categoryBestByPlayer[eff.effectiveClassification];
    const existing = bucket.get(owner.playerId);
    if (
      !existing ||
      active.timeSeconds < existing.bestAccount.timeSeconds ||
      (active.timeSeconds === existing.bestAccount.timeSeconds &&
        active.globalRank < existing.bestAccount.globalRank)
    ) {
      bucket.set(owner.playerId, {
        playerId: owner.playerId,
        playerName: owner.displayName,
        mainAccountId: owner.mainAccountId,
        ownedAccountIds: owner.ownedAccountIds,
        bestAccount: active,
        hasPerformanceOverride: eff.hasPerformanceOverride,
        autoLegitByThreshold: eff.autoLegitByThreshold,
      });
    }
  }

  const finalizeCategory = (classification: Classification): CuratedLeaderboardEntry[] => {
    const items = Array.from(categoryBestByPlayer[classification].values()).sort((a, b) => {
      if (a.bestAccount.timeSeconds !== b.bestAccount.timeSeconds) {
        return a.bestAccount.timeSeconds - b.bestAccount.timeSeconds;
      }
      return a.bestAccount.globalRank - b.bestAccount.globalRank;
    });

    return items.map((item, idx) => {
      const categoryRank = idx + 1;
      const allAccounts = item.ownedAccountIds
        .map((id) => buildAccountDetail(id, item.mainAccountId, item.bestAccount.accountId))
        .sort((a, b) => {
          // Main first, then fastest/ranked alts, then unranked alts
          if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
          if (a.inTrackedRange !== b.inTrackedRange) return a.inTrackedRange ? -1 : 1;
          if (a.timeSeconds != null && b.timeSeconds != null && a.timeSeconds !== b.timeSeconds) {
            return a.timeSeconds - b.timeSeconds;
          }
          if (a.globalRank != null && b.globalRank != null && a.globalRank !== b.globalRank) {
            return a.globalRank - b.globalRank;
          }
          return a.rsn.localeCompare(b.rsn);
        });

      const mainDetail = allAccounts.find((a) => a.isMain);
      const mainAccountRsn = mainDetail?.rsn ?? item.bestAccount.rsn;
      const altAccounts = allAccounts.filter((a) => !a.isMain);

      const isAltHoldingBest = item.bestAccount.accountId !== item.mainAccountId;
      const isMainRenamedFromPlayerName =
        !isAltHoldingBest &&
        normalizeRsn(item.bestAccount.rsn) !== normalizeRsn(item.playerName);

      const tokenSet = new Set<string>([normalizeRsn(item.playerName)]);
      for (const acc of allAccounts) {
        tokenSet.add(normalizeRsn(acc.rsn));
        for (const prev of acc.previousRsns) {
          tokenSet.add(normalizeRsn(prev));
        }
      }

      const prevCatRank = previousBaseline?.categoryRanks[classification].get(item.playerId);

      return {
        categoryRank,
        globalRank: item.bestAccount.globalRank,
        playerId: item.playerId,
        playerName: item.playerName,
        mainAccountId: item.mainAccountId,
        mainAccountRsn,
        bestAccountId: item.bestAccount.accountId,
        bestAccountRsn: item.bestAccount.rsn,
        isAltHoldingBest,
        isMainRenamedFromPlayerName,
        timeSeconds: item.bestAccount.timeSeconds,
        exactTimeSeconds: item.bestAccount.exactTimeSeconds ?? null,
        officialCompletedAt: item.bestAccount.officialCompletedAt ?? null,
        classification,
        hasPerformanceOverride: item.hasPerformanceOverride,
        autoLegitByThreshold: item.autoLegitByThreshold,
        altAccounts,
        allAccounts,
        rankMovement: computeMovement(prevCatRank, categoryRank, previousBaseline),
        searchTokens: Array.from(tokenSet).filter(Boolean),
      };
    });
  };

  const legit = finalizeCategory('legit');
  const bought = finalizeCategory('bought');
  const not_sure = finalizeCategory('not_sure');

  return {
    asOf,
    trackedLimit,
    categories: { legit, bought, not_sure },
    all: allEntries,
    counts: {
      legit: legit.length,
      bought: bought.length,
      not_sure: not_sure.length,
      all: allEntries.length,
    },
  };
}
