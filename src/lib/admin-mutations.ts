import { cleanDisplayName, clonePlain, formatFloorTime, normalizeRsn, slugifyName } from './normalize.js';
import type {
  Classification,
  CurationFile,
  ManualPlayer,
  RegistryFile,
} from './types.js';
import { buildAccountOwnerMap, getPlayerMainAccountId } from './engine/curation.js';

export interface PendingChangeItem {
  id: string;
  category: 'classification' | 'override' | 'ownership' | 'player_name' | 'main_account' | 'rename';
  summary: string;
}

export function setAccountClassification(
  curation: CurationFile,
  accountId: string,
  labelRsn: string,
  classification: Classification,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  const existing = next.accounts[accountId];
  if (existing) {
    existing.classification = classification;
    existing.labelRsn = cleanDisplayName(labelRsn) || existing.labelRsn;
    existing.classificationUpdatedAt = nowIso;
  } else {
    next.accounts[accountId] = {
      accountId,
      labelRsn: cleanDisplayName(labelRsn) || accountId,
      classification,
      classificationUpdatedAt: nowIso,
    };
  }
  next.updatedAt = nowIso;
  return next;
}

export function bulkClassifyAccounts(
  curation: CurationFile,
  targets: Array<{ accountId: string; labelRsn: string }>,
  classification: Classification,
  nowIso = new Date().toISOString()
): CurationFile {
  let next = curation;
  for (const t of targets) {
    next = setAccountClassification(next, t.accountId, t.labelRsn, classification, nowIso);
  }
  return next;
}

export function setPerformanceOverride(
  curation: CurationFile,
  params: {
    accountId: string;
    labelRsn: string;
    timeSeconds: number;
    classification: Classification;
    officialCompletedAt?: string | null;
  },
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  const existing = next.accounts[params.accountId] ?? {
    accountId: params.accountId,
    labelRsn: cleanDisplayName(params.labelRsn) || params.accountId,
    classification: 'not_sure' as Classification,
    classificationUpdatedAt: nowIso,
  };

  const overrides = [...(existing.performanceOverrides ?? [])].filter(
    (o) =>
      !(
        o.timeSeconds === params.timeSeconds &&
        (o.officialCompletedAt ?? null) === (params.officialCompletedAt ?? null)
      )
  );

  overrides.push({
    id: `ov_${params.accountId}_${params.timeSeconds}_${Date.now().toString(36)}`,
    timeSeconds: params.timeSeconds,
    ...(params.officialCompletedAt ? { officialCompletedAt: params.officialCompletedAt } : {}),
    classification: params.classification,
    updatedAt: nowIso,
  });

  existing.performanceOverrides = overrides;
  next.accounts[params.accountId] = existing;
  next.updatedAt = nowIso;
  return next;
}

export function removePerformanceOverride(
  curation: CurationFile,
  accountId: string,
  overrideId: string,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  const rule = next.accounts[accountId];
  if (!rule?.performanceOverrides) return next;
  const remaining = rule.performanceOverrides.filter((o) => o.id !== overrideId);
  if (remaining.length > 0) {
    rule.performanceOverrides = remaining;
  } else {
    delete rule.performanceOverrides;
  }
  next.updatedAt = nowIso;
  return next;
}

export function assignAccountToPlayer(
  curation: CurationFile,
  accountId: string,
  targetPlayerId: string,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);

  // Detach from any previous owner, promoting a new main if the detached account was main
  for (const p of next.players) {
    if (p.id !== targetPlayerId) {
      p.accountIds = p.accountIds.filter((id) => id !== accountId);
      if (!p.accountIds.includes(p.mainAccountId)) {
        p.mainAccountId = p.accountIds[0] ?? '';
      }
    }
  }
  next.players = next.players.filter((p) => p.accountIds.length > 0);

  const target = next.players.find((p) => p.id === targetPlayerId);
  if (!target) {
    throw new Error(`Player "${targetPlayerId}" not found.`);
  }
  if (!target.accountIds.includes(accountId)) {
    target.accountIds.push(accountId);
  }
  if (!target.mainAccountId || !target.accountIds.includes(target.mainAccountId)) {
    target.mainAccountId = target.accountIds[0]!;
  }
  next.updatedAt = nowIso;
  return next;
}

export function groupAccountsAsPlayer(
  curation: CurationFile,
  accountIds: string[],
  displayName: string,
  mainAccountId?: string,
  nowIso = new Date().toISOString()
): CurationFile {
  const cleanName = cleanDisplayName(displayName);
  const uniqueIds = Array.from(new Set(accountIds.filter(Boolean)));
  if (!cleanName) throw new Error('Player display name cannot be empty.');
  if (uniqueIds.length === 0) throw new Error('Select at least one account to group.');

  const resolvedMainId =
    mainAccountId && uniqueIds.includes(mainAccountId) ? mainAccountId : uniqueIds[0]!;

  const next = clonePlain(curation);

  // Remove selected accounts from any other players
  for (const p of next.players) {
    p.accountIds = p.accountIds.filter((id) => !uniqueIds.includes(id));
    if (!p.accountIds.includes(p.mainAccountId)) {
      p.mainAccountId = p.accountIds[0] ?? '';
    }
  }
  next.players = next.players.filter((p) => p.accountIds.length > 0);

  // If a player with the exact same normalized displayName already exists, merge into it
  const existing = next.players.find((p) => normalizeRsn(p.displayName) === normalizeRsn(cleanName));
  if (existing) {
    existing.displayName = cleanName;
    existing.accountIds = Array.from(new Set([...existing.accountIds, ...uniqueIds]));
    if (mainAccountId && existing.accountIds.includes(mainAccountId)) {
      existing.mainAccountId = mainAccountId;
    } else if (!existing.accountIds.includes(existing.mainAccountId)) {
      existing.mainAccountId = resolvedMainId;
    }
  } else {
    let playerId = `pl_${slugifyName(cleanName)}`;
    let suffix = 2;
    while (next.players.some((p) => p.id === playerId)) {
      playerId = `pl_${slugifyName(cleanName)}_${suffix}`;
      suffix += 1;
    }
    next.players.push({
      id: playerId,
      displayName: cleanName,
      mainAccountId: resolvedMainId,
      accountIds: uniqueIds,
    });
  }

  next.updatedAt = nowIso;
  return next;
}

export function setPlayerMainAccount(
  curation: CurationFile,
  playerId: string,
  newMainAccountId: string,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  const player = next.players.find((p) => p.id === playerId);
  if (!player) throw new Error(`Player "${playerId}" not found.`);
  if (!player.accountIds.includes(newMainAccountId)) {
    throw new Error(`Account "${newMainAccountId}" is not owned by "${player.displayName}".`);
  }
  player.mainAccountId = newMainAccountId;
  next.updatedAt = nowIso;
  return next;
}

export function splitAccountFromPlayer(
  curation: CurationFile,
  accountId: string,
  registry?: RegistryFile,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  next.players = next.players
    .map((p) => {
      const remaining = p.accountIds.filter((id) => id !== accountId);
      const nextMain = remaining.includes(p.mainAccountId)
        ? p.mainAccountId
        : (remaining[0] ?? '');
      return {
        ...p,
        mainAccountId: nextMain,
        accountIds: remaining,
      };
    })
    .filter((p) => {
      if (p.accountIds.length === 0) return false;
      // If only 1 account remains and its RSN matches the player's known displayName, it's cleanly standalone
      if (p.accountIds.length === 1 && registry) {
        const remId = p.accountIds[0]!;
        const remRsn = registry.accounts[remId]?.currentRsn ?? next.accounts[remId]?.labelRsn;
        if (remRsn && normalizeRsn(remRsn) === normalizeRsn(p.displayName)) {
          return false;
        }
      }
      return true;
    });

  next.updatedAt = nowIso;
  return next;
}

export function splitEntirePlayerGroup(
  curation: CurationFile,
  playerId: string,
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  next.players = next.players.filter((p) => p.id !== playerId);
  next.updatedAt = nowIso;
  return next;
}

export function setPlayerDisplayName(
  curation: CurationFile,
  params: {
    playerId?: string | null;
    accountId: string;
    newDisplayName: string;
  },
  nowIso = new Date().toISOString()
): CurationFile {
  const cleanName = cleanDisplayName(params.newDisplayName);
  if (!cleanName) throw new Error('Display name cannot be empty.');

  const next = clonePlain(curation);
  let target: ManualPlayer | undefined;

  if (params.playerId) {
    target = next.players.find((p) => p.id === params.playerId);
  }
  if (!target) {
    target = next.players.find((p) => p.accountIds.includes(params.accountId));
  }

  if (target) {
    target.displayName = cleanName;
  } else {
    let playerId = `pl_${slugifyName(cleanName)}`;
    let suffix = 2;
    while (next.players.some((p) => p.id === playerId)) {
      playerId = `pl_${slugifyName(cleanName)}_${suffix}`;
      suffix += 1;
    }
    next.players.push({
      id: playerId,
      displayName: cleanName,
      mainAccountId: params.accountId,
      accountIds: [params.accountId],
    });
  }

  next.updatedAt = nowIso;
  return next;
}

export function confirmRename(
  curation: CurationFile,
  params: { accountId: string; fromRsn: string; toRsn: string },
  nowIso = new Date().toISOString()
): CurationFile {
  const fromClean = cleanDisplayName(params.fromRsn);
  const toClean = cleanDisplayName(params.toRsn);
  if (!fromClean || !toClean) throw new Error('Both old and new RSN are required.');
  if (normalizeRsn(fromClean) === normalizeRsn(toClean)) {
    throw new Error('Old RSN and new RSN normalize to the same name.');
  }

  const next = clonePlain(curation);
  const already = next.confirmedRenames.some(
    (r) =>
      r.accountId === params.accountId &&
      normalizeRsn(r.fromRsn) === normalizeRsn(fromClean) &&
      normalizeRsn(r.toRsn) === normalizeRsn(toClean)
  );
  if (!already) {
    next.confirmedRenames.push({
      id: `cr_${params.accountId}_${Date.now().toString(36)}`,
      accountId: params.accountId,
      fromRsn: fromClean,
      toRsn: toClean,
      confirmedAt: nowIso,
    });
  }
  // Remove any conflicting rejection
  next.rejectedRenames = next.rejectedRenames.filter(
    (r) =>
      !(
        r.fromAccountId === params.accountId &&
        normalizeRsn(r.toRsn) === normalizeRsn(toClean)
      )
  );
  next.updatedAt = nowIso;
  return next;
}

export function rejectRename(
  curation: CurationFile,
  params: { fromAccountId: string; toAccountId: string; fromRsn: string; toRsn: string },
  nowIso = new Date().toISOString()
): CurationFile {
  const next = clonePlain(curation);
  const already = next.rejectedRenames.some(
    (r) => r.fromAccountId === params.fromAccountId && r.toAccountId === params.toAccountId
  );
  if (!already) {
    next.rejectedRenames.push({
      fromAccountId: params.fromAccountId,
      toAccountId: params.toAccountId,
      fromRsn: cleanDisplayName(params.fromRsn),
      toRsn: cleanDisplayName(params.toRsn),
      rejectedAt: nowIso,
    });
  }
  next.updatedAt = nowIso;
  return next;
}

/**
 * Simple immutable Undo / Redo stack for draft curation edits.
 */
export class UndoStack<T> {
  private past: T[] = [];
  private future: T[] = [];
  private current: T;

  constructor(initial: T) {
    this.current = clonePlain(initial);
  }

  get state(): T {
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get undoCount(): number {
    return this.past.length;
  }

  push(nextState: T): T {
    this.past.push(clonePlain(this.current));
    if (this.past.length > 200) {
      this.past.shift();
    }
    this.current = clonePlain(nextState);
    this.future = [];
    return this.current;
  }

  undo(): T | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(clonePlain(this.current));
    this.current = prev;
    return this.current;
  }

  redo(): T | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(clonePlain(this.current));
    this.current = next;
    return this.current;
  }

  reset(nextInitial: T): T {
    this.past = [];
    this.future = [];
    this.current = clonePlain(nextInitial);
    return this.current;
  }
}

/**
 * Compute human-readable list of pending unsaved curation differences.
 */
export function computePendingDiff(
  saved: CurationFile,
  draft: CurationFile,
  registry: RegistryFile
): PendingChangeItem[] {
  const items: PendingChangeItem[] = [];
  const rsnOf = (accId: string) =>
    registry.accounts[accId]?.currentRsn ??
    draft.accounts[accId]?.labelRsn ??
    saved.accounts[accId]?.labelRsn ??
    accId;

  const allAccIds = new Set([...Object.keys(saved.accounts), ...Object.keys(draft.accounts)]);
  for (const accId of allAccIds) {
    const oldCls: Classification = saved.accounts[accId]?.classification ?? 'not_sure';
    const newCls: Classification = draft.accounts[accId]?.classification ?? 'not_sure';
    if (oldCls !== newCls) {
      items.push({
        id: `cls:${accId}`,
        category: 'classification',
        summary: `${rsnOf(accId)}: classification ${oldCls} → ${newCls}`,
      });
    }

    const oldOvs = saved.accounts[accId]?.performanceOverrides ?? [];
    const newOvs = draft.accounts[accId]?.performanceOverrides ?? [];
    const oldMap = new Map(oldOvs.map((o) => [o.timeSeconds, o.classification]));
    const newMap = new Map(newOvs.map((o) => [o.timeSeconds, o.classification]));
    for (const t of new Set([...oldMap.keys(), ...newMap.keys()])) {
      const a = oldMap.get(t);
      const b = newMap.get(t);
      if (a !== b) {
        items.push({
          id: `ov:${accId}:${t}`,
          category: 'override',
          summary: b
            ? `${rsnOf(accId)} (${formatFloorTime(t)}): performance override → ${b}`
            : `${rsnOf(accId)} (${formatFloorTime(t)}): performance override removed`,
        });
      }
    }
  }

  const oldOwner = buildAccountOwnerMap(saved);
  const newOwner = buildAccountOwnerMap(draft);
  for (const accId of new Set([...oldOwner.keys(), ...newOwner.keys()])) {
    const prevP = oldOwner.get(accId);
    const nextP = newOwner.get(accId);
    if ((prevP?.id ?? null) !== (nextP?.id ?? null)) {
      items.push({
        id: `own:${accId}`,
        category: 'ownership',
        summary: nextP
          ? `${rsnOf(accId)}: assigned to player "${nextP.displayName}"`
          : `${rsnOf(accId)}: detached from "${prevP?.displayName}" (now standalone)`,
      });
    }
  }

  const savedPlayersById = new Map(saved.players.map((p) => [p.id, p]));
  for (const p of draft.players) {
    const oldP = savedPlayersById.get(p.id);
    if (oldP && oldP.displayName !== p.displayName) {
      items.push({
        id: `pname:${p.id}`,
        category: 'player_name',
        summary: `Known player name: "${oldP.displayName}" → "${p.displayName}"`,
      });
    }
    if (oldP && getPlayerMainAccountId(oldP) !== getPlayerMainAccountId(p)) {
      items.push({
        id: `pmain:${p.id}`,
        category: 'main_account',
        summary: `${p.displayName}: main account ${rsnOf(getPlayerMainAccountId(oldP))} → ${rsnOf(getPlayerMainAccountId(p))}`,
      });
    }
  }

  const savedRenames = new Set(saved.confirmedRenames.map((r) => r.id));
  for (const r of draft.confirmedRenames) {
    if (!savedRenames.has(r.id)) {
      items.push({
        id: `ren:${r.id}`,
        category: 'rename',
        summary: `Confirm rename: ${r.fromRsn} → ${r.toRsn} (${r.accountId})`,
      });
    }
  }

  const savedRej = new Set(saved.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`));
  for (const r of draft.rejectedRenames) {
    const key = `${r.fromAccountId}::${r.toAccountId}`;
    if (!savedRej.has(key)) {
      items.push({
        id: `rej:${key}`,
        category: 'rename',
        summary: `Reject rename suggestion: ${r.fromRsn} ≠ ${r.toRsn}`,
      });
    }
  }

  return items;
}
