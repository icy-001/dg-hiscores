export type Classification = 'legit' | 'bought' | 'not_sure';

export type LeaderboardTab = 'legit' | 'bought' | 'not_sure' | 'all';

export type FetchSource = 'api' | 'html';

/**
 * Single row acquired from the official RuneScape 3 Solo Dungeoneering hiscores.
 */
export interface RawHiscoreEntry {
  globalRank: number;
  rsn: string;
  normalizedRsn: string;
  /** Floor time in integer seconds (floored to match official HH:MM:SS display). */
  timeSeconds: number;
  /** Optional tick-exact floor time (0.6s ticks) when provided by the Jagex JSON API. */
  exactTimeSeconds?: number;
  /** Optional Jagex-supplied completion timestamp (ISO UTC) from timeOfKill; never fabricated. */
  officialCompletedAt?: string | null;
  /** Optional Jagex group_hiscores record ID when provided by the JSON API. */
  jagexGroupId?: number | null;
}

export interface RawSnapshot {
  schemaVersion: 1;
  source: FetchSource;
  sourceUrl: string;
  /** UTC ISO timestamp when this snapshot was observed/fetched. */
  fetchedAt: string;
  /** SHA-256 hash of canonical entries to detect meaningful changes idempotently. */
  dataHash: string;
  trackedLimit: number;
  totalOfficialEntries?: number | null;
  entries: RawHiscoreEntry[];
}

export type AccountRole = 'main' | 'alt';

/**
 * Human-maintained player grouping & known display name.
 * Standalone accounts whose known name equals their RSN do not need an entry here.
 * A player's known displayName is independent of their main account's current RSN.
 */
export interface ManualPlayer {
  id: string;
  displayName: string;
  /** Permanent accountId of the player's designated main account (must appear in accountIds). */
  mainAccountId: string;
  accountIds: string[];
}

/**
 * Performance-specific classification override (e.g., an account that previously
 * bought a time later achieves a legitimate faster time, or vice versa).
 */
export interface PerformanceOverride {
  id: string;
  /** Integer floor time in seconds that this override applies to. */
  timeSeconds: number;
  /** Optional exact official completion timestamp if targeting a specific run. */
  officialCompletedAt?: string | null;
  classification: Classification;
  updatedAt: string;
}

/**
 * Human-maintained per-account classification and optional performance overrides.
 * Stored in data/manual/curation.json and NEVER overwritten by the scraper.
 */
export interface ManualAccountRule {
  accountId: string;
  /** Human-readable RSN reference (kept in sync by admin UI; identity key is accountId). */
  labelRsn: string;
  /** Optional RSNs for pre-seeding accounts before they enter the tracked top 1,000. */
  knownRsns?: string[];
  classification: Classification;
  classificationUpdatedAt: string;
  performanceOverrides?: PerformanceOverride[];
}

export interface ConfirmedRename {
  id: string;
  accountId: string;
  fromRsn: string;
  toRsn: string;
  confirmedAt: string;
  effectiveAt?: string;
}

export interface RejectedRename {
  fromAccountId: string;
  toAccountId: string;
  fromRsn: string;
  toRsn: string;
  rejectedAt: string;
}

export interface CurationFile {
  schemaVersion: 1;
  updatedAt: string;
  players: ManualPlayer[];
  accounts: Record<string, ManualAccountRule>;
  confirmedRenames: ConfirmedRename[];
  rejectedRenames: RejectedRename[];
}

export interface RsnHistoryEntry {
  rsn: string;
  normalizedRsn: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface RecordedPerformance {
  timeSeconds: number;
  exactTimeSeconds?: number;
  globalRank: number;
  observedAt: string;
  /** Only set when supplied by Jagex; never fabricated from observedAt. */
  officialCompletedAt?: string | null;
}

export interface AccountRecord {
  id: string;
  currentRsn: string;
  normalizedCurrentRsn: string;
  previousRsns: RsnHistoryEntry[];
  jagexGroupId?: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  inTrackedRange: boolean;
  currentGlobalRank: number | null;
  currentTimeSeconds: number | null;
  currentExactTimeSeconds?: number | null;
  currentOfficialCompletedAt?: string | null;
  performances: RecordedPerformance[];
  /** Set if this provisional account was merged into another permanent account via confirmed rename. */
  mergedInto?: string | null;
}

export interface RegistryFile {
  schemaVersion: 1;
  nextAccountSeq: number;
  updatedAt: string;
  accounts: Record<string, AccountRecord>;
}

/**
 * Append-oriented historical change events.
 */
export type HistoryEvent =
  | {
      id: string;
      timestamp: string;
      type: 'first_observed';
      accountId: string;
      rsn: string;
      globalRank: number;
      timeSeconds: number;
      exactTimeSeconds?: number;
      officialCompletedAt?: string | null;
      jagexGroupId?: number | null;
    }
  | {
      id: string;
      timestamp: string;
      type: 'pb_improved';
      accountId: string;
      rsn: string;
      oldTimeSeconds: number;
      newTimeSeconds: number;
      oldExactTimeSeconds?: number;
      newExactTimeSeconds?: number;
      improvementSeconds: number;
      oldGlobalRank: number;
      newGlobalRank: number;
      officialCompletedAt?: string | null;
    }
  | {
      id: string;
      timestamp: string;
      type: 'entered_range';
      accountId: string;
      rsn: string;
      globalRank: number;
      timeSeconds: number;
      exactTimeSeconds?: number;
      officialCompletedAt?: string | null;
    }
  | {
      id: string;
      timestamp: string;
      type: 'left_range';
      accountId: string;
      rsn: string;
      lastGlobalRank: number;
      lastTimeSeconds: number;
    }
  | {
      id: string;
      timestamp: string;
      type: 'renamed';
      accountId: string;
      fromRsn: string;
      toRsn: string;
      mergedFromAccountId?: string | null;
      confirmedBy: 'manual' | 'jagex_id';
    }
  | {
      id: string;
      timestamp: string;
      type: 'classification_changed';
      accountId: string;
      rsn: string;
      oldClassification: Classification;
      newClassification: Classification;
    }
  | {
      id: string;
      timestamp: string;
      type: 'performance_override_changed';
      accountId: string;
      rsn: string;
      timeSeconds: number;
      oldClassification: Classification | null;
      newClassification: Classification | null;
    }
  | {
      id: string;
      timestamp: string;
      type: 'ownership_changed';
      accountId: string;
      rsn: string;
      oldPlayerId: string | null;
      newPlayerId: string | null;
      oldPlayerName: string | null;
      newPlayerName: string | null;
    }
  | {
      id: string;
      timestamp: string;
      type: 'player_renamed';
      playerId: string;
      oldDisplayName: string;
      newDisplayName: string;
    }
  | {
      id: string;
      timestamp: string;
      type: 'player_main_changed';
      playerId: string;
      playerName: string;
      oldMainAccountId: string;
      newMainAccountId: string;
      newMainRsn: string;
    };

export interface CheckpointEntry {
  accountId: string;
  rsn: string;
  globalRank: number;
  timeSeconds: number;
  exactTimeSeconds?: number;
  officialCompletedAt?: string | null;
  jagexGroupId?: number | null;
}

export interface HistoryCheckpoint {
  timestamp: string;
  trackedLimit: number;
  entries: CheckpointEntry[];
  curationSnapshot: {
    players: ManualPlayer[];
    accountClassifications: Record<string, Classification>;
    accountLabels?: Record<string, string>;
    performanceOverrides: Record<string, PerformanceOverride[]>;
  };
}

export interface SyncLogEntry {
  timestamp: string;
  source: FetchSource;
  dataHash: string;
  trackedLimit: number;
  trackedCount: number;
  totalOfficialEntries?: number | null;
  eventCount: number;
  /**
   * Sparse rank-order tie-breaker map (accountId -> exact globalRank) ONLY for entries
   * whose official rank differed from deterministic tie-order sorting. Usually empty.
   */
  rankAdjustments?: Record<string, number>;
}

export interface HistoryFile {
  schemaVersion: 1;
  nextEventSeq: number;
  checkpoints: HistoryCheckpoint[];
  syncs: SyncLogEntry[];
  events: HistoryEvent[];
}

export type RenameConfidenceLevel = 'very_high' | 'high' | 'medium' | 'low';

export interface RenameSuggestion {
  id: string;
  detectedAt: string;
  fromAccountId: string;
  toAccountId: string;
  fromRsn: string;
  toRsn: string;
  fromTimeSeconds: number;
  toTimeSeconds: number;
  fromGlobalRank: number;
  toGlobalRank: number;
  score: number;
  confidence: RenameConfidenceLevel;
  reasons: string[];
  ambiguousWithCount: number;
  jagexGroupIdMatch: boolean;
}

export interface RenameSuggestionsFile {
  schemaVersion: 1;
  generatedAt: string;
  suggestions: RenameSuggestion[];
}

/**
 * Derived leaderboard structures consumed by the UI.
 */
export interface LeaderboardAccountDetail {
  accountId: string;
  rsn: string;
  previousRsns: string[];
  role: AccountRole;
  isMain: boolean;
  globalRank: number | null;
  timeSeconds: number | null;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
  inTrackedRange: boolean;
  accountClassification: Classification;
  effectiveClassification: Classification;
  hasPerformanceOverride: boolean;
  autoLegitByThreshold?: boolean;
  isFastestInCategory: boolean;
}

export interface RankMovement {
  /** Positive = moved up (e.g. +3 means rank 8 -> rank 5), negative = dropped, 0 = unchanged, null = new entry */
  delta: number | null;
  cause: 'performance' | 'reclassification' | 'mixed' | 'new' | 'none';
}

export interface CuratedLeaderboardEntry {
  categoryRank: number;
  globalRank: number;
  playerId: string;
  playerName: string;
  mainAccountId: string;
  mainAccountRsn: string;
  bestAccountId: string;
  bestAccountRsn: string;
  /** True strictly when an alternate account (not the player's main) holds the fastest qualifying time. */
  isAltHoldingBest: boolean;
  /** True when the main account holds the fastest time and its current RSN differs from the player's known display name. */
  isMainRenamedFromPlayerName: boolean;
  timeSeconds: number;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
  classification: Classification;
  hasPerformanceOverride: boolean;
  autoLegitByThreshold?: boolean;
  /** All known alternate accounts (non-main accounts owned by this player across all categories). */
  altAccounts: LeaderboardAccountDetail[];
  /** All accounts owned by this player (main + all alts). */
  allAccounts: LeaderboardAccountDetail[];
  rankMovement: RankMovement;
  /** Search index strings (lowercase normalized names, previous names, alts). */
  searchTokens: string[];
}

export interface AllLeaderboardEntry {
  globalRank: number;
  accountId: string;
  rsn: string;
  previousRsns: string[];
  playerId: string;
  playerName: string;
  accountRole: AccountRole;
  /** True when this account is explicitly an alternate account of a grouped player. */
  isGroupedAlt: boolean;
  /** True when this account is the main account of a player whose known display name differs from this RSN. */
  isMainWithDifferentPlayerName: boolean;
  timeSeconds: number;
  exactTimeSeconds?: number | null;
  officialCompletedAt?: string | null;
  accountClassification: Classification;
  effectiveClassification: Classification;
  hasPerformanceOverride: boolean;
  autoLegitByThreshold?: boolean;
  rankMovement: RankMovement;
  searchTokens: string[];
}

export interface ComputedLeaderboards {
  asOf: string;
  trackedLimit: number;
  categories: {
    legit: CuratedLeaderboardEntry[];
    bought: CuratedLeaderboardEntry[];
    not_sure: CuratedLeaderboardEntry[];
  };
  all: AllLeaderboardEntry[];
  counts: {
    legit: number;
    bought: number;
    not_sure: number;
    all: number;
  };
}

export interface RecentChangeItem {
  id: string;
  timestamp: string;
  type: 'pb_improved' | 'new_entry' | 'renamed' | 'reclassified';
  cause: 'performance' | 'reclassification' | 'rename';
  accountId: string;
  playerId: string;
  playerName: string;
  rsn: string;
  classification: Classification;
  oldClassification?: Classification;
  oldTimeSeconds?: number | null;
  newTimeSeconds?: number | null;
  improvementSeconds?: number | null;
  oldGlobalRank?: number | null;
  newGlobalRank?: number | null;
  globalRankDelta?: number | null;
  oldCategoryRank?: number | null;
  newCategoryRank?: number | null;
  categoryRankDelta?: number | null;
  fromRsn?: string;
  toRsn?: string;
  officialCompletedAt?: string | null;
}

export interface PlayerProfileSummary {
  playerId: string;
  displayName: string;
  mainAccountId: string;
  mainAccountRsn: string;
  accounts: LeaderboardAccountDetail[];
  categoryRanks: Partial<Record<Classification, number>>;
  bestGlobalRank: number | null;
  bestTimeSeconds: number | null;
  history: Array<{
    id: string;
    timestamp: string;
    type: HistoryEvent['type'];
    accountId: string;
    rsn: string;
    summary: string;
    timeSeconds?: number;
    oldTimeSeconds?: number;
    improvementSeconds?: number;
    globalRank?: number;
    oldGlobalRank?: number;
    officialCompletedAt?: string | null;
  }>;
  pbSeries: Array<{
    timestamp: string;
    dateSource: 'official' | 'observed';
    timeSeconds: number;
    accountId: string;
    rsn: string;
    globalRank: number;
  }>;
}

export interface SiteData {
  schemaVersion: 1;
  generatedAt: string;
  lastSyncedAt: string;
  lastDataChangeAt: string;
  source: FetchSource;
  officialHiscoresUrl: string;
  trackedLimit: number;
  totalOfficialEntries: number | null;
  current: ComputedLeaderboards;
  recentChanges: RecentChangeItem[];
  players: Record<string, PlayerProfileSummary>;
  /** Distinct UTC timestamps available for historical reconstruction. */
  historicalDates: Array<{
    timestamp: string;
    dateKey: string;
    label: string;
    eventCount: number;
  }>;
}
