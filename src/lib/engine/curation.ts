import { cleanDisplayName, normalizeRsn, slugifyName } from '../normalize.js';
import type {
  Classification,
  CurationFile,
  ManualAccountRule,
  ManualPlayer,
  PerformanceOverride,
  RegistryFile,
} from '../types.js';

export const VALID_CLASSIFICATIONS: readonly Classification[] = ['legit', 'bought', 'not_sure'];

/**
 * Bought and Not sure classifications apply only to floor times <= 6:15 (375 integer seconds).
 * Any recorded run slower than 6:15 (> 375s) is automatically treated as Legit.
 */
export const CLASSIFICATION_THRESHOLD_SECONDS = 6 * 60 + 15; // 375s (6:15)

export function isValidClassification(value: unknown): value is Classification {
  return value === 'legit' || value === 'bought' || value === 'not_sure';
}

export interface ValidationIssue {
  level: 'error' | 'warning';
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/**
 * Create the initial curation file seeded ONLY with the explicitly provided
 * ownership mappings and Legit classifications.
 */
export function createInitialCuration(nowIso = new Date().toISOString()): CurationFile {
  const accounts: Record<string, ManualAccountRule> = {};
  const players: ManualPlayer[] = [];

  const addSeedAccount = (rsn: string, classification: Classification): string => {
    const clean = cleanDisplayName(rsn);
    const id = `acc_${slugifyName(clean)}`;
    accounts[id] = {
      accountId: id,
      labelRsn: clean,
      knownRsns: [clean],
      classification,
      classificationUpdatedAt: nowIso,
    };
    return id;
  };

  // Multi-account players from initial spreadsheet (all initially classified as Legit)
  const groupedSeeds: Array<{ displayName: string; alts: string[] }> = [
    { displayName: 'Born for DG', alts: ['Born for XP'] },
    { displayName: 'Joris', alts: ['Plink 11', 'J oris', 'DG Noob', 'Jor'] },
    { displayName: 'Thok Sick', alts: ['x h e a r t x'] },
    { displayName: 'Bib Bab Bob', alts: ['Lourensnt'] },
    { displayName: 'Old Delver', alts: ['Regulator', 'Pcuk', 'Hereditas'] },
  ];

  for (const group of groupedSeeds) {
    const mainId = addSeedAccount(group.displayName, 'legit');
    const altIds = group.alts.map((alt) => addSeedAccount(alt, 'legit'));
    players.push({
      id: `pl_${slugifyName(group.displayName)}`,
      displayName: group.displayName,
      mainAccountId: mainId,
      accountIds: [mainId, ...altIds],
    });
  }

  // Standalone players initially classified as Legit (no ManualPlayer entry needed!)
  const standaloneLegit = ['Fiery001', 'Glue', 'L2ggs', 'Why', 'Skerf', 'Shawniee'];
  for (const rsn of standaloneLegit) {
    addSeedAccount(rsn, 'legit');
  }

  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    players,
    accounts,
    confirmedRenames: [],
    rejectedRenames: [],
  };
}

/**
 * Resolve effective classification for an account's performance:
 * - Bought and Not sure apply ONLY to floor times <= 6:15 (375s).
 *   Any performance strictly slower than 6:15 (> 375s) resolves automatically to 'legit'.
 * - For times <= 6:15 (or when timeSeconds is null/unranked), individual performance
 *   overrides take precedence over the general account classification (default 'not_sure').
 */
export function resolveEffectiveClassification(
  accountId: string,
  timeSeconds: number | null,
  officialCompletedAt: string | null | undefined,
  curation: CurationFile
): {
  accountClassification: Classification;
  effectiveClassification: Classification;
  hasPerformanceOverride: boolean;
  matchedOverride: PerformanceOverride | null;
  autoLegitByThreshold: boolean;
} {
  const rule = curation.accounts[accountId];
  const accountClassification: Classification = rule?.classification ?? 'not_sure';

  if (timeSeconds !== null && timeSeconds > CLASSIFICATION_THRESHOLD_SECONDS) {
    return {
      accountClassification,
      effectiveClassification: 'legit',
      hasPerformanceOverride: false,
      matchedOverride: null,
      autoLegitByThreshold: true,
    };
  }

  if (timeSeconds === null || !rule?.performanceOverrides?.length) {
    return {
      accountClassification,
      effectiveClassification: accountClassification,
      hasPerformanceOverride: false,
      matchedOverride: null,
      autoLegitByThreshold: false,
    };
  }

  // 1. Exact match on both timeSeconds and officialCompletedAt when specified
  if (officialCompletedAt) {
    const exactMatch = rule.performanceOverrides.find(
      (ov) => ov.timeSeconds === timeSeconds && ov.officialCompletedAt === officialCompletedAt
    );
    if (exactMatch) {
      return {
        accountClassification,
        effectiveClassification: exactMatch.classification,
        hasPerformanceOverride: true,
        matchedOverride: exactMatch,
        autoLegitByThreshold: false,
      };
    }
  }

  // 2. General timeSeconds override (not scoped to a different officialCompletedAt)
  const timeMatch = rule.performanceOverrides.find(
    (ov) => ov.timeSeconds === timeSeconds && !ov.officialCompletedAt
  );
  if (timeMatch) {
    return {
      accountClassification,
      effectiveClassification: timeMatch.classification,
      hasPerformanceOverride: true,
      matchedOverride: timeMatch,
      autoLegitByThreshold: false,
    };
  }

  return {
    accountClassification,
    effectiveClassification: accountClassification,
    hasPerformanceOverride: false,
    matchedOverride: null,
    autoLegitByThreshold: false,
  };
}

/**
 * Build fast lookup map from accountId -> ManualPlayer.
 */
export function buildAccountOwnerMap(curation: CurationFile): Map<string, ManualPlayer> {
  const map = new Map<string, ManualPlayer>();
  for (const player of curation.players) {
    for (const accId of player.accountIds) {
      map.set(accId, player);
    }
  }
  return map;
}

/**
 * Resolve the effective mainAccountId for a ManualPlayer (gracefully falls back to
 * accountIds[0] for legacy historical checkpoints).
 */
export function getPlayerMainAccountId(player: ManualPlayer): string {
  if (player.mainAccountId && player.accountIds.includes(player.mainAccountId)) {
    return player.mainAccountId;
  }
  return player.accountIds[0] ?? '';
}

/**
 * Resolve the owning human player for an account.
 * Accounts not explicitly grouped in curation.players become standalone players automatically
 * with that account as their mainAccountId.
 */
export function resolvePlayerForAccount(
  accountId: string,
  fallbackDisplayName: string,
  ownerMap: Map<string, ManualPlayer>
): {
  playerId: string;
  displayName: string;
  mainAccountId: string;
  isMain: boolean;
  isManualPlayer: boolean;
  ownedAccountIds: string[];
} {
  const manual = ownerMap.get(accountId);
  if (manual) {
    const mainAccountId = getPlayerMainAccountId(manual);
    return {
      playerId: manual.id,
      displayName: manual.displayName,
      mainAccountId,
      isMain: accountId === mainAccountId,
      isManualPlayer: true,
      ownedAccountIds: manual.accountIds,
    };
  }
  return {
    playerId: `solo:${accountId}`,
    displayName: fallbackDisplayName,
    mainAccountId: accountId,
    isMain: true,
    isManualPlayer: false,
    ownedAccountIds: [accountId],
  };
}

/**
 * Validate a CurationFile strictly before persisting or computing leaderboards.
 */
export function validateCuration(
  curation: unknown,
  registry?: RegistryFile
): ValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (!curation || typeof curation !== 'object') {
    return {
      valid: false,
      errors: [{ level: 'error', path: '$', message: 'Curation data must be a JSON object.' }],
      warnings,
    };
  }

  const c = curation as Partial<CurationFile>;
  if (c.schemaVersion !== 1) {
    errors.push({
      level: 'error',
      path: 'schemaVersion',
      message: `Expected schemaVersion 1, got ${String(c.schemaVersion)}.`,
    });
  }

  if (!Array.isArray(c.players)) {
    errors.push({ level: 'error', path: 'players', message: '"players" must be an array.' });
  }
  if (!c.accounts || typeof c.accounts !== 'object' || Array.isArray(c.accounts)) {
    errors.push({ level: 'error', path: 'accounts', message: '"accounts" must be a record object.' });
  }
  if (!Array.isArray(c.confirmedRenames)) {
    errors.push({
      level: 'error',
      path: 'confirmedRenames',
      message: '"confirmedRenames" must be an array.',
    });
  }
  if (!Array.isArray(c.rejectedRenames)) {
    errors.push({
      level: 'error',
      path: 'rejectedRenames',
      message: '"rejectedRenames" must be an array.',
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings };
  }

  const seenPlayerIds = new Set<string>();
  const accountOwner = new Map<string, string>();

  for (let i = 0; i < c.players!.length; i++) {
    const p = c.players![i]!;
    const pPath = `players[${i}]`;

    if (!p || typeof p !== 'object') {
      errors.push({ level: 'error', path: pPath, message: 'Player entry must be an object.' });
      continue;
    }
    if (typeof p.id !== 'string' || !p.id.trim()) {
      errors.push({ level: 'error', path: `${pPath}.id`, message: 'Player id must be a non-empty string.' });
    } else if (seenPlayerIds.has(p.id)) {
      errors.push({ level: 'error', path: `${pPath}.id`, message: `Duplicate player id "${p.id}".` });
    } else {
      seenPlayerIds.add(p.id);
    }

    if (typeof p.displayName !== 'string' || !p.displayName.trim()) {
      errors.push({
        level: 'error',
        path: `${pPath}.displayName`,
        message: 'Player displayName must be a non-empty string.',
      });
    }

    if (!Array.isArray(p.accountIds) || p.accountIds.length === 0) {
      errors.push({
        level: 'error',
        path: `${pPath}.accountIds`,
        message: `Player "${p.displayName || p.id}" must reference at least one accountId.`,
      });
      continue;
    }

    if (typeof p.mainAccountId !== 'string' || !p.mainAccountId.trim()) {
      errors.push({
        level: 'error',
        path: `${pPath}.mainAccountId`,
        message: `Player "${p.displayName || p.id}" must specify a mainAccountId.`,
      });
    } else if (!p.accountIds.includes(p.mainAccountId)) {
      errors.push({
        level: 'error',
        path: `${pPath}.mainAccountId`,
        message: `Player "${p.displayName || p.id}" mainAccountId "${p.mainAccountId}" must be listed in accountIds.`,
      });
    }

    const seenInPlayer = new Set<string>();
    for (const accId of p.accountIds) {
      if (typeof accId !== 'string' || !accId.trim()) {
        errors.push({
          level: 'error',
          path: `${pPath}.accountIds`,
          message: 'Every accountId must be a non-empty string.',
        });
        continue;
      }
      if (seenInPlayer.has(accId)) {
        errors.push({
          level: 'error',
          path: `${pPath}.accountIds`,
          message: `Duplicate accountId "${accId}" in player "${p.displayName}".`,
        });
      }
      seenInPlayer.add(accId);

      const existingOwner = accountOwner.get(accId);
      if (existingOwner) {
        errors.push({
          level: 'error',
          path: `${pPath}.accountIds`,
          message: `Account "${accId}" is assigned to multiple players ("${existingOwner}" and "${p.id}").`,
        });
      } else {
        accountOwner.set(accId, p.id);
      }

      if (registry && registry.accounts[accId]?.mergedInto) {
        warnings.push({
          level: 'warning',
          path: `${pPath}.accountIds`,
          message: `Account "${accId}" was merged into "${registry.accounts[accId]!.mergedInto}".`,
        });
      }
    }
  }

  for (const [key, rule] of Object.entries(c.accounts!)) {
    const aPath = `accounts.${key}`;
    if (!rule || typeof rule !== 'object') {
      errors.push({ level: 'error', path: aPath, message: 'Account rule must be an object.' });
      continue;
    }
    if (rule.accountId !== key) {
      errors.push({
        level: 'error',
        path: `${aPath}.accountId`,
        message: `Account rule key "${key}" does not match accountId "${rule.accountId}".`,
      });
    }
    if (!isValidClassification(rule.classification)) {
      errors.push({
        level: 'error',
        path: `${aPath}.classification`,
        message: `Invalid classification "${String(rule.classification)}". Must be legit, bought, or not_sure.`,
      });
    }
    if (rule.performanceOverrides !== undefined) {
      if (!Array.isArray(rule.performanceOverrides)) {
        errors.push({
          level: 'error',
          path: `${aPath}.performanceOverrides`,
          message: 'performanceOverrides must be an array.',
        });
      } else {
        const seenOvIds = new Set<string>();
        for (let j = 0; j < rule.performanceOverrides.length; j++) {
          const ov = rule.performanceOverrides[j]!;
          const ovPath = `${aPath}.performanceOverrides[${j}]`;
          if (!ov.id || seenOvIds.has(ov.id)) {
            errors.push({
              level: 'error',
              path: `${ovPath}.id`,
              message: `Override id must be unique and non-empty.`,
            });
          } else {
            seenOvIds.add(ov.id);
          }
          if (!Number.isInteger(ov.timeSeconds) || ov.timeSeconds <= 0) {
            errors.push({
              level: 'error',
              path: `${ovPath}.timeSeconds`,
              message: `Override timeSeconds must be a positive integer, got ${String(ov.timeSeconds)}.`,
            });
          }
          if (!isValidClassification(ov.classification)) {
            errors.push({
              level: 'error',
              path: `${ovPath}.classification`,
              message: `Invalid override classification "${String(ov.classification)}".`,
            });
          }
        }
      }
    }
  }

  const seenRenameIds = new Set<string>();
  for (let i = 0; i < c.confirmedRenames!.length; i++) {
    const r = c.confirmedRenames![i]!;
    const rPath = `confirmedRenames[${i}]`;
    if (!r.id || seenRenameIds.has(r.id)) {
      errors.push({ level: 'error', path: `${rPath}.id`, message: 'Confirmed rename id must be unique.' });
    } else {
      seenRenameIds.add(r.id);
    }
    if (!r.accountId || !r.fromRsn || !r.toRsn) {
      errors.push({
        level: 'error',
        path: rPath,
        message: 'Confirmed rename must include accountId, fromRsn, and toRsn.',
      });
    } else if (normalizeRsn(r.fromRsn) === normalizeRsn(r.toRsn)) {
      errors.push({
        level: 'error',
        path: rPath,
        message: `Confirmed rename fromRsn "${r.fromRsn}" and toRsn "${r.toRsn}" normalize identically.`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Clean up redundant curation entries (optional helper when an account is reset
 * to default 'not_sure' with no overrides and is already registered in registry.json).
 */
export function pruneRedundantAccountRules(
  curation: CurationFile,
  registry: RegistryFile
): CurationFile {
  const nextAccounts: Record<string, ManualAccountRule> = {};
  for (const [id, rule] of Object.entries(curation.accounts)) {
    const hasOverrides = Boolean(rule.performanceOverrides && rule.performanceOverrides.length > 0);
    const inRegistry = Boolean(registry.accounts[id]);
    if (rule.classification === 'not_sure' && !hasOverrides && inRegistry) {
      continue;
    }
    nextAccounts[id] = rule;
  }
  return {
    ...curation,
    accounts: nextAccounts,
  };
}
