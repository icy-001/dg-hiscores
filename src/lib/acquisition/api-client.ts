import { cleanDisplayName, normalizeRsn, parseJagexKillTime } from '../normalize.js';
import type { RawHiscoreEntry } from '../types.js';
import { AcquisitionStructureError, type ParsedPageResult } from './html-parser.js';

export const JAGEX_API_BASE_URL = 'https://secure.runescape.com/m=group_hiscores/v1/groups';
export const JAGEX_HTML_BASE_URL = 'https://rs.runescape.com/hiscores/dungeoneering-runs/1';
export const SOLO_DG_BOSS_ID = 2;
export const SOLO_DG_GROUP_SIZE = 1;

interface JagexGroupMember {
  name?: unknown;
}

interface JagexGroupEntry {
  id?: unknown;
  bossId?: unknown;
  size?: unknown;
  rank?: unknown;
  killTimeSeconds?: unknown;
  timeOfKill?: unknown;
  members?: unknown;
}

interface JagexGroupHiscoresResponse {
  content?: unknown;
  totalElements?: unknown;
  totalPages?: unknown;
  number?: unknown;
  size?: unknown;
  numberOfElements?: unknown;
}

/**
 * Build URL for the official Jagex Solo Dungeoneering JSON endpoint.
 * Note: secure.runescape.com/robots.txt does not disallow /m=group_hiscores/.
 */
export function buildApiPageUrl(pageIndexZeroBased: number, pageSize: number): string {
  const params = new URLSearchParams({
    groupSize: String(SOLO_DG_GROUP_SIZE),
    bossId: String(SOLO_DG_BOSS_ID),
    size: String(pageSize),
    page: String(pageIndexZeroBased),
  });
  return `${JAGEX_API_BASE_URL}?${params.toString()}`;
}

export function buildHtmlPageUrl(pageOneBased: number): string {
  return `${JAGEX_HTML_BASE_URL}?page=${pageOneBased}`;
}

/**
 * Parse and strictly validate one page of JSON returned by Jagex's group_hiscores v1 API.
 */
export function parseHiscoresApiPage(rawJson: unknown, expectedPageIndex?: number): ParsedPageResult {
  if (!rawJson || typeof rawJson !== 'object') {
    throw new AcquisitionStructureError('Jagex JSON API returned non-object response.');
  }

  const data = rawJson as JagexGroupHiscoresResponse;
  if (!Array.isArray(data.content)) {
    throw new AcquisitionStructureError('Jagex JSON API response missing "content" array.');
  }

  const totalElements =
    typeof data.totalElements === 'number' && Number.isInteger(data.totalElements)
      ? data.totalElements
      : null;
  const totalPages =
    typeof data.totalPages === 'number' && Number.isInteger(data.totalPages)
      ? data.totalPages
      : undefined;
  const pageNumber =
    typeof data.number === 'number' && Number.isInteger(data.number) ? data.number + 1 : undefined;

  if (
    expectedPageIndex !== undefined &&
    typeof data.number === 'number' &&
    data.number !== expectedPageIndex
  ) {
    throw new AcquisitionStructureError(
      `Jagex JSON API page mismatch: requested page ${expectedPageIndex}, received page ${data.number}.`
    );
  }

  const entries: RawHiscoreEntry[] = [];

  for (let i = 0; i < data.content.length; i++) {
    const item = data.content[i] as JagexGroupEntry;
    if (!item || typeof item !== 'object') {
      throw new AcquisitionStructureError(`Invalid entry at index ${i} in API content array.`);
    }

    if (typeof item.rank !== 'number' || !Number.isInteger(item.rank) || item.rank <= 0) {
      throw new AcquisitionStructureError(`Invalid rank at index ${i}: ${String(item.rank)}`);
    }

    if (typeof item.killTimeSeconds !== 'number' || !Number.isFinite(item.killTimeSeconds) || item.killTimeSeconds <= 0) {
      throw new AcquisitionStructureError(
        `Invalid killTimeSeconds at rank ${item.rank}: ${String(item.killTimeSeconds)}`
      );
    }

    if (!Array.isArray(item.members) || item.members.length !== 1) {
      throw new AcquisitionStructureError(
        `Expected exactly 1 member for solo entry at rank ${item.rank}, got ${Array.isArray(item.members) ? item.members.length : typeof item.members}.`
      );
    }

    const member = item.members[0] as JagexGroupMember;
    if (!member || typeof member.name !== 'string') {
      throw new AcquisitionStructureError(`Missing player name at rank ${item.rank}.`);
    }

    const rsn = cleanDisplayName(member.name);
    const normalizedRsn = normalizeRsn(rsn);
    if (!rsn || !normalizedRsn) {
      throw new AcquisitionStructureError(`Empty player name after cleaning at rank ${item.rank}.`);
    }

    const { timeSeconds, exactTimeSeconds } = parseJagexKillTime(item.killTimeSeconds);

    let officialCompletedAt: string | null = null;
    if (typeof item.timeOfKill === 'number' && Number.isFinite(item.timeOfKill) && item.timeOfKill > 0) {
      officialCompletedAt = new Date(item.timeOfKill * 1000).toISOString();
    }

    const jagexGroupId =
      typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0 ? item.id : null;

    entries.push({
      globalRank: item.rank,
      rsn,
      normalizedRsn,
      timeSeconds,
      exactTimeSeconds,
      officialCompletedAt,
      jagexGroupId,
    });
  }

  return {
    entries,
    pageNumber,
    totalPages,
    totalElements,
    skippedLoadingRows: 0,
  };
}
