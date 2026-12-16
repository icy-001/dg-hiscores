import { describe, expect, it } from 'vitest';
import {
  detectRenameSuggestions,
  type SnapshotIdentityEntry,
} from '../src/lib/engine/rename-detector.js';
import type { CurationFile } from '../src/lib/types.js';

const emptyCuration: CurationFile = {
  schemaVersion: 1,
  updatedAt: '2026-12-16T00:00:00.000Z',
  players: [],
  accounts: {},
  confirmedRenames: [],
  rejectedRenames: [],
};

describe('Intelligent rename detection', () => {
  it('identifies a high-confidence rename even when unrelated players improve their times between snapshots', () => {
    const prev: SnapshotIdentityEntry[] = [
      { accountId: 'acc_1', rsn: 'Alpha', normalizedRsn: 'alpha', globalRank: 1, timeSeconds: 280 },
      { accountId: 'acc_2', rsn: 'OldName', normalizedRsn: 'oldname', globalRank: 2, timeSeconds: 295 },
      { accountId: 'acc_3', rsn: 'Charlie', normalizedRsn: 'charlie', globalRank: 3, timeSeconds: 300 },
      { accountId: 'acc_4', rsn: 'Improver', normalizedRsn: 'improver', globalRank: 4, timeSeconds: 320 },
      { accountId: 'acc_5', rsn: 'Tail', normalizedRsn: 'tail', globalRank: 5, timeSeconds: 350 },
    ];

    // Improver jumps to #1 (275s), pushing everyone down by 1 rank, while OldName renames to NewName
    const curr: SnapshotIdentityEntry[] = [
      { accountId: 'acc_4', rsn: 'Improver', normalizedRsn: 'improver', globalRank: 1, timeSeconds: 275 },
      { accountId: 'acc_1', rsn: 'Alpha', normalizedRsn: 'alpha', globalRank: 2, timeSeconds: 280 },
      { accountId: 'acc_new', rsn: 'NewName', normalizedRsn: 'newname', globalRank: 3, timeSeconds: 295 },
      { accountId: 'acc_3', rsn: 'Charlie', normalizedRsn: 'charlie', globalRank: 4, timeSeconds: 300 },
      { accountId: 'acc_5', rsn: 'Tail', normalizedRsn: 'tail', globalRank: 5, timeSeconds: 350 },
    ];

    const suggestions = detectRenameSuggestions({
      previousEntries: prev,
      currentEntries: curr,
      curation: emptyCuration,
      detectedAt: '2026-12-16T06:00:00.000Z',
    });

    expect(suggestions).toHaveLength(1);
    const s = suggestions[0]!;
    expect(s.fromRsn).toBe('OldName');
    expect(s.toRsn).toBe('NewName');
    expect(s.ambiguousWithCount).toBe(0);
    expect(s.reasons.some((r) => r.includes('Alpha') && r.includes('Charlie'))).toBe(true);
    expect(s.score).toBeGreaterThanOrEqual(50);
  });

  it('gives very_high confidence when Jagex record ID and official completion timestamp match', () => {
    const prev: SnapshotIdentityEntry[] = [
      {
        accountId: 'acc_1',
        rsn: 'OldHero',
        normalizedRsn: 'oldhero',
        globalRank: 1,
        timeSeconds: 282,
        exactTimeSeconds: 282.6,
        officialCompletedAt: '2026-11-02T21:59:33.000Z',
        jagexGroupId: 246294,
      },
      {
        accountId: 'acc_2',
        rsn: 'Anchor',
        normalizedRsn: 'anchor',
        globalRank: 2,
        timeSeconds: 300,
      },
    ];
    const curr: SnapshotIdentityEntry[] = [
      {
        accountId: 'acc_99',
        rsn: 'NewHero',
        normalizedRsn: 'newhero',
        globalRank: 1,
        timeSeconds: 282,
        exactTimeSeconds: 282.6,
        officialCompletedAt: '2026-11-02T21:59:33.000Z',
        jagexGroupId: 246294,
      },
      {
        accountId: 'acc_2',
        rsn: 'Anchor',
        normalizedRsn: 'anchor',
        globalRank: 2,
        timeSeconds: 300,
      },
    ];

    const suggestions = detectRenameSuggestions({
      previousEntries: prev,
      currentEntries: curr,
      curation: emptyCuration,
      detectedAt: '2026-12-16T06:00:00.000Z',
    });

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]!.confidence).toBe('very_high');
    expect(suggestions[0]!.jagexGroupIdMatch).toBe(true);
  });

  it('flags ambiguity when multiple accounts with the same floor time disappear and appear without unique IDs', () => {
    const prev: SnapshotIdentityEntry[] = [
      { accountId: 'acc_a', rsn: 'Top', normalizedRsn: 'top', globalRank: 1, timeSeconds: 290 },
      { accountId: 'acc_d1', rsn: 'GoneOne', normalizedRsn: 'goneone', globalRank: 2, timeSeconds: 310 },
      { accountId: 'acc_mid', rsn: 'Steady', normalizedRsn: 'steady', globalRank: 3, timeSeconds: 310 },
      { accountId: 'acc_d2', rsn: 'GoneTwo', normalizedRsn: 'gonetwo', globalRank: 4, timeSeconds: 310 },
      { accountId: 'acc_end', rsn: 'Bottom', normalizedRsn: 'bottom', globalRank: 5, timeSeconds: 340 },
    ];
    const curr: SnapshotIdentityEntry[] = [
      { accountId: 'acc_a', rsn: 'Top', normalizedRsn: 'top', globalRank: 1, timeSeconds: 290 },
      { accountId: 'acc_n1', rsn: 'AppearOne', normalizedRsn: 'appearone', globalRank: 2, timeSeconds: 310 },
      { accountId: 'acc_mid', rsn: 'Steady', normalizedRsn: 'steady', globalRank: 3, timeSeconds: 310 },
      { accountId: 'acc_n2', rsn: 'AppearTwo', normalizedRsn: 'appeartwo', globalRank: 4, timeSeconds: 310 },
      { accountId: 'acc_end', rsn: 'Bottom', normalizedRsn: 'bottom', globalRank: 5, timeSeconds: 340 },
    ];

    const suggestions = detectRenameSuggestions({
      previousEntries: prev,
      currentEntries: curr,
      curation: emptyCuration,
      detectedAt: '2026-12-16T06:00:00.000Z',
    });

    expect(suggestions.length).toBeGreaterThanOrEqual(2);
    // All pairs are marked ambiguous because 2 disappeared and 2 appeared at 310s without unique IDs
    expect(suggestions.every((s) => s.ambiguousWithCount > 0)).toBe(true);
    expect(suggestions.every((s) => s.confidence !== 'very_high')).toBe(true);
    expect(suggestions.some((s) => s.reasons.some((r) => r.includes('Ambiguous')))).toBe(true);
    // Relative tie-group position still ranks GoneOne->AppearOne above cross-match GoneOne->AppearTwo
    const aligned = suggestions.find((s) => s.fromRsn === 'GoneOne' && s.toRsn === 'AppearOne')!;
    const crossed = suggestions.find((s) => s.fromRsn === 'GoneOne' && s.toRsn === 'AppearTwo');
    if (crossed) {
      expect(aligned.score).toBeGreaterThan(crossed.score);
    }
  });

  it('suppresses manually rejected rename pairs', () => {
    const prev: SnapshotIdentityEntry[] = [
      { accountId: 'acc_1', rsn: 'Old', normalizedRsn: 'old', globalRank: 1, timeSeconds: 290 },
      { accountId: 'acc_2', rsn: 'Anchor', normalizedRsn: 'anchor', globalRank: 2, timeSeconds: 310 },
    ];
    const curr: SnapshotIdentityEntry[] = [
      { accountId: 'acc_9', rsn: 'New', normalizedRsn: 'new', globalRank: 1, timeSeconds: 290 },
      { accountId: 'acc_2', rsn: 'Anchor', normalizedRsn: 'anchor', globalRank: 2, timeSeconds: 310 },
    ];
    const withReject: CurationFile = {
      ...emptyCuration,
      rejectedRenames: [
        {
          fromAccountId: 'acc_1',
          toAccountId: 'acc_9',
          fromRsn: 'Old',
          toRsn: 'New',
          rejectedAt: '2026-12-16T05:00:00.000Z',
        },
      ],
    };

    const suggestions = detectRenameSuggestions({
      previousEntries: prev,
      currentEntries: curr,
      curation: withReject,
      detectedAt: '2026-12-16T06:00:00.000Z',
    });
    expect(suggestions).toHaveLength(0);
  });
});
