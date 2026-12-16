import { formatExactFloorTime, formatFloorTime, formatUtcTimestamp, normalizeRsn } from '../normalize.js';
import type {
  CurationFile,
  RenameConfidenceLevel,
  RenameSuggestion,
} from '../types.js';

export interface SnapshotIdentityEntry {
  accountId: string;
  rsn: string;
  normalizedRsn: string;
  globalRank: number;
  timeSeconds: number;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
  jagexGroupId?: number | null;
}

function classifyScore(score: number, ambiguousWithCount: number): RenameConfidenceLevel {
  if (score >= 90 && ambiguousWithCount === 0) return 'very_high';
  if (score >= 65 && ambiguousWithCount === 0) return 'high';
  if (score >= 40) return 'medium';
  return 'low';
}

/**
 * Find the nearest unchanged backbone neighbors immediately above and below an entry.
 * Unchanged backbone = accounts present in both snapshots whose floor time did NOT change,
 * eliminating distortion caused by unrelated players improving their times between snapshots.
 */
function findBackboneAnchors(
  entries: SnapshotIdentityEntry[],
  index: number,
  unchangedAccountIds: Set<string>
): { above: string | null; below: string | null } {
  let above: string | null = null;
  for (let i = index - 1; i >= 0; i--) {
    if (unchangedAccountIds.has(entries[i]!.accountId)) {
      above = entries[i]!.accountId;
      break;
    }
  }
  let below: string | null = null;
  for (let i = index + 1; i < entries.length; i++) {
    if (unchangedAccountIds.has(entries[i]!.accountId)) {
      below = entries[i]!.accountId;
      break;
    }
  }
  return { above, below };
}

/**
 * Find relative slot among unchanged accounts sharing the same integer timeSeconds.
 */
function findTieGroupSlot(
  entries: SnapshotIdentityEntry[],
  index: number,
  timeSeconds: number,
  unchangedAccountIds: Set<string>
): {
  prevPeer: string | null;
  nextPeer: string | null;
  unchangedBeforeCount: number;
  unchangedTotalInTie: number;
} {
  let prevPeer: string | null = null;
  let nextPeer: string | null = null;
  let unchangedBeforeCount = 0;
  let unchangedTotalInTie = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.timeSeconds !== timeSeconds) continue;
    if (!unchangedAccountIds.has(e.accountId)) continue;
    unchangedTotalInTie += 1;
    if (i < index) {
      unchangedBeforeCount += 1;
      prevPeer = e.accountId;
    } else if (i > index && nextPeer === null) {
      nextPeer = e.accountId;
    }
  }

  return { prevPeer, nextPeer, unchangedBeforeCount, unchangedTotalInTie };
}

/**
 * Detect potential account renames between two consecutive resolved snapshots.
 *
 * Never auto-merges identities. Produces explainable suggestions with confidence scores
 * accounting for:
 *  - Disappearing & appearing accounts
 *  - Jagex record IDs & official completion timestamps (when available from API)
 *  - Identical floor times (tick-exact and integer seconds)
 *  - Relative ordering within tied floor times
 *  - Unchanged neighboring accounts after filtering out unrelated PB improvements
 *  - Ambiguity when multiple accounts share the same floor time
 *  - Cutoff proximity (accounts near bottom of tracked range naturally dropping out)
 */
export function detectRenameSuggestions(params: {
  previousEntries: SnapshotIdentityEntry[];
  currentEntries: SnapshotIdentityEntry[];
  curation: CurationFile;
  detectedAt: string;
}): RenameSuggestion[] {
  const { previousEntries, currentEntries, curation, detectedAt } = params;

  if (previousEntries.length === 0 || currentEntries.length === 0) {
    return [];
  }

  const prevSorted = [...previousEntries].sort((a, b) => a.globalRank - b.globalRank);
  const currSorted = [...currentEntries].sort((a, b) => a.globalRank - b.globalRank);

  const prevById = new Map(prevSorted.map((e, i) => [e.accountId, { entry: e, index: i }]));
  const currById = new Map(currSorted.map((e, i) => [e.accountId, { entry: e, index: i }]));

  // Unchanged backbone: accounts present in both snapshots with unchanged integer timeSeconds
  const unchangedIds = new Set<string>();
  const rsnById = new Map<string, string>();
  for (const e of prevSorted) {
    rsnById.set(e.accountId, e.rsn);
    const curr = currById.get(e.accountId);
    if (curr && curr.entry.timeSeconds === e.timeSeconds) {
      unchangedIds.add(e.accountId);
    }
  }

  const disappeared: Array<{ entry: SnapshotIdentityEntry; index: number }> = [];
  for (let i = 0; i < prevSorted.length; i++) {
    const e = prevSorted[i]!;
    if (!currById.has(e.accountId)) {
      disappeared.push({ entry: e, index: i });
    }
  }

  const appeared: Array<{ entry: SnapshotIdentityEntry; index: number }> = [];
  for (let i = 0; i < currSorted.length; i++) {
    const e = currSorted[i]!;
    if (!prevById.has(e.accountId)) {
      appeared.push({ entry: e, index: i });
    }
  }

  if (disappeared.length === 0 || appeared.length === 0) {
    return [];
  }

  // Build rejection lookup
  const rejectedPairs = new Set<string>();
  for (const rej of curation.rejectedRenames) {
    rejectedPairs.add(`${rej.fromAccountId}::${rej.toAccountId}`);
    rejectedPairs.add(`${normalizeRsn(rej.fromRsn)}::${normalizeRsn(rej.toRsn)}`);
  }

  // Determine tracked cutoff time to detect natural bottom-of-range dropouts
  const prevMaxTime = prevSorted[prevSorted.length - 1]!.timeSeconds;
  const currMaxTime = currSorted[currSorted.length - 1]!.timeSeconds;
  const cutoffTime = Math.min(prevMaxTime, currMaxTime);

  // Count how many disappeared & appeared accounts share each floor time
  const disappearedByTime = new Map<number, number>();
  for (const d of disappeared) {
    disappearedByTime.set(d.entry.timeSeconds, (disappearedByTime.get(d.entry.timeSeconds) ?? 0) + 1);
  }
  const appearedByTime = new Map<number, number>();
  for (const a of appeared) {
    appearedByTime.set(a.entry.timeSeconds, (appearedByTime.get(a.entry.timeSeconds) ?? 0) + 1);
  }

  const rawSuggestions: RenameSuggestion[] = [];

  for (const d of disappeared) {
    const from = d.entry;
    const prevAnchors = findBackboneAnchors(prevSorted, d.index, unchangedIds);
    const prevTie = findTieGroupSlot(prevSorted, d.index, from.timeSeconds, unchangedIds);

    for (const a of appeared) {
      const to = a.entry;

      // Skip rejected pairs or identical normalized RSNs
      if (
        rejectedPairs.has(`${from.accountId}::${to.accountId}`) ||
        rejectedPairs.has(`${from.normalizedRsn}::${to.normalizedRsn}`) ||
        from.normalizedRsn === to.normalizedRsn
      ) {
        continue;
      }

      const jagexGroupIdMatch =
        from.jagexGroupId != null &&
        to.jagexGroupId != null &&
        from.jagexGroupId === to.jagexGroupId;

      const sameIntTime = from.timeSeconds === to.timeSeconds;

      // Never suggest unrelated different floor times unless Jagex record ID itself matches
      if (!sameIntTime && !jagexGroupIdMatch) {
        continue;
      }

      let score = 0;
      const reasons: string[] = [];

      if (jagexGroupIdMatch) {
        score += 75;
        reasons.push(`Matching Jagex record ID (#${from.jagexGroupId})`);
      }

      const sameOfficialTime =
        Boolean(from.officialCompletedAt) &&
        Boolean(to.officialCompletedAt) &&
        from.officialCompletedAt === to.officialCompletedAt;

      if (sameOfficialTime) {
        score += 55;
        reasons.push(
          `Identical Jagex completion timestamp (${formatUtcTimestamp(from.officialCompletedAt)})`
        );
      }

      if (sameIntTime) {
        const sameExact =
          from.exactTimeSeconds != null &&
          to.exactTimeSeconds != null &&
          from.exactTimeSeconds === to.exactTimeSeconds;
        if (sameExact) {
          score += 30;
          reasons.push(`Identical tick-exact floor time (${formatExactFloorTime(from.exactTimeSeconds)})`);
        } else {
          score += 25;
          reasons.push(`Identical floor time (${formatFloorTime(from.timeSeconds)})`);
        }
      } else if (jagexGroupIdMatch) {
        reasons.push(
          `Floor time changed from ${formatFloorTime(from.timeSeconds)} to ${formatFloorTime(to.timeSeconds)} while keeping Jagex record ID`
        );
      }

      // Check unchanged backbone neighbors (accounts for unrelated players improving times!)
      const currAnchors = findBackboneAnchors(currSorted, a.index, unchangedIds);
      const aboveMatches = prevAnchors.above !== null && prevAnchors.above === currAnchors.above;
      const belowMatches = prevAnchors.below !== null && prevAnchors.below === currAnchors.below;

      if (aboveMatches && belowMatches) {
        score += 25;
        reasons.push(
          `Between the exact same unchanged neighbors (${rsnById.get(prevAnchors.above!)} above, ${rsnById.get(prevAnchors.below!)} below)`
        );
      } else if (aboveMatches) {
        score += 12;
        reasons.push(`Immediately below the same unchanged neighbor (${rsnById.get(prevAnchors.above!)})`);
      } else if (belowMatches) {
        score += 12;
        reasons.push(`Immediately above the same unchanged neighbor (${rsnById.get(prevAnchors.below!)})`);
      }

      // Check relative ordering within tied floor times
      if (sameIntTime && prevTie.unchangedTotalInTie > 0) {
        const currTie = findTieGroupSlot(currSorted, a.index, to.timeSeconds, unchangedIds);
        const sameTieSlot =
          prevTie.unchangedBeforeCount === currTie.unchangedBeforeCount &&
          prevTie.prevPeer === currTie.prevPeer &&
          prevTie.nextPeer === currTie.nextPeer;

        if (sameTieSlot) {
          score += 20;
          const peerDesc = [
            prevTie.prevPeer ? `after ${rsnById.get(prevTie.prevPeer)}` : 'first in tie group',
            prevTie.nextPeer ? `before ${rsnById.get(prevTie.nextPeer)}` : 'last in tie group',
          ].join(', ');
          reasons.push(
            `Matches relative position inside ${formatFloorTime(from.timeSeconds)} tie group (${peerDesc})`
          );
        } else if (currTie.unchangedTotalInTie > 0) {
          score -= 10;
          reasons.push(
            `Relative position inside ${formatFloorTime(from.timeSeconds)} tie group shifted`
          );
        }
      }

      // Natural cutoff dropout caution
      if (!jagexGroupIdMatch && !sameOfficialTime && from.timeSeconds >= cutoffTime - 1) {
        score -= 15;
        reasons.push(
          `Near tracked range cutoff (${formatFloorTime(cutoffTime)}); disappearance may be a natural dropout`
        );
      }

      // Ambiguity check: other candidates at the exact same time when no unique ID/timestamp distinguishes
      const sameTimeDisappeared = disappearedByTime.get(from.timeSeconds) ?? 1;
      const sameTimeAppeared = appearedByTime.get(to.timeSeconds) ?? 1;
      const ambiguousWithCount =
        jagexGroupIdMatch || sameOfficialTime
          ? 0
          : Math.max(sameTimeDisappeared - 1, sameTimeAppeared - 1);

      if (ambiguousWithCount > 0) {
        score -= Math.min(25, ambiguousWithCount * 12);
        reasons.push(
          `Ambiguous: ${sameTimeDisappeared} disappeared and ${sameTimeAppeared} appeared accounts share ${formatFloorTime(from.timeSeconds)} — review carefully`
        );
      }

      const clampedScore = Math.max(0, Math.min(100, score));
      if (clampedScore < 20) {
        continue;
      }

      rawSuggestions.push({
        id: `ren_${from.accountId}_${to.accountId}`,
        detectedAt,
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        fromRsn: from.rsn,
        toRsn: to.rsn,
        fromTimeSeconds: from.timeSeconds,
        toTimeSeconds: to.timeSeconds,
        fromGlobalRank: from.globalRank,
        toGlobalRank: to.globalRank,
        score: clampedScore,
        confidence: classifyScore(clampedScore, ambiguousWithCount),
        reasons,
        ambiguousWithCount,
        jagexGroupIdMatch,
      });
    }
  }

  return rawSuggestions.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.fromGlobalRank - b.fromGlobalRank;
  });
}
