import { cleanDisplayName, normalizeRsn } from '../normalize.js';
import type {
  AccountRecord,
  Classification,
  ConfirmedRename,
  CurationFile,
  HistoryCheckpoint,
  HistoryEvent,
  HistoryFile,
  PerformanceOverride,
  RawHiscoreEntry,
  RawSnapshot,
  RegistryFile,
  RenameSuggestion,
  RenameSuggestionsFile,
} from '../types.js';
import { buildAccountOwnerMap, getPlayerMainAccountId, validateCuration } from './curation.js';
import { reconstructStateAt, sortActiveForRanks } from './history.js';
import { detectRenameSuggestions, type SnapshotIdentityEntry } from './rename-detector.js';

export function createEmptyRegistry(nowIso = new Date().toISOString()): RegistryFile {
  return {
    schemaVersion: 1,
    nextAccountSeq: 1,
    updatedAt: nowIso,
    accounts: {},
  };
}

export function createEmptyHistory(): HistoryFile {
  return {
    schemaVersion: 1,
    nextEventSeq: 1,
    checkpoints: [],
    syncs: [],
    events: [],
  };
}

function nextEventId(history: HistoryFile): string {
  const id = `ev_${String(history.nextEventSeq).padStart(6, '0')}`;
  history.nextEventSeq += 1;
  return id;
}

function mintAccountId(registry: RegistryFile): string {
  while (true) {
    const candidate = `acc_${String(registry.nextAccountSeq).padStart(5, '0')}`;
    registry.nextAccountSeq += 1;
    if (!registry.accounts[candidate]) {
      return candidate;
    }
  }
}

function followMergeChain(accountId: string, registry: RegistryFile): string {
  let curr = accountId;
  const visited = new Set<string>();
  while (registry.accounts[curr]?.mergedInto && !visited.has(curr)) {
    visited.add(curr);
    curr = registry.accounts[curr]!.mergedInto!;
  }
  return curr;
}

/**
 * Apply any confirmed renames from curation.json that have not yet been reflected
 * in registry.json / history.json.
 *
 * Preserves:
 * - Permanent internal account ID
 * - Ownership mappings
 * - Classifications and performance overrides
 * - Performance history
 * - Previous display names
 */
export function applyConfirmedRenames(params: {
  registry: RegistryFile;
  history: HistoryFile;
  curation: CurationFile;
}): { appliedCount: number; updatedCuration: CurationFile } {
  const { registry, history, curation } = params;
  let appliedCount = 0;

  // Track already logged renames to maintain idempotency
  const loggedRenames = new Set<string>();
  for (const ev of history.events) {
    if (ev.type === 'renamed') {
      loggedRenames.add(
        `${ev.accountId}::${normalizeRsn(ev.fromRsn)}::${normalizeRsn(ev.toRsn)}`
      );
    }
  }

  for (const cr of curation.confirmedRenames) {
    const targetId = followMergeChain(cr.accountId, registry);
    let target = registry.accounts[targetId];

    const normFrom = normalizeRsn(cr.fromRsn);
    const normTo = normalizeRsn(cr.toRsn);
    const key = `${targetId}::${normFrom}::${normTo}`;

    // Check if there is a provisional account holding `toRsn` that should be merged into `target`
    let provisional: AccountRecord | undefined;
    for (const acc of Object.values(registry.accounts)) {
      if (acc.id === targetId || acc.mergedInto) continue;
      if (acc.normalizedCurrentRsn === normTo) {
        provisional = acc;
        break;
      }
    }

    // Already applied in registry (and no provisional account left to merge) — skip idempotently
    if (target && target.normalizedCurrentRsn === normTo && !provisional) {
      continue;
    }

    // Support confirming a rename for a pre-seeded curation account not yet observed in registry
    if (!target) {
      const rule = curation.accounts[targetId];
      if (!rule) continue;
      const seedRsn = cleanDisplayName(cr.fromRsn || rule.labelRsn);
      target = {
        id: targetId,
        currentRsn: seedRsn,
        normalizedCurrentRsn: normalizeRsn(seedRsn),
        previousRsns: [],
        jagexGroupId: provisional?.jagexGroupId ?? null,
        firstSeenAt: provisional?.firstSeenAt ?? cr.confirmedAt,
        lastSeenAt: provisional?.lastSeenAt ?? cr.confirmedAt,
        inTrackedRange: false,
        currentGlobalRank: null,
        currentTimeSeconds: null,
        currentExactTimeSeconds: null,
        currentOfficialCompletedAt: null,
        performances: [],
      };
      registry.accounts[targetId] = target;
    }

    const oldRsn = target.currentRsn;
    const timestamp = cr.confirmedAt;

    if (!target.previousRsns.some((p) => p.normalizedRsn === normalizeRsn(oldRsn))) {
      target.previousRsns.push({
        rsn: oldRsn,
        normalizedRsn: normalizeRsn(oldRsn),
        firstSeenAt: target.firstSeenAt,
        lastSeenAt: target.lastSeenAt,
      });
    }

    const newDisplay = cleanDisplayName(cr.toRsn);
    target.currentRsn = newDisplay;
    target.normalizedCurrentRsn = normTo;

    if (provisional) {
      // Merge provisional performance history & active status into permanent target
      for (const perf of provisional.performances) {
        const dup = target.performances.some(
          (p) => p.timeSeconds === perf.timeSeconds && p.observedAt === perf.observedAt
        );
        if (!dup) {
          target.performances.push({ ...perf });
        }
      }
      target.performances.sort((a, b) => a.observedAt.localeCompare(b.observedAt));

      if (provisional.inTrackedRange) {
        target.inTrackedRange = true;
        target.currentGlobalRank = provisional.currentGlobalRank;
        target.currentTimeSeconds = provisional.currentTimeSeconds;
        target.currentExactTimeSeconds = provisional.currentExactTimeSeconds ?? null;
        target.currentOfficialCompletedAt = provisional.currentOfficialCompletedAt ?? null;
        if (provisional.jagexGroupId != null) {
          target.jagexGroupId = provisional.jagexGroupId;
        }
        target.lastSeenAt =
          provisional.lastSeenAt > target.lastSeenAt ? provisional.lastSeenAt : target.lastSeenAt;
      }

      // Retire provisional account cleanly with merge pointer
      provisional.mergedInto = targetId;
      provisional.inTrackedRange = false;
      provisional.currentGlobalRank = null;

      // Update curation references if provisional was accidentally referenced
      for (const player of curation.players) {
        if (player.accountIds.includes(provisional.id)) {
          player.accountIds = Array.from(
            new Set(player.accountIds.map((id) => (id === provisional!.id ? targetId : id)))
          );
        }
        if (player.mainAccountId === provisional.id) {
          player.mainAccountId = targetId;
        }
      }
      if (curation.accounts[provisional.id] && !curation.accounts[targetId]) {
        curation.accounts[targetId] = {
          ...curation.accounts[provisional.id]!,
          accountId: targetId,
          labelRsn: newDisplay,
        };
      }
      delete curation.accounts[provisional.id];
    }

    if (curation.accounts[targetId]) {
      curation.accounts[targetId]!.labelRsn = newDisplay;
    }

    if (!loggedRenames.has(key)) {
      history.events.push({
        id: nextEventId(history),
        timestamp,
        type: 'renamed',
        accountId: targetId,
        fromRsn: oldRsn,
        toRsn: newDisplay,
        mergedFromAccountId: provisional?.id ?? null,
        confirmedBy: 'manual',
      });
      loggedRenames.add(key);
    }

    appliedCount += 1;
  }

  return { appliedCount, updatedCuration: curation };
}

/**
 * Diff current CurationFile against the last recorded historical state and append
 * classification_changed, performance_override_changed, ownership_changed, and
 * player_renamed events so historical reconstruction reflects manual decisions accurately.
 */
export function recordCurationDiffEvents(params: {
  registry: RegistryFile;
  history: HistoryFile;
  curation: CurationFile;
  timestamp?: string;
}): HistoryEvent[] {
  const { registry, history, curation } = params;
  if (history.checkpoints.length === 0) {
    return [];
  }

  const latestKnownTs =
    [
      ...history.checkpoints.map((c) => c.timestamp),
      ...history.syncs.map((s) => s.timestamp),
      ...history.events.map((e) => e.timestamp),
    ]
      .sort()
      .pop() ?? curation.updatedAt;

  const prevState = reconstructStateAt(history, latestKnownTs, curation);
  if (!prevState) return [];

  const prevCuration = prevState.curation;
  const evTimestamp = params.timestamp ?? curation.updatedAt ?? new Date().toISOString();
  const safeTs = evTimestamp > latestKnownTs ? evTimestamp : new Date(Date.parse(latestKnownTs) + 1000).toISOString();
  const emitted: HistoryEvent[] = [];

  const rsnOf = (accId: string) =>
    registry.accounts[accId]?.currentRsn ??
    curation.accounts[accId]?.labelRsn ??
    prevState.knownAccounts[accId]?.currentRsn ??
    accId;

  // 1. Account classification & performance override changes
  const allAccIds = new Set([
    ...Object.keys(prevCuration.accounts),
    ...Object.keys(curation.accounts),
  ]);

  for (const accId of allAccIds) {
    // Skip retired accounts that were merged into a permanent account via rename
    if (registry.accounts[accId]?.mergedInto) continue;
    const oldClass: Classification = prevCuration.accounts[accId]?.classification ?? 'not_sure';
    const newClass: Classification = curation.accounts[accId]?.classification ?? 'not_sure';
    if (oldClass !== newClass) {
      const ev: HistoryEvent = {
        id: nextEventId(history),
        timestamp: safeTs,
        type: 'classification_changed',
        accountId: accId,
        rsn: rsnOf(accId),
        oldClassification: oldClass,
        newClassification: newClass,
      };
      history.events.push(ev);
      emitted.push(ev);
    }

    const oldOvs = prevCuration.accounts[accId]?.performanceOverrides ?? [];
    const newOvs = curation.accounts[accId]?.performanceOverrides ?? [];
    const oldMap = new Map(oldOvs.map((o) => [o.timeSeconds, o.classification]));
    const newMap = new Map(newOvs.map((o) => [o.timeSeconds, o.classification]));
    const times = new Set([...oldMap.keys(), ...newMap.keys()]);
    for (const timeSeconds of times) {
      const prevOv = oldMap.get(timeSeconds) ?? null;
      const nextOv = newMap.get(timeSeconds) ?? null;
      if (prevOv !== nextOv) {
        const ev: HistoryEvent = {
          id: nextEventId(history),
          timestamp: safeTs,
          type: 'performance_override_changed',
          accountId: accId,
          rsn: rsnOf(accId),
          timeSeconds,
          oldClassification: prevOv,
          newClassification: nextOv,
        };
        history.events.push(ev);
        emitted.push(ev);
      }
    }
  }

  // 2. Ownership changes
  const prevOwnerMap = buildAccountOwnerMap(prevCuration);
  const nextOwnerMap = buildAccountOwnerMap(curation);
  const allOwnedAccIds = new Set([...prevOwnerMap.keys(), ...nextOwnerMap.keys()]);

  for (const accId of allOwnedAccIds) {
    if (registry.accounts[accId]?.mergedInto) continue;
    const oldP = prevOwnerMap.get(accId);
    const newP = nextOwnerMap.get(accId);
    if ((oldP?.id ?? null) !== (newP?.id ?? null)) {
      const ev: HistoryEvent = {
        id: nextEventId(history),
        timestamp: safeTs,
        type: 'ownership_changed',
        accountId: accId,
        rsn: rsnOf(accId),
        oldPlayerId: oldP?.id ?? null,
        newPlayerId: newP?.id ?? null,
        oldPlayerName: oldP?.displayName ?? null,
        newPlayerName: newP?.displayName ?? null,
      };
      history.events.push(ev);
      emitted.push(ev);
    }
  }

  // 3. Player display name & main account changes
  const prevPlayersById = new Map(prevCuration.players.map((p) => [p.id, p]));
  for (const p of curation.players) {
    const prevP = prevPlayersById.get(p.id);
    if (prevP && prevP.displayName !== p.displayName) {
      const ev: HistoryEvent = {
        id: nextEventId(history),
        timestamp: safeTs,
        type: 'player_renamed',
        playerId: p.id,
        oldDisplayName: prevP.displayName,
        newDisplayName: p.displayName,
      };
      history.events.push(ev);
      emitted.push(ev);
    }
    const prevMainId = prevP ? getPlayerMainAccountId(prevP) : null;
    const nextMainId = getPlayerMainAccountId(p);
    if (prevP && prevMainId && nextMainId && prevMainId !== nextMainId) {
      const ev: HistoryEvent = {
        id: nextEventId(history),
        timestamp: safeTs,
        type: 'player_main_changed',
        playerId: p.id,
        playerName: p.displayName,
        oldMainAccountId: prevMainId,
        newMainAccountId: nextMainId,
        newMainRsn: rsnOf(nextMainId),
      };
      history.events.push(ev);
      emitted.push(ev);
    }
  }

  return emitted;
}

/**
 * Retroactively reconcile any non-merged accounts in registry.json that share the
 * exact same persistent Jagex record ID (jagexGroupId), unless manually rejected.
 *
 * Preserves the canonical permanent accountId (preferring curated/seeded accounts,
 * then earliest firstSeenAt), merges performances and previous RSNs, and logs an
 * auto-detected 'renamed' event (confirmedBy: 'jagex_id').
 */
export function reconcileJagexGroupIdDuplicates(params: {
  registry: RegistryFile;
  history: HistoryFile;
  curation: CurationFile;
  timestamp?: string;
}): { mergedCount: number; updatedCuration: CurationFile } {
  const { registry, history, curation } = params;
  const ownerMap = buildAccountOwnerMap(curation);

  const rejectedPairs = new Set<string>();
  for (const r of curation.rejectedRenames) {
    rejectedPairs.add(`${r.fromAccountId}::${r.toAccountId}`);
    rejectedPairs.add(`${r.toAccountId}::${r.fromAccountId}`);
  }

  const byGroupId = new Map<number, AccountRecord[]>();
  for (const acc of Object.values(registry.accounts)) {
    if (acc.mergedInto || acc.jagexGroupId == null) continue;
    const list = byGroupId.get(acc.jagexGroupId) ?? [];
    list.push(acc);
    byGroupId.set(acc.jagexGroupId, list);
  }

  const isSeededId = (id: string) => !/^acc_\d+$/.test(id);
  const rankCanonical = (a: AccountRecord): number => {
    let score = 0;
    if (ownerMap.has(a.id)) score += 100;
    if (curation.accounts[a.id]) score += 50;
    if (isSeededId(a.id)) score += 10;
    return score;
  };

  let mergedCount = 0;

  for (const group of byGroupId.values()) {
    if (group.length < 2) continue;

    group.sort((a, b) => {
      const diff = rankCanonical(b) - rankCanonical(a);
      if (diff !== 0) return diff;
      return a.firstSeenAt.localeCompare(b.firstSeenAt);
    });

    const target = group[0]!;
    for (let i = 1; i < group.length; i++) {
      const dup = group[i]!;
      if (rejectedPairs.has(`${target.id}::${dup.id}`)) continue;

      const dupIsNewerActive =
        (dup.inTrackedRange && !target.inTrackedRange) ||
        (dup.inTrackedRange === target.inTrackedRange && dup.lastSeenAt > target.lastSeenAt);

      const oldRsn = dupIsNewerActive ? target.currentRsn : dup.currentRsn;
      const newRsn = dupIsNewerActive ? dup.currentRsn : target.currentRsn;
      const evTimestamp = params.timestamp ?? (dup.lastSeenAt > target.lastSeenAt ? dup.lastSeenAt : target.lastSeenAt);

      // Preserve all previous RSNs from both records
      const pushPrev = (rsn: string, firstSeenAt: string, lastSeenAt: string) => {
        const norm = normalizeRsn(rsn);
        if (!norm || norm === normalizeRsn(newRsn)) return;
        if (!target.previousRsns.some((p) => p.normalizedRsn === norm)) {
          target.previousRsns.push({ rsn, normalizedRsn: norm, firstSeenAt, lastSeenAt });
        }
      };

      for (const prev of dup.previousRsns) {
        pushPrev(prev.rsn, prev.firstSeenAt, prev.lastSeenAt);
      }
      pushPrev(oldRsn, dupIsNewerActive ? target.firstSeenAt : dup.firstSeenAt, evTimestamp);

      target.currentRsn = newRsn;
      target.normalizedCurrentRsn = normalizeRsn(newRsn);
      if (dup.firstSeenAt < target.firstSeenAt) target.firstSeenAt = dup.firstSeenAt;
      if (dup.lastSeenAt > target.lastSeenAt) target.lastSeenAt = dup.lastSeenAt;

      for (const perf of dup.performances) {
        const exists = target.performances.some(
          (p) => p.timeSeconds === perf.timeSeconds && p.observedAt === perf.observedAt
        );
        if (!exists) target.performances.push({ ...perf });
      }
      target.performances.sort((a, b) => a.observedAt.localeCompare(b.observedAt));

      if (dupIsNewerActive) {
        target.inTrackedRange = dup.inTrackedRange;
        target.currentGlobalRank = dup.currentGlobalRank;
        target.currentTimeSeconds = dup.currentTimeSeconds;
        target.currentExactTimeSeconds = dup.currentExactTimeSeconds ?? null;
        target.currentOfficialCompletedAt = dup.currentOfficialCompletedAt ?? null;
      }

      dup.mergedInto = target.id;
      dup.inTrackedRange = false;
      dup.currentGlobalRank = null;

      // Update working curation references so player groups & classifications stay unified
      for (const player of curation.players) {
        if (player.accountIds.includes(dup.id)) {
          player.accountIds = Array.from(
            new Set(player.accountIds.map((id) => (id === dup.id ? target.id : id)))
          );
        }
        if (player.mainAccountId === dup.id) {
          player.mainAccountId = target.id;
        }
      }
      if (curation.accounts[dup.id] && !curation.accounts[target.id]) {
        curation.accounts[target.id] = {
          ...curation.accounts[dup.id]!,
          accountId: target.id,
          labelRsn: newRsn,
        };
      }
      delete curation.accounts[dup.id];
      if (curation.accounts[target.id]) {
        curation.accounts[target.id]!.labelRsn = newRsn;
      }

      if (normalizeRsn(oldRsn) !== normalizeRsn(newRsn)) {
        history.events.push({
          id: nextEventId(history),
          timestamp: evTimestamp,
          type: 'renamed',
          accountId: target.id,
          fromRsn: oldRsn,
          toRsn: newRsn,
          mergedFromAccountId: dup.id,
          confirmedBy: 'jagex_id',
        });
      }

      mergedCount += 1;
    }
  }

  return { mergedCount, updatedCuration: curation };
}

/**
 * Resolve the permanent accountId for an incoming RawHiscoreEntry.
 *
 * Rules:
 * 1. Confirmed rename destination match -> target permanent accountId
 * 2. Persistent Jagex record ID match (jagexGroupId) -> automatic rename tracking
 *    (unless manually rejected in curation.rejectedRenames)
 * 3. Active (non-merged) registry account matching normalizedCurrentRsn
 *    (NEVER matches previousRsns — protects against reused display names!)
 * 4. Pre-seeded unobserved curation account matching labelRsn or knownRsns
 * 5. Otherwise mint a new permanent accountId (defaults to Not sure)
 */
function resolveAccountIdForEntry(
  entry: RawHiscoreEntry,
  registry: RegistryFile,
  curation: CurationFile,
  activeByJagexGroupId: Map<number, string>,
  activeByCurrentNormRsn: Map<string, string>,
  unobservedSeedByNormRsn: Map<string, string>,
  confirmedRenameByNormToRsn: Map<string, ConfirmedRename>
): { accountId: string; matchVia: 'confirmed_rename' | 'jagex_id' | 'rsn' | 'seed' | 'new' } {
  // 1. Confirmed rename mapping
  const confirmed = confirmedRenameByNormToRsn.get(entry.normalizedRsn);
  if (confirmed) {
    const resolved = followMergeChain(confirmed.accountId, registry);
    if (registry.accounts[resolved]) {
      return { accountId: resolved, matchVia: 'confirmed_rename' };
    }
  }

  // 2. Persistent Jagex group_hiscores record ID (survives renames & PB improvements!)
  if (entry.jagexGroupId != null) {
    const byId = activeByJagexGroupId.get(entry.jagexGroupId);
    if (byId && registry.accounts[byId]) {
      const existing = registry.accounts[byId]!;
      const isRejected = curation.rejectedRenames.some(
        (r) =>
          r.fromAccountId === byId && normalizeRsn(r.toRsn) === entry.normalizedRsn
      );
      if (!isRejected) {
        return {
          accountId: byId,
          matchVia: existing.normalizedCurrentRsn === entry.normalizedRsn ? 'rsn' : 'jagex_id',
        };
      }
    }
  }

  // 3. Active account matching CURRENT RSN only (reused old RSNs will NOT hijack prior account)
  const existingId = activeByCurrentNormRsn.get(entry.normalizedRsn);
  if (existingId) {
    const existing = registry.accounts[existingId];
    // If both carry different non-null jagexGroupIds, they are distinct accounts (reused name)!
    if (
      existing &&
      existing.jagexGroupId != null &&
      entry.jagexGroupId != null &&
      existing.jagexGroupId !== entry.jagexGroupId
    ) {
      // Do not collide — fall through to seed / new account ID
    } else {
      return { accountId: existingId, matchVia: 'rsn' };
    }
  }

  // 4. Pre-seeded curation account not yet observed in registry
  const seedId = unobservedSeedByNormRsn.get(entry.normalizedRsn);
  if (seedId) {
    unobservedSeedByNormRsn.delete(entry.normalizedRsn);
    return { accountId: seedId, matchVia: 'seed' };
  }

  // 5. Mint brand new permanent account ID
  return { accountId: mintAccountId(registry), matchVia: 'new' };
}

export interface ProcessSnapshotResult {
  changed: boolean;
  registry: RegistryFile;
  history: HistoryFile;
  suggestions: RenameSuggestionsFile;
  /** In-memory curation reflecting any merged IDs for site building (manual file on disk is NEVER overwritten). */
  effectiveCuration: CurationFile;
  eventsAdded: number;
  newAccountsCount: number;
  pbImprovementsCount: number;
  leftRangeCount: number;
  autoRenamesCount: number;
}

/**
 * Process a validated RawSnapshot against existing registry, history, and manual curation.
 * Completely idempotent when fed identical snapshot data repeatedly.
 * NEVER modifies data/manual/curation.json.
 */
export function processSnapshot(params: {
  snapshot: RawSnapshot;
  previousSnapshot: RawSnapshot | null;
  registry: RegistryFile;
  history: HistoryFile;
  curation: CurationFile;
  previousSuggestions?: RenameSuggestionsFile | null;
}): ProcessSnapshotResult {
  const { snapshot, previousSnapshot, curation } = params;

  const validation = validateCuration(curation, params.registry);
  if (!validation.valid) {
    throw new Error(
      `Invalid curation file: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`
    );
  }

  // Deep clone mutable stores so callers can discard on error
  const registry: RegistryFile = structuredClone(params.registry);
  const history: HistoryFile = structuredClone(params.history);
  const workingCuration: CurationFile = structuredClone(curation);

  // First apply any newly confirmed renames
  const { appliedCount: renamesApplied } = applyConfirmedRenames({
    registry,
    history,
    curation: workingCuration,
  });

  // Reconcile any previously split duplicate accounts sharing the exact same Jagex record ID
  const { mergedCount: reconciledCount } = reconcileJagexGroupIdDuplicates({
    registry,
    history,
    curation: workingCuration,
    timestamp: snapshot.fetchedAt,
  });

  // Record any manual curation edits made since last history timestamp
  const curationDiffEvents = recordCurationDiffEvents({
    registry,
    history,
    curation: workingCuration,
  });

  // Capture previous active state for rename detection BEFORE applying this snapshot
  const previousActiveIdentities: SnapshotIdentityEntry[] = Object.values(registry.accounts)
    .filter((a) => !a.mergedInto && a.inTrackedRange && a.currentGlobalRank != null && a.currentTimeSeconds != null)
    .map((a) => ({
      accountId: a.id,
      rsn: a.currentRsn,
      normalizedRsn: a.normalizedCurrentRsn,
      globalRank: a.currentGlobalRank!,
      timeSeconds: a.currentTimeSeconds!,
      exactTimeSeconds: a.currentExactTimeSeconds ?? null,
      officialCompletedAt: a.currentOfficialCompletedAt ?? null,
      jagexGroupId: a.jagexGroupId ?? null,
    }));

  // Idempotency check: if identical dataHash and already initialized and no renames/curation changed
  const isIdenticalData =
    previousSnapshot !== null &&
    previousSnapshot.dataHash === snapshot.dataHash &&
    history.checkpoints.length > 0;

  if (
    isIdenticalData &&
    renamesApplied === 0 &&
    reconciledCount === 0 &&
    curationDiffEvents.length === 0
  ) {
    const suggestions: RenameSuggestionsFile = params.previousSuggestions
      ? structuredClone(params.previousSuggestions)
      : {
          schemaVersion: 1,
          generatedAt: snapshot.fetchedAt,
          suggestions: [],
        };
    return {
      changed: false,
      registry,
      history,
      suggestions,
      effectiveCuration: workingCuration,
      eventsAdded: 0,
      newAccountsCount: 0,
      pbImprovementsCount: 0,
      leftRangeCount: 0,
      autoRenamesCount: 0,
    };
  }

  // Build identity lookup indices
  const activeByCurrentNormRsn = new Map<string, string>();
  const activeByJagexGroupId = new Map<number, string>();
  for (const acc of Object.values(registry.accounts)) {
    if (acc.mergedInto) continue;
    activeByCurrentNormRsn.set(acc.normalizedCurrentRsn, acc.id);
    if (acc.jagexGroupId != null) {
      activeByJagexGroupId.set(acc.jagexGroupId, acc.id);
    }
  }

  const unobservedSeedByNormRsn = new Map<string, string>();
  for (const rule of Object.values(workingCuration.accounts)) {
    if (registry.accounts[rule.accountId]) continue;
    const candidates = [rule.labelRsn, ...(rule.knownRsns ?? [])];
    for (const name of candidates) {
      const norm = normalizeRsn(name);
      if (norm && !unobservedSeedByNormRsn.has(norm)) {
        unobservedSeedByNormRsn.set(norm, rule.accountId);
      }
    }
  }

  const confirmedRenameByNormToRsn = new Map<string, ConfirmedRename>();
  for (const cr of workingCuration.confirmedRenames) {
    confirmedRenameByNormToRsn.set(normalizeRsn(cr.toRsn), cr);
  }

  const isInitialBaseline = history.checkpoints.length === 0;
  const seenAccountIdsThisSnapshot = new Set<string>();
  const currentActiveIdentities: SnapshotIdentityEntry[] = [];

  let eventsAdded = curationDiffEvents.length + renamesApplied + reconciledCount;
  let newAccountsCount = 0;
  let pbImprovementsCount = 0;
  let leftRangeCount = 0;
  let autoRenamesCount = reconciledCount;

  for (const entry of snapshot.entries) {
    const { accountId, matchVia } = resolveAccountIdForEntry(
      entry,
      registry,
      workingCuration,
      activeByJagexGroupId,
      activeByCurrentNormRsn,
      unobservedSeedByNormRsn,
      confirmedRenameByNormToRsn
    );

    seenAccountIdsThisSnapshot.add(accountId);
    activeByCurrentNormRsn.set(entry.normalizedRsn, accountId);
    if (entry.jagexGroupId != null) {
      activeByJagexGroupId.set(entry.jagexGroupId, accountId);
    }

    const existing = registry.accounts[accountId];
    if (!existing) {
      // Brand new account
      newAccountsCount += 1;
      registry.accounts[accountId] = {
        id: accountId,
        currentRsn: entry.rsn,
        normalizedCurrentRsn: entry.normalizedRsn,
        previousRsns: [],
        jagexGroupId: entry.jagexGroupId ?? null,
        firstSeenAt: snapshot.fetchedAt,
        lastSeenAt: snapshot.fetchedAt,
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
            observedAt: snapshot.fetchedAt,
            officialCompletedAt: entry.officialCompletedAt ?? null,
          },
        ],
      };

      if (!isInitialBaseline) {
        history.events.push({
          id: nextEventId(history),
          timestamp: snapshot.fetchedAt,
          type: 'first_observed',
          accountId,
          rsn: entry.rsn,
          globalRank: entry.globalRank,
          timeSeconds: entry.timeSeconds,
          exactTimeSeconds: entry.exactTimeSeconds,
          officialCompletedAt: entry.officialCompletedAt ?? null,
          jagexGroupId: entry.jagexGroupId ?? null,
        });
        eventsAdded += 1;
      }
    } else {
      const wasInRange = existing.inTrackedRange;
      const oldTime = existing.currentTimeSeconds;
      const oldExact = existing.currentExactTimeSeconds;
      const oldRank = existing.currentGlobalRank ?? entry.globalRank;
      const oldRsn = existing.currentRsn;
      const oldNormRsn = existing.normalizedCurrentRsn;

      // Auto-detected rename via persistent Jagex record ID!
      if (oldNormRsn !== entry.normalizedRsn) {
        if (activeByCurrentNormRsn.get(oldNormRsn) === accountId) {
          activeByCurrentNormRsn.delete(oldNormRsn);
        }
        if (!existing.previousRsns.some((p) => p.normalizedRsn === oldNormRsn)) {
          existing.previousRsns.push({
            rsn: oldRsn,
            normalizedRsn: oldNormRsn,
            firstSeenAt: existing.firstSeenAt,
            lastSeenAt: existing.lastSeenAt,
          });
        }
        if (workingCuration.accounts[accountId]) {
          workingCuration.accounts[accountId]!.labelRsn = entry.rsn;
        }
        if (!isInitialBaseline) {
          history.events.push({
            id: nextEventId(history),
            timestamp: snapshot.fetchedAt,
            type: 'renamed',
            accountId,
            fromRsn: oldRsn,
            toRsn: entry.rsn,
            mergedFromAccountId: null,
            confirmedBy: matchVia === 'confirmed_rename' ? 'manual' : 'jagex_id',
          });
          eventsAdded += 1;
          if (matchVia === 'jagex_id') {
            autoRenamesCount += 1;
          }
        }
      }

      // Preserve exact casing updates (e.g. "Born for DG" -> "Born For DG")
      existing.currentRsn = entry.rsn;
      existing.normalizedCurrentRsn = entry.normalizedRsn;
      existing.lastSeenAt = snapshot.fetchedAt;
      existing.inTrackedRange = true;
      existing.currentGlobalRank = entry.globalRank;
      if (entry.jagexGroupId != null) {
        existing.jagexGroupId = entry.jagexGroupId;
      }

      if (!wasInRange && !isInitialBaseline) {
        history.events.push({
          id: nextEventId(history),
          timestamp: snapshot.fetchedAt,
          type: 'entered_range',
          accountId,
          rsn: entry.rsn,
          globalRank: entry.globalRank,
          timeSeconds: entry.timeSeconds,
          exactTimeSeconds: entry.exactTimeSeconds,
          officialCompletedAt: entry.officialCompletedAt ?? null,
        });
        eventsAdded += 1;
      }

      const improvedInt = oldTime !== null && entry.timeSeconds < oldTime;
      const improvedTickOnly =
        !improvedInt &&
        oldTime !== null &&
        entry.timeSeconds === oldTime &&
        oldExact != null &&
        entry.exactTimeSeconds != null &&
        entry.exactTimeSeconds < oldExact;

      if (improvedInt || improvedTickOnly) {
        pbImprovementsCount += 1;
        existing.performances.push({
          timeSeconds: entry.timeSeconds,
          exactTimeSeconds: entry.exactTimeSeconds,
          globalRank: entry.globalRank,
          observedAt: snapshot.fetchedAt,
          officialCompletedAt: entry.officialCompletedAt ?? null,
        });
        if (!isInitialBaseline) {
          history.events.push({
            id: nextEventId(history),
            timestamp: snapshot.fetchedAt,
            type: 'pb_improved',
            accountId,
            rsn: entry.rsn,
            oldTimeSeconds: oldTime!,
            newTimeSeconds: entry.timeSeconds,
            oldExactTimeSeconds: oldExact ?? undefined,
            newExactTimeSeconds: entry.exactTimeSeconds,
            improvementSeconds: Math.max(0, oldTime! - entry.timeSeconds),
            oldGlobalRank: oldRank,
            newGlobalRank: entry.globalRank,
            officialCompletedAt: entry.officialCompletedAt ?? null,
          });
          eventsAdded += 1;
        }
      }

      existing.currentTimeSeconds = entry.timeSeconds;
      existing.currentExactTimeSeconds = entry.exactTimeSeconds ?? existing.currentExactTimeSeconds ?? null;
      existing.currentOfficialCompletedAt =
        entry.officialCompletedAt ?? existing.currentOfficialCompletedAt ?? null;
    }

    currentActiveIdentities.push({
      accountId,
      rsn: entry.rsn,
      normalizedRsn: entry.normalizedRsn,
      globalRank: entry.globalRank,
      timeSeconds: entry.timeSeconds,
      exactTimeSeconds: entry.exactTimeSeconds ?? null,
      officialCompletedAt: entry.officialCompletedAt ?? null,
      jagexGroupId: entry.jagexGroupId ?? null,
    });
  }

  // Mark accounts previously in tracked range that are now absent as left_range
  if (!isInitialBaseline) {
    for (const acc of Object.values(registry.accounts)) {
      if (acc.mergedInto || !acc.inTrackedRange) continue;
      if (!seenAccountIdsThisSnapshot.has(acc.id)) {
        const lastRank = acc.currentGlobalRank ?? snapshot.trackedLimit;
        const lastTime = acc.currentTimeSeconds ?? 0;
        acc.inTrackedRange = false;
        acc.currentGlobalRank = null;
        leftRangeCount += 1;
        history.events.push({
          id: nextEventId(history),
          timestamp: snapshot.fetchedAt,
          type: 'left_range',
          accountId: acc.id,
          rsn: acc.currentRsn,
          lastGlobalRank: lastRank,
          lastTimeSeconds: lastTime,
        });
        eventsAdded += 1;
      }
    }
  }

  // Create initial baseline checkpoint if none exists yet
  if (isInitialBaseline) {
    const accountClassifications: Record<string, Classification> = {};
    const accountLabels: Record<string, string> = {};
    const performanceOverrides: Record<string, PerformanceOverride[]> = {};
    for (const [accId, rule] of Object.entries(workingCuration.accounts)) {
      accountClassifications[accId] = rule.classification;
      accountLabels[accId] = rule.labelRsn;
      if (rule.performanceOverrides && rule.performanceOverrides.length > 0) {
        performanceOverrides[accId] = rule.performanceOverrides.map((o) => ({ ...o }));
      }
    }

    const checkpoint: HistoryCheckpoint = {
      timestamp: snapshot.fetchedAt,
      trackedLimit: snapshot.trackedLimit,
      entries: currentActiveIdentities.map((e) => ({
        accountId: e.accountId,
        rsn: e.rsn,
        globalRank: e.globalRank,
        timeSeconds: e.timeSeconds,
        exactTimeSeconds: e.exactTimeSeconds ?? undefined,
        officialCompletedAt: e.officialCompletedAt ?? null,
        jagexGroupId: e.jagexGroupId ?? null,
      })),
      curationSnapshot: {
        players: workingCuration.players.map((p) => ({
          ...p,
          mainAccountId: getPlayerMainAccountId(p),
          accountIds: [...p.accountIds],
        })),
        accountClassifications,
        accountLabels,
        performanceOverrides,
      },
    };
    history.checkpoints.push(checkpoint);
  }

  // Compute sparse rankAdjustments ONLY where deterministic ordering differs from exact globalRank
  const rankAdjustments: Record<string, number> = {};
  if (!isInitialBaseline) {
    const simulated = sortActiveForRanks(
      currentActiveIdentities.map((e) => ({
        ...e,
        rankHint: registry.accounts[e.accountId]?.currentGlobalRank ?? e.globalRank,
      }))
    );
    for (let i = 0; i < simulated.length; i++) {
      const e = simulated[i]!;
      if (i + 1 !== e.globalRank) {
        rankAdjustments[e.accountId] = e.globalRank;
      }
    }
  }

  if (!isIdenticalData || isInitialBaseline) {
    history.syncs.push({
      timestamp: snapshot.fetchedAt,
      source: snapshot.source,
      dataHash: snapshot.dataHash,
      trackedLimit: snapshot.trackedLimit,
      trackedCount: currentActiveIdentities.length,
      totalOfficialEntries: snapshot.totalOfficialEntries ?? null,
      eventCount: eventsAdded,
      ...(Object.keys(rankAdjustments).length > 0 ? { rankAdjustments } : {}),
    });
  }

  registry.updatedAt = snapshot.fetchedAt;

  // Detect heuristic rename suggestions (used when Jagex ID isn't available, e.g. HTML scrape)
  // and preserve still-unresolved prior suggestions across syncs.
  const newlyDetected: RenameSuggestion[] = isInitialBaseline
    ? []
    : detectRenameSuggestions({
        previousEntries: previousActiveIdentities,
        currentEntries: currentActiveIdentities,
        curation: workingCuration,
        detectedAt: snapshot.fetchedAt,
      });

  const rejectedPairSet = new Set(
    workingCuration.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`)
  );
  const mergedSuggestions = new Map<string, RenameSuggestion>();
  for (const prevSug of params.previousSuggestions?.suggestions ?? []) {
    const fromAcc = registry.accounts[prevSug.fromAccountId];
    const toAcc = registry.accounts[prevSug.toAccountId];
    if (
      !fromAcc ||
      !toAcc ||
      fromAcc.mergedInto ||
      toAcc.mergedInto ||
      fromAcc.inTrackedRange ||
      !toAcc.inTrackedRange ||
      rejectedPairSet.has(`${prevSug.fromAccountId}::${prevSug.toAccountId}`)
    ) {
      continue;
    }
    mergedSuggestions.set(prevSug.id, prevSug);
  }
  for (const s of newlyDetected) {
    mergedSuggestions.set(s.id, s);
  }

  const suggestions: RenameSuggestionsFile = {
    schemaVersion: 1,
    generatedAt: snapshot.fetchedAt,
    suggestions: Array.from(mergedSuggestions.values()).sort((a, b) => b.score - a.score),
  };

  return {
    changed: true,
    registry,
    history,
    suggestions,
    effectiveCuration: workingCuration,
    eventsAdded,
    newAccountsCount,
    pbImprovementsCount,
    leftRangeCount,
    autoRenamesCount,
  };
}
