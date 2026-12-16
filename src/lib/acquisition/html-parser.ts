import * as cheerio from 'cheerio';
import { cleanDisplayName, normalizeRsn, parseTimeToSeconds } from '../normalize.js';
import type { RawHiscoreEntry } from '../types.js';

export class AcquisitionStructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcquisitionStructureError';
  }
}

export interface ParsedPageResult {
  entries: RawHiscoreEntry[];
  pageNumber?: number;
  totalPages?: number;
  totalElements?: number | null;
  skippedLoadingRows: number;
}

/**
 * Parse a server-rendered RuneScape 3 Solo Dungeoneering hiscores HTML page using Cheerio.
 *
 * Verified against live SSR pages from:
 *   https://rs.runescape.com/hiscores/dungeoneering-runs/1?page=N
 *
 * Next.js streaming SSR includes:
 *  - A loading placeholder table with aria-busy="true" and 25 empty rows
 *  - A populated table (often streamed inside a hidden Suspense template container)
 *    with role="table" (no aria-busy="true"), header row, and 20 populated role="row" entries,
 *    each containing 3 role="cell" elements: [Rank, Players (img[alt] + text), Floor time (HH:MM:SS)].
 */
export function parseHiscoresHtmlPage(html: string, expectedPage?: number): ParsedPageResult {
  if (!html || typeof html !== 'string' || html.trim().length < 100) {
    throw new AcquisitionStructureError('Received empty or truncated HTML document.');
  }

  const $ = cheerio.load(html);
  const allTables = $('[role="table"]');

  if (allTables.length === 0) {
    throw new AcquisitionStructureError(
      'HTML structure changed: no [role="table"] element found in response.'
    );
  }

  let skippedLoadingRows = 0;
  let populatedTable: cheerio.Cheerio<any> | null = null;

  allTables.each((_, el) => {
    const table = $(el);
    const ariaBusy = table.attr('aria-busy');
    const className = table.attr('class') ?? '';

    if (ariaBusy === 'true' || className.includes('loading')) {
      skippedLoadingRows += table.find('[role="row"]').length;
      return;
    }

    // Prefer the table containing populated data cells
    const candidateRows = table.find('[role="row"]').filter((__, rowEl) => {
      return $(rowEl).find('[role="cell"]').length === 3;
    });

    if (candidateRows.length > 0 && !populatedTable) {
      populatedTable = table;
    }
  });

  if (!populatedTable) {
    throw new AcquisitionStructureError(
      'HTML structure changed: only loading placeholder tables found; no populated hiscores table detected.'
    );
  }

  // Verify header columns if present to guard against layout changes
  const headers = (populatedTable as cheerio.Cheerio<any>)
    .find('[role="columnheader"]')
    .map((_, el) => $(el).text().trim().toLowerCase())
    .get();

  if (headers.length > 0 && headers.length !== 3) {
    throw new AcquisitionStructureError(
      `HTML structure changed: expected 3 table columns, found ${headers.length} (${headers.join(', ')}).`
    );
  }

  const entries: RawHiscoreEntry[] = [];
  const rows = (populatedTable as cheerio.Cheerio<any>).find('[role="row"]');

  rows.each((_, rowEl) => {
    const row = $(rowEl);
    const cells = row.find('[role="cell"]');
    if (cells.length === 0) {
      // Header row
      return;
    }
    if (cells.length !== 3) {
      throw new AcquisitionStructureError(
        `HTML structure changed: expected 3 [role="cell"] elements in row, found ${cells.length}.`
      );
    }

    const rankText = cells.eq(0).text().replace(/,/g, '').trim();
    const playerCell = cells.eq(1);
    const timeText = cells.eq(2).text().trim();

    // Skip any inline empty placeholder rows
    if (!rankText && !timeText) {
      skippedLoadingRows += 1;
      return;
    }

    const globalRank = Number.parseInt(rankText, 10);
    if (!Number.isInteger(globalRank) || globalRank <= 0 || String(globalRank) !== rankText) {
      throw new AcquisitionStructureError(
        `Malformed rank cell in HTML${expectedPage ? ` (page ${expectedPage})` : ''}: "${rankText}"`
      );
    }

    const imgAlt = playerCell.find('img').first().attr('alt');
    const rawName = imgAlt && imgAlt.trim().length > 0 ? imgAlt : playerCell.text();
    const rsn = cleanDisplayName(rawName);
    const normalizedRsn = normalizeRsn(rsn);

    if (!rsn || !normalizedRsn) {
      throw new AcquisitionStructureError(
        `Empty player name at rank ${globalRank}${expectedPage ? ` (page ${expectedPage})` : ''}.`
      );
    }

    let timeSeconds: number;
    try {
      timeSeconds = parseTimeToSeconds(timeText);
    } catch {
      throw new AcquisitionStructureError(
        `Malformed floor time "${timeText}" at rank ${globalRank}${expectedPage ? ` (page ${expectedPage})` : ''}.`
      );
    }

    entries.push({
      globalRank,
      rsn,
      normalizedRsn,
      timeSeconds,
      officialCompletedAt: null,
      jagexGroupId: null,
    });
  });

  if (entries.length === 0) {
    throw new AcquisitionStructureError(
      `Populated table contained 0 valid entries${expectedPage ? ` on page ${expectedPage}` : ''}.`
    );
  }

  // Parse optional "Page X of Y" pagination indicator from the populated container first
  // (avoids matching the loading placeholder's "Page 1 of 1").
  let pageNumber: number | undefined;
  let totalPages: number | undefined;
  const containerText = (populatedTable as cheerio.Cheerio<any>).parent().parent().text();
  const pageRegex = /\bPage\s+(\d+)\s+of\s+([\d,]+)\b/gi;
  const containerMatch = pageRegex.exec(containerText);
  if (containerMatch) {
    pageNumber = Number.parseInt(containerMatch[1]!, 10);
    totalPages = Number.parseInt(containerMatch[2]!.replace(/,/g, ''), 10);
  } else {
    let bestTotal = 0;
    for (const m of $.root().text().matchAll(/\bPage\s+(\d+)\s+of\s+([\d,]+)\b/gi)) {
      const pNum = Number.parseInt(m[1]!, 10);
      const tPages = Number.parseInt(m[2]!.replace(/,/g, ''), 10);
      if (tPages >= bestTotal) {
        bestTotal = tPages;
        pageNumber = pNum;
        totalPages = tPages;
      }
    }
  }

  return {
    entries,
    pageNumber,
    totalPages,
    totalElements: totalPages ? totalPages * 20 : null,
    skippedLoadingRows,
  };
}
