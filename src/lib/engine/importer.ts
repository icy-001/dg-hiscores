import { cleanDisplayName, clonePlain, normalizeRsn, slugifyName } from '../normalize.js';
import type { Classification, CurationFile, ManualPlayer, RegistryFile } from '../types.js';

export interface ParsedSpreadsheetRow {
  lineNumber: number;
  playerName: string;
  classification: Classification | null;
  alts: string[];
  rawRow: string[];
}

export interface SpreadsheetImportPreview {
  rows: ParsedSpreadsheetRow[];
  matchedAccountCount: number;
  newSeedAccountCount: number;
  groupsToCreateOrUpdate: number;
  classificationsToUpdate: number;
  warnings: string[];
}

/**
 * Parse RFC-4180 style CSV or tab-separated spreadsheet paste into rows of cells.
 */
export function parseDelimitedText(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return [];

  // Auto-detect delimiter from first non-empty line
  const firstLine = text.split('\n')[0] ?? '';
  const tabCount = (firstLine.match(/\t/g) ?? []).length;
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const delimiter = tabCount > 0 && tabCount >= commaCount ? '\t' : ',';

  if (delimiter === '\t') {
    return text
      .split('\n')
      .map((line) => line.split('\t').map((cell) => cell.trim()))
      .filter((row) => row.some((c) => c.length > 0));
  }

  // Proper CSV parser handling quoted values & escaped quotes
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      currentRow.push(field.trim());
      if (currentRow.some((c) => c.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      field = '';
    } else {
      field += ch;
    }
  }

  currentRow.push(field.trim());
  if (currentRow.some((c) => c.length > 0)) {
    rows.push(currentRow);
  }
  return rows;
}

export function parseClassificationText(raw: string | undefined): Classification | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!norm) return null;
  if (norm === 'legit' || norm === 'l' || norm === 'legitimate' || norm === 'yes') return 'legit';
  if (norm === 'bought' || norm === 'b' || norm === 'leech' || norm === 'purchased') return 'bought';
  if (
    norm === 'not sure' ||
    norm === 'unsure' ||
    norm === 'unknown' ||
    norm === 'n' ||
    norm === '?' ||
    norm === 'unclassified'
  ) {
    return 'not_sure';
  }
  return null;
}

function splitAltList(raw: string): string[] {
  return raw
    .split(/[;|,]/g)
    .map((s) => cleanDisplayName(s))
    .filter((s) => s.length > 0 && s !== '-' && s !== '—');
}

function isRankLike(val: string): boolean {
  return /^#?\d+$/.test(val.trim());
}

function isTimeLike(val: string): boolean {
  return /^\d{1,2}:\d{2}(?::\d{2})?$/.test(val.trim());
}

/**
 * Parse spreadsheet rows (CSV or pasted TSV from Google Sheets / Excel) into structured
 * player/alt/classification records.
 *
 * Supports:
 * 1. Headered CSV/TSV with columns like Player/RSN/Account, Classification/Status/Category, Alts/Alternates
 * 2. Headerless spreadsheet rows like:
 *    - [Player, Classification, Alt1, Alt2, ...]
 *    - [Rank, GlobalRank, Player, Time, Alt1, Alt2, ...] (leaderboard spreadsheet format)
 *    - [Player, Alt1, Alt2, ...]
 */
export function parseSpreadsheetImport(
  rawText: string,
  defaultClassification: Classification | null = null
): { rows: ParsedSpreadsheetRow[]; warnings: string[] } {
  const grid = parseDelimitedText(rawText);
  const warnings: string[] = [];
  if (grid.length === 0) {
    return { rows: [], warnings: ['Input is empty.'] };
  }

  const first = grid[0]!.map((c) => c.toLowerCase());
  const headerKeywords = ['player', 'name', 'rsn', 'account', 'classification', 'category', 'status', 'alt', 'alts', 'rank', 'time'];
  const looksLikeHeader = first.some((cell) =>
    headerKeywords.some((kw) => cell === kw || cell.includes(kw))
  );

  let playerCol = -1;
  let classCol = -1;
  let altCols: number[] = [];
  let startIdx = 0;

  if (looksLikeHeader) {
    startIdx = 1;
    first.forEach((cell, idx) => {
      if (playerCol === -1 && /(player|rsn|account|main|name)/.test(cell) && !/alt/.test(cell)) {
        playerCol = idx;
      } else if (classCol === -1 && /(class|cat|status|verdict|legit|type)/.test(cell)) {
        classCol = idx;
      } else if (/(alt|other|linked|alias)/.test(cell)) {
        altCols.push(idx);
      }
    });
    if (playerCol === -1) {
      playerCol = 0;
      warnings.push('Could not identify Player column header; defaulting to column 1.');
    }
  }

  const parsed: ParsedSpreadsheetRow[] = [];

  for (let i = startIdx; i < grid.length; i++) {
    const row = grid[i]!;
    const lineNumber = i + 1;

    let playerName = '';
    let classification: Classification | null = null;
    const alts: string[] = [];

    if (looksLikeHeader) {
      playerName = cleanDisplayName(row[playerCol] ?? '');
      if (classCol >= 0) {
        const rawClass = row[classCol] ?? '';
        classification = parseClassificationText(rawClass);
        if (rawClass && !classification) {
          warnings.push(`Row ${lineNumber}: unrecognized classification "${rawClass}".`);
        }
      }
      if (altCols.length > 0) {
        for (const col of altCols) {
          const val = row[col];
          if (val) alts.push(...splitAltList(val));
        }
        // Also capture any trailing columns past the last alt header (common in spreadsheets)
        const maxHeaderCol = first.length;
        for (let extra = maxHeaderCol; extra < row.length; extra++) {
          const val = row[extra];
          if (val) alts.push(...splitAltList(val));
        }
      }
    } else {
      // Heuristic for headerless rows: skip leading rank columns & floor time columns
      let idx = 0;
      while (idx < row.length && isRankLike(row[idx]!)) idx += 1;
      playerName = cleanDisplayName(row[idx] ?? '');
      idx += 1;
      if (idx < row.length && isTimeLike(row[idx]!)) idx += 1;

      if (idx < row.length) {
        const maybeClass = parseClassificationText(row[idx]);
        if (maybeClass) {
          classification = maybeClass;
          idx += 1;
        }
      }

      for (; idx < row.length; idx++) {
        const cell = row[idx]!;
        if (!cell || isTimeLike(cell)) continue;
        const maybeClass = classification === null ? parseClassificationText(cell) : null;
        if (maybeClass) {
          classification = maybeClass;
        } else {
          alts.push(...splitAltList(cell));
        }
      }
    }

    if (!playerName) {
      warnings.push(`Row ${lineNumber}: skipped empty player name.`);
      continue;
    }

    const dedupedAlts = Array.from(
      new Map(
        alts
          .filter((a) => normalizeRsn(a) !== normalizeRsn(playerName))
          .map((a) => [normalizeRsn(a), a])
      ).values()
    );

    parsed.push({
      lineNumber,
      playerName,
      classification: classification ?? defaultClassification,
      alts: dedupedAlts,
      rawRow: row,
    });
  }

  return { rows: parsed, warnings };
}

/**
 * Preview and apply parsed spreadsheet rows into a cloned CurationFile.
 */
export function applySpreadsheetImport(params: {
  rawText: string;
  curation: CurationFile;
  registry: RegistryFile;
  defaultClassification?: Classification | null;
  applyClassificationToAlts?: boolean;
  nowIso?: string;
}): {
  preview: SpreadsheetImportPreview;
  updatedCuration: CurationFile;
} {
  const {
    rawText,
    registry,
    defaultClassification = null,
    applyClassificationToAlts = true,
    nowIso = new Date().toISOString(),
  } = params;

  const { rows, warnings } = parseSpreadsheetImport(rawText, defaultClassification);
  const updatedCuration: CurationFile = clonePlain(params.curation);

  // Build RSN -> accountId lookup across active registry & existing curation
  const rsnToAccountId = new Map<string, string>();
  for (const acc of Object.values(registry.accounts)) {
    if (acc.mergedInto) continue;
    rsnToAccountId.set(acc.normalizedCurrentRsn, acc.id);
  }
  for (const rule of Object.values(updatedCuration.accounts)) {
    const names = [rule.labelRsn, ...(rule.knownRsns ?? [])];
    for (const n of names) {
      const norm = normalizeRsn(n);
      if (norm && !rsnToAccountId.has(norm)) {
        rsnToAccountId.set(norm, rule.accountId);
      }
    }
  }

  let matchedAccountCount = 0;
  let newSeedAccountCount = 0;
  let groupsToCreateOrUpdate = 0;
  let classificationsToUpdate = 0;

  const resolveOrSeedAccount = (rsn: string): string => {
    const clean = cleanDisplayName(rsn);
    const norm = normalizeRsn(clean);
    const existing = rsnToAccountId.get(norm);
    if (existing) {
      matchedAccountCount += 1;
      return existing;
    }

    let candidate = `acc_${slugifyName(clean)}`;
    let suffix = 2;
    while (updatedCuration.accounts[candidate] || registry.accounts[candidate]) {
      candidate = `acc_${slugifyName(clean)}_${suffix}`;
      suffix += 1;
    }

    updatedCuration.accounts[candidate] = {
      accountId: candidate,
      labelRsn: clean,
      knownRsns: [clean],
      classification: 'not_sure',
      classificationUpdatedAt: nowIso,
    };
    rsnToAccountId.set(norm, candidate);
    newSeedAccountCount += 1;
    return candidate;
  };

  const setClassification = (accountId: string, labelRsn: string, cls: Classification) => {
    const existing = updatedCuration.accounts[accountId];
    if (!existing) {
      updatedCuration.accounts[accountId] = {
        accountId,
        labelRsn,
        classification: cls,
        classificationUpdatedAt: nowIso,
      };
      classificationsToUpdate += 1;
    } else if (existing.classification !== cls) {
      existing.classification = cls;
      existing.classificationUpdatedAt = nowIso;
      classificationsToUpdate += 1;
    }
  };

  for (const row of rows) {
    const mainAccId = resolveOrSeedAccount(row.playerName);
    const altAccIds = row.alts.map((alt) => resolveOrSeedAccount(alt));

    if (row.classification) {
      setClassification(mainAccId, row.playerName, row.classification);
      if (applyClassificationToAlts) {
        for (let i = 0; i < altAccIds.length; i++) {
          setClassification(altAccIds[i]!, row.alts[i]!, row.classification);
        }
      }
    }

    if (altAccIds.length > 0) {
      const groupIds = Array.from(new Set([mainAccId, ...altAccIds]));
      // Find existing ManualPlayer owning mainAccId or matching displayName
      let targetPlayer: ManualPlayer | undefined = updatedCuration.players.find(
        (p) =>
          p.accountIds.includes(mainAccId) ||
          normalizeRsn(p.displayName) === normalizeRsn(row.playerName)
      );

      // Remove any of these accounts from other players so no account belongs to two players
      for (const p of updatedCuration.players) {
        if (p !== targetPlayer) {
          p.accountIds = p.accountIds.filter((id) => !groupIds.includes(id));
          if (!p.accountIds.includes(p.mainAccountId)) {
            p.mainAccountId = p.accountIds[0] ?? '';
          }
        }
      }
      updatedCuration.players = updatedCuration.players.filter((p) => p.accountIds.length > 0);

      if (targetPlayer) {
        targetPlayer.accountIds = Array.from(new Set([...targetPlayer.accountIds, ...groupIds]));
        if (!targetPlayer.mainAccountId || !targetPlayer.accountIds.includes(targetPlayer.mainAccountId)) {
          targetPlayer.mainAccountId = mainAccId;
        }
      } else {
        let playerId = `pl_${slugifyName(row.playerName)}`;
        let suffix = 2;
        while (updatedCuration.players.some((p) => p.id === playerId)) {
          playerId = `pl_${slugifyName(row.playerName)}_${suffix}`;
          suffix += 1;
        }
        updatedCuration.players.push({
          id: playerId,
          displayName: row.playerName,
          mainAccountId: mainAccId,
          accountIds: groupIds,
        });
      }
      groupsToCreateOrUpdate += 1;
    }
  }

  updatedCuration.updatedAt = nowIso;

  return {
    preview: {
      rows,
      matchedAccountCount,
      newSeedAccountCount,
      groupsToCreateOrUpdate,
      classificationsToUpdate,
      warnings,
    },
    updatedCuration,
  };
}
