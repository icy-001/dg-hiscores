import { describe, expect, it } from 'vitest';
import { computeLeaderboards, extractRankBaseline, type ActiveTrackedAccount } from '../src/lib/engine/leaderboard.js';
import type { AccountRecord, CurationFile } from '../src/lib/types.js';

function makeKnown(entries: ActiveTrackedAccount[]): Record<string, AccountRecord> {
  const out: Record<string, AccountRecord> = {};
  for (const e of entries) {
    out[e.accountId] = {
      id: e.accountId,
      currentRsn: e.rsn,
      normalizedCurrentRsn: e.rsn.toLowerCase(),
      previousRsns: e.previousRsns.map((r) => ({
        rsn: r,
        normalizedRsn: r.toLowerCase(),
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-06-01T00:00:00.000Z',
      })),
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-12-01T00:00:00.000Z',
      inTrackedRange: true,
      currentGlobalRank: e.globalRank,
      currentTimeSeconds: e.timeSeconds,
      currentOfficialCompletedAt: e.officialCompletedAt ?? null,
      performances: [],
    };
  }
  return out;
}

describe('Leaderboard computation, grouping, tiebreakers, and classification rules', () => {
  const active: ActiveTrackedAccount[] = [
    { accountId: 'acc_fast_alt', rsn: 'SpeedAlt', previousRsns: ['OldAlt'], globalRank: 1, timeSeconds: 280 },
    { accountId: 'acc_main', rsn: 'MainPlayer', previousRsns: [], globalRank: 2, timeSeconds: 290 },
    { accountId: 'acc_tie_a', rsn: 'Why', previousRsns: [], globalRank: 3, timeSeconds: 316 },
    { accountId: 'acc_tie_b', rsn: 'Skerf', previousRsns: [], globalRank: 4, timeSeconds: 316 },
    { accountId: 'acc_bought_alt', rsn: 'BoughtAlt', previousRsns: [], globalRank: 5, timeSeconds: 320 },
    { accountId: 'acc_override', rsn: 'Redeemed', previousRsns: [], globalRank: 6, timeSeconds: 325 },
    { accountId: 'acc_renamed_main', rsn: 'Bon mi', previousRsns: ['Thok Sick'], globalRank: 7, timeSeconds: 330 },
    { accountId: 'acc_unknown', rsn: 'Mystery', previousRsns: [], globalRank: 8, timeSeconds: 340 },
  ];

  const baseCuration: CurationFile = {
    schemaVersion: 1,
    updatedAt: '2026-12-16T00:00:00.000Z',
    players: [
      {
        id: 'pl_main',
        displayName: 'MainPlayer',
        mainAccountId: 'acc_main',
        accountIds: ['acc_main', 'acc_fast_alt', 'acc_bought_alt'],
      },
      {
        id: 'pl_snow_fi',
        displayName: 'Snow fi',
        mainAccountId: 'acc_renamed_main',
        accountIds: ['acc_renamed_main'],
      },
    ],
    accounts: {
      acc_main: {
        accountId: 'acc_main',
        labelRsn: 'MainPlayer',
        classification: 'legit',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
      acc_fast_alt: {
        accountId: 'acc_fast_alt',
        labelRsn: 'SpeedAlt',
        classification: 'legit',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
      acc_bought_alt: {
        accountId: 'acc_bought_alt',
        labelRsn: 'BoughtAlt',
        classification: 'bought',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
      acc_tie_a: {
        accountId: 'acc_tie_a',
        labelRsn: 'Why',
        classification: 'legit',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
      acc_tie_b: {
        accountId: 'acc_tie_b',
        labelRsn: 'Skerf',
        classification: 'legit',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
      acc_override: {
        accountId: 'acc_override',
        labelRsn: 'Redeemed',
        classification: 'bought',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
        performanceOverrides: [
          {
            id: 'ov_1',
            timeSeconds: 325,
            classification: 'legit',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
        ],
      },
      acc_renamed_main: {
        accountId: 'acc_renamed_main',
        labelRsn: 'Bon mi',
        classification: 'legit',
        classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
      },
    },
    confirmedRenames: [],
    rejectedRenames: [],
  };

  it('groups alts, highlights faster alternate account, preserves tied globalRank order, and defaults unknown accounts to Not sure', () => {
    const board = computeLeaderboards({
      asOf: '2026-12-16T00:00:00.000Z',
      trackedLimit: 1000,
      activeAccounts: active,
      knownAccounts: makeKnown(active),
      curation: baseCuration,
    });

    // Legit: MainPlayer (via SpeedAlt #1), Why (#3), Skerf (#4), Redeemed (#6 via override), Snow fi (Main: Bon mi #7)
    expect(board.counts).toEqual({ legit: 5, bought: 1, not_sure: 1, all: 8 });

    const legit1 = board.categories.legit[0]!;
    expect(legit1.categoryRank).toBe(1);
    expect(legit1.playerName).toBe('MainPlayer');
    expect(legit1.mainAccountId).toBe('acc_main');
    expect(legit1.mainAccountRsn).toBe('MainPlayer');
    expect(legit1.bestAccountRsn).toBe('SpeedAlt');
    expect(legit1.isAltHoldingBest).toBe(true);
    expect(legit1.isMainRenamedFromPlayerName).toBe(false);
    expect(legit1.globalRank).toBe(1);
    expect(legit1.timeSeconds).toBe(280);
    // altAccounts strictly contains true alts (non-main accounts), while allAccounts lists Main + Alts with explicit roles
    expect(legit1.altAccounts.map((a) => a.rsn).sort()).toEqual(['BoughtAlt', 'SpeedAlt']);
    expect(legit1.allAccounts.find((a) => a.accountId === 'acc_main')!.role).toBe('main');
    expect(legit1.allAccounts.find((a) => a.accountId === 'acc_fast_alt')!.role).toBe('alt');
    // Search tokens include previous names and alts
    expect(legit1.searchTokens).toContain('oldalt');
    expect(legit1.searchTokens).toContain('boughtalt');

    // Tied 316s: Why (#3) strictly ahead of Skerf (#4) via Jagex globalRank tiebreaker
    expect(board.categories.legit[1]!.playerName).toBe('Why');
    expect(board.categories.legit[1]!.categoryRank).toBe(2);
    expect(board.categories.legit[2]!.playerName).toBe('Skerf');
    expect(board.categories.legit[2]!.categoryRank).toBe(3);

    // Performance override places Redeemed (default Bought, 325s overridden Legit) in Legit #4
    const redeemed = board.categories.legit[3]!;
    expect(redeemed.playerName).toBe('Redeemed');
    expect(redeemed.hasPerformanceOverride).toBe(true);
    expect(redeemed.allAccounts[0]!.accountClassification).toBe('bought');
    expect(redeemed.allAccounts[0]!.effectiveClassification).toBe('legit');

    // Main whose current RSN ("Bon mi") differs from known player name ("Snow fi") is NOT flagged as an alt!
    const snowFi = board.categories.legit[4]!;
    expect(snowFi.playerName).toBe('Snow fi');
    expect(snowFi.mainAccountRsn).toBe('Bon mi');
    expect(snowFi.bestAccountRsn).toBe('Bon mi');
    expect(snowFi.isAltHoldingBest).toBe(false);
    expect(snowFi.isMainRenamedFromPlayerName).toBe(true);
    expect(snowFi.altAccounts).toHaveLength(0);

    // Mixed classifications under one owner: MainPlayer ALSO appears once in Bought (via BoughtAlt)
    expect(board.categories.bought).toHaveLength(1);
    expect(board.categories.bought[0]!.playerName).toBe('MainPlayer');
    expect(board.categories.bought[0]!.bestAccountRsn).toBe('BoughtAlt');
    expect(board.categories.bought[0]!.isAltHoldingBest).toBe(true);
    expect(board.categories.bought[0]!.categoryRank).toBe(1);

    // Unknown account defaults to Not sure without any manual curation record
    expect(board.categories.not_sure).toHaveLength(1);
    expect(board.categories.not_sure[0]!.playerName).toBe('Mystery');

    // All tab retains all 8 accounts in exact original globalRank order with accurate Main vs Alt roles
    expect(board.all.map((a) => a.globalRank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const bonMiAll = board.all.find((a) => a.accountId === 'acc_renamed_main')!;
    expect(bonMiAll.accountRole).toBe('main');
    expect(bonMiAll.isGroupedAlt).toBe(false);
    expect(bonMiAll.isMainWithDifferentPlayerName).toBe(true);
    const speedAltAll = board.all.find((a) => a.accountId === 'acc_fast_alt')!;
    expect(speedAltAll.accountRole).toBe('alt');
    expect(speedAltAll.isGroupedAlt).toBe(true);
  });

  it('recalculates consecutive category ranks cleanly after reclassification and tags movement cause', () => {
    const before = computeLeaderboards({
      asOf: '2026-12-16T00:00:00.000Z',
      trackedLimit: 1000,
      activeAccounts: active,
      knownAccounts: makeKnown(active),
      curation: baseCuration,
    });

    // Reclassify Why (#2 Legit) -> Bought
    const afterCuration = structuredClone(baseCuration);
    afterCuration.accounts.acc_tie_a!.classification = 'bought';

    const after = computeLeaderboards({
      asOf: '2026-12-16T01:00:00.000Z',
      trackedLimit: 1000,
      activeAccounts: active,
      knownAccounts: makeKnown(active),
      curation: afterCuration,
      previousBaseline: extractRankBaseline(before, 'reclassification'),
    });

    expect(after.categories.legit.map((r) => [r.categoryRank, r.playerName])).toEqual([
      [1, 'MainPlayer'],
      [2, 'Skerf'],
      [3, 'Redeemed'],
      [4, 'Snow fi'],
    ]);
    // Skerf moved up +1 specifically due to reclassification
    expect(after.categories.legit[1]!.rankMovement).toEqual({
      delta: 1,
      cause: 'reclassification',
    });
    // Why is now #1 in Bought (316s beats BoughtAlt 320s)
    expect(after.categories.bought.map((r) => eName(r))).toEqual(['Why', 'MainPlayer']);
  });

  it('applies Bought and Not sure only to floor times <= 6:15 (375s) and treats > 6:15 automatically as Legit', () => {
    const thresholdEntries: ActiveTrackedAccount[] = [
      { accountId: 'acc_375_unsure', rsn: 'CutoffUnsure', previousRsns: [], globalRank: 1, timeSeconds: 375 }, // 6:15 exact -> Not sure
      { accountId: 'acc_375_bought', rsn: 'CutoffBought', previousRsns: [], globalRank: 2, timeSeconds: 375 }, // 6:15 exact -> Bought
      { accountId: 'acc_376_unsure', rsn: 'SlowUnsure', previousRsns: [], globalRank: 3, timeSeconds: 376 },   // 6:16 -> Auto Legit
      { accountId: 'acc_376_bought', rsn: 'SlowBought', previousRsns: [], globalRank: 4, timeSeconds: 376 },   // 6:16 -> Auto Legit even if marked bought
    ];

    const cur: CurationFile = {
      schemaVersion: 1,
      updatedAt: '2026-12-16T00:00:00.000Z',
      players: [],
      accounts: {
        acc_375_bought: {
          accountId: 'acc_375_bought',
          labelRsn: 'CutoffBought',
          classification: 'bought',
          classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
        },
        acc_376_bought: {
          accountId: 'acc_376_bought',
          labelRsn: 'SlowBought',
          classification: 'bought',
          classificationUpdatedAt: '2026-12-16T00:00:00.000Z',
          performanceOverrides: [
            {
              id: 'ov_slow',
              timeSeconds: 376,
              classification: 'bought',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
        },
      },
      confirmedRenames: [],
      rejectedRenames: [],
    };

    const board = computeLeaderboards({
      asOf: '2026-12-16T00:00:00.000Z',
      trackedLimit: 1000,
      activeAccounts: thresholdEntries,
      knownAccounts: makeKnown(thresholdEntries),
      curation: cur,
    });

    // At 6:15 (375s), Bought & Not sure apply
    expect(board.categories.not_sure.map((r) => r.playerName)).toEqual(['CutoffUnsure']);
    expect(board.categories.bought.map((r) => r.playerName)).toEqual(['CutoffBought']);

    // At 6:16 (376s), both automatically resolve to Legit
    expect(board.categories.legit.map((r) => r.playerName)).toEqual(['SlowUnsure', 'SlowBought']);
    expect(board.categories.legit.every((r) => r.autoLegitByThreshold === true)).toBe(true);

    // If SlowUnsure later improves from 6:16 (376s) -> 6:10 (370s <= 6:15), it moves into Not sure for review
    const improvedEntries = thresholdEntries.map((e) =>
      e.accountId === 'acc_376_unsure' ? { ...e, globalRank: 1, timeSeconds: 370 } : { ...e, globalRank: e.globalRank + 1 }
    );
    const afterImproved = computeLeaderboards({
      asOf: '2026-12-17T00:00:00.000Z',
      trackedLimit: 1000,
      activeAccounts: improvedEntries,
      knownAccounts: makeKnown(improvedEntries),
      curation: cur,
    });
    expect(afterImproved.categories.not_sure.map((r) => r.playerName)).toEqual([
      'SlowUnsure',
      'CutoffUnsure',
    ]);
    expect(afterImproved.categories.legit.map((r) => r.playerName)).toEqual(['SlowBought']);
  });
});

function eName(r: { playerName: string }): string {
  return r.playerName;
}
