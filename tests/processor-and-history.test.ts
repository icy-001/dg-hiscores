import { describe, expect, it } from 'vitest';
import { computeSnapshotDataHash } from '../src/lib/acquisition/fetcher.js';
import { confirmRename, setAccountClassification } from '../src/lib/admin-mutations.js';
import { buildRecentChangesFeed, reconstructLeaderboardAt } from '../src/lib/engine/history.js';
import {
  applyConfirmedRenames,
  createEmptyHistory,
  createEmptyRegistry,
  processSnapshot,
  recordCurationDiffEvents,
} from '../src/lib/engine/processor.js';
import { normalizeRsn } from '../src/lib/normalize.js';
import type { CurationFile, RawHiscoreEntry, RawSnapshot } from '../src/lib/types.js';

function makeSnapshot(
  fetchedAt: string,
  rows: Array<{ rank: number; rsn: string; time: number; groupId?: number; completedAt?: string }>,
  limit = 5
): RawSnapshot {
  const entries: RawHiscoreEntry[] = rows.map((r) => ({
    globalRank: r.rank,
    rsn: r.rsn,
    normalizedRsn: normalizeRsn(r.rsn),
    timeSeconds: r.time,
    officialCompletedAt: r.completedAt ?? null,
    jagexGroupId: r.groupId ?? null,
  }));
  return {
    schemaVersion: 1,
    source: 'api',
    sourceUrl: 'https://secure.runescape.com/m=group_hiscores/v1/groups',
    fetchedAt,
    dataHash: computeSnapshotDataHash(entries),
    trackedLimit: limit,
    totalOfficialEntries: 500,
    entries,
  };
}

describe('Snapshot processing, idempotency, renames, reused RSNs, range leave/re-enter, and historical reconstruction', () => {
  it('processes snapshots idempotently when given identical data twice', () => {
    const curation: CurationFile = {
      schemaVersion: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
      players: [],
      accounts: {},
      confirmedRenames: [],
      rejectedRenames: [],
    };
    const snap1 = makeSnapshot('2026-12-01T00:00:00.000Z', [
      { rank: 1, rsn: 'Alpha', time: 280 },
      { rank: 2, rsn: 'Bravo', time: 290 },
      { rank: 3, rsn: 'Charlie', time: 300 },
    ], 3);

    const run1 = processSnapshot({
      snapshot: snap1,
      previousSnapshot: null,
      registry: createEmptyRegistry('2026-12-01T00:00:00.000Z'),
      history: createEmptyHistory(),
      curation,
    });
    expect(run1.changed).toBe(true);
    expect(run1.history.checkpoints).toHaveLength(1);
    expect(run1.history.syncs).toHaveLength(1);

    // Repeat with identical data at later timestamp
    const snap1Again = makeSnapshot('2026-12-01T06:00:00.000Z', [
      { rank: 1, rsn: 'Alpha', time: 280 },
      { rank: 2, rsn: 'Bravo', time: 290 },
      { rank: 3, rsn: 'Charlie', time: 300 },
    ], 3);

    const run2 = processSnapshot({
      snapshot: snap1Again,
      previousSnapshot: snap1,
      registry: run1.registry,
      history: run1.history,
      curation,
    });
    expect(run2.changed).toBe(false);
    expect(run2.eventsAdded).toBe(0);
    expect(run2.history.events).toHaveLength(0);
    expect(run2.history.syncs).toHaveLength(1);
  });

  it('preserves permanent ID, ownership, classification, overrides, and history across manual rename (when no Jagex ID is available) AND isolates reused old RSNs', () => {
    let curation: CurationFile = {
      schemaVersion: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
      players: [
        { id: 'pl_joris', displayName: 'Joris', mainAccountId: 'acc_joris', accountIds: ['acc_joris', 'acc_alt'] },
      ],
      accounts: {
        acc_joris: {
          accountId: 'acc_joris',
          labelRsn: 'Joris',
          knownRsns: ['Joris'],
          classification: 'legit',
          classificationUpdatedAt: '2026-12-01T00:00:00.000Z',
        },
        acc_alt: {
          accountId: 'acc_alt',
          labelRsn: 'OldAltName',
          knownRsns: ['OldAltName'],
          classification: 'legit',
          classificationUpdatedAt: '2026-12-01T00:00:00.000Z',
        },
      },
      confirmedRenames: [],
      rejectedRenames: [],
    };

    // No jagexGroupId (e.g. HTML source) — never auto-merges on equal time alone
    const t0 = '2026-12-01T00:00:00.000Z';
    const snap0 = makeSnapshot(t0, [
      { rank: 1, rsn: 'Joris', time: 290 },
      { rank: 2, rsn: 'OldAltName', time: 300 },
      { rank: 3, rsn: 'Other', time: 310 },
    ], 3);

    const r0 = processSnapshot({
      snapshot: snap0,
      previousSnapshot: null,
      registry: createEmptyRegistry(t0),
      history: createEmptyHistory(),
      curation,
    });

    // At T1, OldAltName renames to FreshAltName (provisional until manually confirmed)
    const t1 = '2026-12-02T00:00:00.000Z';
    const snap1 = makeSnapshot(t1, [
      { rank: 1, rsn: 'Joris', time: 290 },
      { rank: 2, rsn: 'FreshAltName', time: 300 },
      { rank: 3, rsn: 'Other', time: 310 },
    ], 3);

    const r1 = processSnapshot({
      snapshot: snap1,
      previousSnapshot: snap0,
      registry: r0.registry,
      history: r0.history,
      curation,
    });

    // Suggestion detected, NOT auto-merged based only on equal times
    expect(r1.suggestions.suggestions).toHaveLength(1);
    expect(r1.registry.accounts.acc_alt!.inTrackedRange).toBe(false);

    // Curator confirms the rename at T2
    const t2 = '2026-12-02T01:00:00.000Z';
    curation = confirmRename(
      curation,
      { accountId: 'acc_alt', fromRsn: 'OldAltName', toRsn: 'FreshAltName' },
      t2
    );

    const mergedReg = structuredClone(r1.registry);
    const mergedHist = structuredClone(r1.history);
    const { appliedCount } = applyConfirmedRenames({
      registry: mergedReg,
      history: mergedHist,
      curation,
    });
    expect(appliedCount).toBe(1);
    expect(mergedReg.accounts.acc_alt!.currentRsn).toBe('FreshAltName');
    expect(mergedReg.accounts.acc_alt!.previousRsns.map((p) => p.rsn)).toEqual(['OldAltName']);
    expect(mergedReg.accounts.acc_alt!.inTrackedRange).toBe(true);
    expect(curation.accounts.acc_alt!.classification).toBe('legit');
    expect(curation.players[0]!.accountIds).toContain('acc_alt');

    // At T3, a completely different player reuses the old name "OldAltName"
    const t3 = '2026-12-03T00:00:00.000Z';
    const snap3 = makeSnapshot(t3, [
      { rank: 1, rsn: 'Joris', time: 290 },
      { rank: 2, rsn: 'FreshAltName', time: 300 },
      { rank: 3, rsn: 'OldAltName', time: 305 },
    ], 3);

    const r3 = processSnapshot({
      snapshot: snap3,
      previousSnapshot: snap1,
      registry: mergedReg,
      history: mergedHist,
      curation,
    });

    // Find the new account holding reused "OldAltName" — must NOT be acc_alt!
    const reusedAcc = Object.values(r3.registry.accounts).find(
      (a) => !a.mergedInto && a.normalizedCurrentRsn === 'oldaltname'
    )!;
    expect(reusedAcc).toBeDefined();
    expect(reusedAcc.id).not.toBe('acc_alt');
    expect(curation.accounts[reusedAcc.id]).toBeUndefined(); // Defaults to Not sure!
    expect(r3.registry.accounts.acc_alt!.currentRsn).toBe('FreshAltName');
  });

  it('automatically tracks renames (and simultaneous PB improvements) via persistent jagexGroupId while isolating reused names', () => {
    const t0 = '2026-12-16T00:00:00.000Z';
    const curation: CurationFile = {
      schemaVersion: 1,
      updatedAt: t0,
      players: [],
      accounts: {
        acc_glue: {
          accountId: 'acc_glue',
          labelRsn: 'Glue',
          knownRsns: ['Glue'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
      },
      confirmedRenames: [],
      rejectedRenames: [],
    };

    const snap0 = makeSnapshot(
      t0,
      [
        { rank: 1, rsn: 'Glue', time: 291, groupId: 246583, completedAt: '2026-08-03T01:24:32.000Z' },
        { rank: 2, rsn: 'Gold Diamond', time: 408, groupId: 277823 },
      ],
      2
    );

    const r0 = processSnapshot({
      snapshot: snap0,
      previousSnapshot: null,
      registry: createEmptyRegistry(t0),
      history: createEmptyHistory(),
      curation,
    });

    // At T1: Glue renames to Dan (same jagexGroupId 246583), Gold Diamond renames to Stay at Home AND improves PB to 387s (same jagexGroupId 277823)
    const t1 = '2026-12-24T00:00:00.000Z';
    const snap1 = makeSnapshot(
      t1,
      [
        { rank: 1, rsn: 'Dan', time: 291, groupId: 246583, completedAt: '2026-08-03T01:24:32.000Z' },
        { rank: 2, rsn: 'Stay at Home', time: 387, groupId: 277823 },
      ],
      2
    );

    const r1 = processSnapshot({
      snapshot: snap1,
      previousSnapshot: snap0,
      registry: r0.registry,
      history: r0.history,
      curation,
    });

    expect(r1.autoRenamesCount).toBe(2);
    expect(r1.registry.accounts.acc_glue!.currentRsn).toBe('Dan');
    expect(r1.registry.accounts.acc_glue!.previousRsns.map((p) => p.rsn)).toEqual(['Glue']);
    expect(r1.registry.accounts.acc_glue!.inTrackedRange).toBe(true);
    expect(r1.history.events.some((e) => e.type === 'renamed' && e.accountId === 'acc_glue' && e.confirmedBy === 'jagex_id')).toBe(true);
    expect(r1.history.events.some((e) => e.type === 'pb_improved' && e.newTimeSeconds === 387)).toBe(true);

    // At T2: A totally different account (different jagexGroupId 999999) takes the old name "Glue"
    const t2 = '2026-12-25T00:00:00.000Z';
    const snap2 = makeSnapshot(
      t2,
      [
        { rank: 1, rsn: 'Dan', time: 291, groupId: 246583, completedAt: '2026-08-03T01:24:32.000Z' },
        { rank: 2, rsn: 'Glue', time: 350, groupId: 999999 },
      ],
      2
    );

    const r2 = processSnapshot({
      snapshot: snap2,
      previousSnapshot: snap1,
      registry: r1.registry,
      history: r1.history,
      curation,
    });

    const newGlue = Object.values(r2.registry.accounts).find(
      (a) => !a.mergedInto && a.currentRsn === 'Glue'
    )!;
    expect(newGlue).toBeDefined();
    expect(newGlue.id).not.toBe('acc_glue');
    expect(r2.registry.accounts.acc_glue!.currentRsn).toBe('Dan');

    // Reconstructed leaderboard at T2 keeps Dan (acc_glue) as Legit #1 and puts reused "Glue" in Not sure!
    const boardT2 = reconstructLeaderboardAt(r2.history, t2, curation)!;
    expect(boardT2.categories.legit.map((e) => e.playerName)).toEqual(['Dan']);
    expect(boardT2.categories.not_sure.map((e) => e.playerName)).toEqual(['Glue']);

    // Recent changes feed classifies > 6:15 renamed accounts (Stay at Home, 387s) as Legit, NOT Not sure!
    const feed = buildRecentChangesFeed(r1.history, curation);
    const stayRename = feed.find((f) => f.type === 'renamed' && f.toRsn === 'Stay at Home')!;
    expect(stayRename).toBeDefined();
    expect(stayRename.classification).toBe('legit');
  });

  it('tracks accounts leaving and re-entering the tracked range and reconstructs historical leaderboards accurately', () => {
    const t0 = '2026-12-01T00:00:00.000Z';
    let curation: CurationFile = {
      schemaVersion: 1,
      updatedAt: t0,
      players: [],
      accounts: {
        acc_alpha: {
          accountId: 'acc_alpha',
          labelRsn: 'Alpha',
          knownRsns: ['Alpha'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
        acc_bravo: {
          accountId: 'acc_bravo',
          labelRsn: 'Bravo',
          knownRsns: ['Bravo'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
        acc_charlie: {
          accountId: 'acc_charlie',
          labelRsn: 'Charlie',
          knownRsns: ['Charlie'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
      },
      confirmedRenames: [],
      rejectedRenames: [],
    };

    const snap0 = makeSnapshot(t0, [
      { rank: 1, rsn: 'Alpha', time: 280 },
      { rank: 2, rsn: 'Bravo', time: 290 },
      { rank: 3, rsn: 'Charlie', time: 300 },
    ], 3);

    const r0 = processSnapshot({
      snapshot: snap0,
      previousSnapshot: null,
      registry: createEmptyRegistry(t0),
      history: createEmptyHistory(),
      curation,
    });

    // T1: Delta enters at #2 (285s), pushing Charlie out of top 3 (left_range!)
    const t1 = '2026-12-02T00:00:00.000Z';
    const snap1 = makeSnapshot(t1, [
      { rank: 1, rsn: 'Alpha', time: 280 },
      { rank: 2, rsn: 'Delta', time: 285 },
      { rank: 3, rsn: 'Bravo', time: 290 },
    ], 3);

    const r1 = processSnapshot({
      snapshot: snap1,
      previousSnapshot: snap0,
      registry: r0.registry,
      history: r0.history,
      curation,
    });
    expect(r1.leftRangeCount).toBe(1);
    expect(r1.registry.accounts.acc_charlie!.inTrackedRange).toBe(false);

    // T2: Curator reclassifies Alpha -> Bought
    const t2 = '2026-12-02T12:00:00.000Z';
    curation = setAccountClassification(curation, 'acc_alpha', 'Alpha', 'bought', t2);
    const hist2 = structuredClone(r1.history);
    const diffEvs = recordCurationDiffEvents({
      registry: r1.registry,
      history: hist2,
      curation,
      timestamp: t2,
    });
    expect(diffEvs).toHaveLength(1);
    expect(diffEvs[0]!.type).toBe('classification_changed');

    // T3: Charlie improves PB to 275s and RE-ENTERS the tracked range at #1!
    const t3 = '2026-12-03T00:00:00.000Z';
    const snap3 = makeSnapshot(t3, [
      { rank: 1, rsn: 'Charlie', time: 275 },
      { rank: 2, rsn: 'Alpha', time: 280 },
      { rank: 3, rsn: 'Delta', time: 285 },
    ], 3);

    const r3 = processSnapshot({
      snapshot: snap3,
      previousSnapshot: snap1,
      registry: r1.registry,
      history: hist2,
      curation,
    });

    expect(r3.registry.accounts.acc_charlie!.inTrackedRange).toBe(true);
    expect(r3.registry.accounts.acc_charlie!.currentTimeSeconds).toBe(275);
    expect(r3.history.events.some((e) => e.type === 'entered_range' && e.accountId === 'acc_charlie')).toBe(true);
    expect(r3.history.events.some((e) => e.type === 'pb_improved' && e.accountId === 'acc_charlie')).toBe(true);

    // Reconstruct leaderboard at T0: Alpha, Bravo, Charlie all Legit
    const boardT0 = reconstructLeaderboardAt(r3.history, t0, curation)!;
    expect(boardT0.categories.legit.map((e) => e.playerName)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(boardT0.categories.bought).toHaveLength(0);

    // Reconstruct leaderboard at T1: Charlie left range; Alpha & Bravo Legit, Delta Not sure
    const boardT1 = reconstructLeaderboardAt(r3.history, t1, curation)!;
    expect(boardT1.categories.legit.map((e) => e.playerName)).toEqual(['Alpha', 'Bravo']);
    expect(boardT1.categories.not_sure.map((e) => e.playerName)).toEqual(['Delta']);

    // Reconstruct leaderboard at T2: Alpha moved to Bought historically!
    const boardT2 = reconstructLeaderboardAt(r3.history, t2, curation)!;
    expect(boardT2.categories.legit.map((e) => e.playerName)).toEqual(['Bravo']);
    expect(boardT2.categories.bought.map((e) => e.playerName)).toEqual(['Alpha']);

    // Reconstruct leaderboard at T3: Charlie back at Legit #1 (275s), Alpha at Bought #1 (280s)
    const boardT3 = reconstructLeaderboardAt(r3.history, t3, curation)!;
    expect(boardT3.categories.legit.map((e) => [e.categoryRank, e.playerName, e.timeSeconds])).toEqual([
      [1, 'Charlie', 275],
    ]);
    expect(boardT3.categories.bought.map((e) => e.playerName)).toEqual(['Alpha']);

    // Recent changes feed distinguishes performance PB improvement from administrative reclassification
    const feed = buildRecentChangesFeed(r3.history, curation);
    expect(feed.some((i) => i.type === 'pb_improved' && i.cause === 'performance')).toBe(true);
    expect(feed.some((i) => i.type === 'reclassified' && i.cause === 'reclassification')).toBe(true);
  });

  it('refuses to process when curation file is invalid, preserving historical state untouched', () => {
    const badCuration = {
      schemaVersion: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
      players: [
        { id: 'pl_1', displayName: 'A', mainAccountId: 'acc_1', accountIds: ['acc_1'] },
        { id: 'pl_2', displayName: 'B', mainAccountId: 'acc_1', accountIds: ['acc_1'] }, // Duplicate owner!
      ],
      accounts: {},
      confirmedRenames: [],
      rejectedRenames: [],
    } as CurationFile;

    const origHistory = createEmptyHistory();
    const origRegistry = createEmptyRegistry('2026-12-01T00:00:00.000Z');
    const snap = makeSnapshot('2026-12-01T00:00:00.000Z', [{ rank: 1, rsn: 'Alpha', time: 280 }], 1);

    expect(() =>
      processSnapshot({
        snapshot: snap,
        previousSnapshot: null,
        registry: origRegistry,
        history: origHistory,
        curation: badCuration,
      })
    ).toThrow(/Invalid curation file/);
    expect(origHistory.checkpoints).toHaveLength(0);
    expect(Object.keys(origRegistry.accounts)).toHaveLength(0);
  });

  it('merges a confirmed rename from a pre-seeded unobserved account (e.g. Thok Sick -> Bon mi) into an active tracked account', () => {
    const t0 = '2026-12-01T00:00:00.000Z';
    let curation: CurationFile = {
      schemaVersion: 1,
      updatedAt: t0,
      players: [
        {
          id: 'pl_thok_sick',
          displayName: 'Thok Sick',
          mainAccountId: 'acc_thok_sick',
          accountIds: ['acc_thok_sick', 'acc_x_h_e_a_r_t_x'],
        },
      ],
      accounts: {
        acc_thok_sick: {
          accountId: 'acc_thok_sick',
          labelRsn: 'Thok Sick',
          knownRsns: ['Thok Sick'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
        acc_x_h_e_a_r_t_x: {
          accountId: 'acc_x_h_e_a_r_t_x',
          labelRsn: 'x h e a r t x',
          knownRsns: ['x h e a r t x'],
          classification: 'legit',
          classificationUpdatedAt: t0,
        },
      },
      confirmedRenames: [],
      rejectedRenames: [],
    };

    // Baseline snapshot has "Bon mi" (already renamed before initial scrape)
    const snap0 = makeSnapshot(
      t0,
      [
        { rank: 1, rsn: 'L2ggs', time: 282, groupId: 246294 },
        { rank: 2, rsn: 'Bon mi', time: 311, groupId: 246607 },
      ],
      2
    );

    const r0 = processSnapshot({
      snapshot: snap0,
      previousSnapshot: null,
      registry: createEmptyRegistry(t0),
      history: createEmptyHistory(),
      curation,
    });

    // Before rename confirmation, Bon mi is a standalone Not sure account
    const bonMiAcc = Object.values(r0.registry.accounts).find((a) => a.currentRsn === 'Bon mi')!;
    expect(bonMiAcc.id).not.toBe('acc_thok_sick');
    expect(r0.registry.accounts.acc_thok_sick).toBeUndefined();

    // Curator confirms Thok Sick -> Bon mi at T1
    const t1 = '2026-12-01T01:00:00.000Z';
    curation = confirmRename(
      curation,
      { accountId: 'acc_thok_sick', fromRsn: 'Thok Sick', toRsn: 'Bon mi' },
      t1
    );

    const nextReg = structuredClone(r0.registry);
    const nextHist = structuredClone(r0.history);
    const { appliedCount } = applyConfirmedRenames({
      registry: nextReg,
      history: nextHist,
      curation,
    });

    expect(appliedCount).toBe(1);
    expect(nextReg.accounts.acc_thok_sick).toBeDefined();
    expect(nextReg.accounts.acc_thok_sick!.currentRsn).toBe('Bon mi');
    expect(nextReg.accounts.acc_thok_sick!.previousRsns.map((p) => p.rsn)).toEqual(['Thok Sick']);
    expect(nextReg.accounts.acc_thok_sick!.inTrackedRange).toBe(true);
    expect(nextReg.accounts.acc_thok_sick!.currentTimeSeconds).toBe(311);
    expect(nextReg.accounts[bonMiAcc.id]!.mergedInto).toBe('acc_thok_sick');

    // Historical reconstruction at T1 reflects Thok Sick's Main (now named Bon mi) in Legit — NOT an alt!
    const boardT1 = reconstructLeaderboardAt(nextHist, t1, curation)!;
    expect(boardT1.categories.legit).toHaveLength(1);
    expect(boardT1.categories.legit[0]!.playerName).toBe('Thok Sick');
    expect(boardT1.categories.legit[0]!.mainAccountRsn).toBe('Bon mi');
    expect(boardT1.categories.legit[0]!.bestAccountRsn).toBe('Bon mi');
    expect(boardT1.categories.legit[0]!.isAltHoldingBest).toBe(false);
    expect(boardT1.categories.legit[0]!.isMainRenamedFromPlayerName).toBe(true);
    expect(boardT1.categories.not_sure.map((e) => e.playerName)).toEqual(['L2ggs']);
  });
});
