import { createHash } from 'node:crypto';
import type { FetchSource, RawHiscoreEntry, RawSnapshot } from '../types.js';
import {
  buildApiPageUrl,
  buildHtmlPageUrl,
  JAGEX_API_BASE_URL,
  JAGEX_HTML_BASE_URL,
  parseHiscoresApiPage,
} from './api-client.js';
import {
  AcquisitionStructureError,
  parseHiscoresHtmlPage,
  type ParsedPageResult,
} from './html-parser.js';

export class SnapshotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotValidationError';
  }
}

export interface FetchSnapshotOptions {
  /** Number of top accounts to collect (default 1000). */
  limit?: number;
  /** Data source: 'api' (official Jagex JSON endpoint) or 'html' (Cheerio SSR scrape). */
  source?: FetchSource;
  /** Page size for API mode (default 100, max 100). HTML mode is always 20 per page. */
  apiPageSize?: number;
  /** Delay between sequential HTTP requests in ms (default 1000). */
  delayMs?: number;
  /** Per-request timeout in ms (default 20000). */
  timeoutMs?: number;
  /** Max retry attempts per page on transient errors / rate limits (default 4). */
  maxRetries?: number;
  /** Base backoff delay in ms for retries (default 1500). */
  baseBackoffMs?: number;
  /** Optional custom fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
  /** Optional custom sleep function for unit tests. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional logger callback. */
  onProgress?: (message: string) => void;
  /** Optional fixed timestamp for deterministic testing. */
  nowIso?: string;
}

const DEFAULT_USER_AGENT =
  'dg-hiscores-collector/1.0 (+https://github.com/icy-001/dg-hiscores)';

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  const dateMs = Date.parse(headerVal);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, 60_000) : 0;
  }
  return null;
}

async function fetchWithRetry(
  url: string,
  accept: string,
  options: {
    timeoutMs: number;
    maxRetries: number;
    baseBackoffMs: number;
    fetchFn: typeof fetch;
    sleepFn: (ms: number) => Promise<void>;
    onProgress?: (msg: string) => void;
  }
): Promise<Response> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    try {
      const response = await options.fetchFn(url, {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: accept,
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(options.timeoutMs),
      });

      if (response.ok) {
        return response;
      }

      if (isRetryableStatus(response.status) && attempt < options.maxRetries) {
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        const exponential = options.baseBackoffMs * Math.pow(2, attempt);
        const jitter = Math.floor(Math.random() * 400);
        const waitMs = Math.max(retryAfter ?? 0, exponential + jitter);
        options.onProgress?.(
          `HTTP ${response.status} on ${url} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${options.maxRetries})`
        );
        await options.sleepFn(waitMs);
        continue;
      }

      throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      lastError = error;

      // Do not retry non-retryable HTTP 4xx errors
      if (/^HTTP 4(?!08|29)\d\d\b/.test(error.message)) {
        throw error;
      }

      if (attempt < options.maxRetries) {
        const exponential = options.baseBackoffMs * Math.pow(2, attempt);
        const jitter = Math.floor(Math.random() * 400);
        const waitMs = exponential + jitter;
        options.onProgress?.(
          `Transient error (${error.message}) on ${url} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${options.maxRetries})`
        );
        await options.sleepFn(waitMs);
        continue;
      }
    }
  }

  throw lastError ?? new Error(`Failed to fetch ${url} after retries.`);
}

/**
 * Compute a stable SHA-256 hash over canonical leaderboard entries (ignoring fetch timestamp).
 */
export function computeSnapshotDataHash(entries: RawHiscoreEntry[]): string {
  const canonical = entries.map((e) => [
    e.globalRank,
    e.rsn,
    e.timeSeconds,
    e.exactTimeSeconds ?? null,
    e.officialCompletedAt ?? null,
    e.jagexGroupId ?? null,
  ]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Deduplicate entries collected across sequential pages when live ranking shifts
 * cause an account to appear on adjacent pages.
 * Keeps the first observed position (closest to page order) and resolves rank ordering cleanly.
 */
export function deduplicateAndOrderEntries(
  rawEntries: RawHiscoreEntry[],
  limit: number
): { entries: RawHiscoreEntry[]; duplicatesRemoved: number } {
  const byRsn = new Map<string, RawHiscoreEntry>();
  const byGroupId = new Map<number, string>();
  let duplicatesRemoved = 0;

  for (const entry of rawEntries) {
    if (entry.jagexGroupId != null && byGroupId.has(entry.jagexGroupId)) {
      duplicatesRemoved += 1;
      continue;
    }
    if (byRsn.has(entry.normalizedRsn)) {
      duplicatesRemoved += 1;
      continue;
    }
    byRsn.set(entry.normalizedRsn, entry);
    if (entry.jagexGroupId != null) {
      byGroupId.set(entry.jagexGroupId, entry.normalizedRsn);
    }
  }

  const ordered = Array.from(byRsn.values()).sort((a, b) => {
    if (a.globalRank !== b.globalRank) return a.globalRank - b.globalRank;
    if (a.timeSeconds !== b.timeSeconds) return a.timeSeconds - b.timeSeconds;
    const aExact = a.exactTimeSeconds ?? a.timeSeconds;
    const bExact = b.exactTimeSeconds ?? b.timeSeconds;
    if (aExact !== bExact) return aExact - bExact;
    return a.normalizedRsn.localeCompare(b.normalizedRsn);
  });

  return {
    entries: ordered.slice(0, limit),
    duplicatesRemoved,
  };
}

/**
 * Validate a complete snapshot before allowing it to replace or update stored data.
 */
export function validateSnapshot(snapshot: RawSnapshot): void {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new SnapshotValidationError('Snapshot is null or not an object.');
  }
  if (!Array.isArray(snapshot.entries) || snapshot.entries.length === 0) {
    throw new SnapshotValidationError('Snapshot contains zero entries.');
  }

  const expectedMin =
    snapshot.totalOfficialEntries != null
      ? Math.min(snapshot.trackedLimit, snapshot.totalOfficialEntries)
      : snapshot.trackedLimit;

  if (snapshot.entries.length < expectedMin) {
    throw new SnapshotValidationError(
      `Incomplete snapshot: expected ${expectedMin} entries, received only ${snapshot.entries.length}.`
    );
  }

  const first = snapshot.entries[0]!;
  if (first.globalRank !== 1) {
    throw new SnapshotValidationError(
      `Invalid snapshot start: expected first entry to have globalRank 1, got ${first.globalRank}.`
    );
  }

  const seenRsns = new Set<string>();
  const seenGroupIds = new Set<number>();
  let prevRank = 0;
  let prevTime = 0;
  let rankGapCount = 0;

  for (let i = 0; i < snapshot.entries.length; i++) {
    const entry = snapshot.entries[i]!;
    if (!entry.rsn || !entry.normalizedRsn) {
      throw new SnapshotValidationError(`Entry at index ${i} has empty RSN.`);
    }
    if (!Number.isInteger(entry.globalRank) || entry.globalRank <= 0) {
      throw new SnapshotValidationError(`Entry "${entry.rsn}" has invalid rank ${entry.globalRank}.`);
    }
    if (!Number.isInteger(entry.timeSeconds) || entry.timeSeconds <= 0) {
      throw new SnapshotValidationError(
        `Entry "${entry.rsn}" has invalid timeSeconds ${entry.timeSeconds}.`
      );
    }
    if (seenRsns.has(entry.normalizedRsn)) {
      throw new SnapshotValidationError(`Duplicate RSN in validated snapshot: "${entry.rsn}".`);
    }
    seenRsns.add(entry.normalizedRsn);

    if (entry.jagexGroupId != null) {
      if (seenGroupIds.has(entry.jagexGroupId)) {
        throw new SnapshotValidationError(
          `Duplicate jagexGroupId ${entry.jagexGroupId} in validated snapshot.`
        );
      }
      seenGroupIds.add(entry.jagexGroupId);
    }

    if (entry.globalRank < prevRank) {
      throw new SnapshotValidationError(
        `Non-monotonic globalRank at index ${i}: ${entry.globalRank} < ${prevRank}.`
      );
    }
    if (i > 0 && entry.globalRank !== prevRank + 1) {
      // Small rank gaps (e.g. 1-3) can occasionally happen if a player shifts across a page boundary during fetch,
      // but large gaps or many gaps indicate a missing page or corrupted scrape.
      const gap = Math.abs(entry.globalRank - (prevRank + 1));
      if (gap > 3) {
        throw new SnapshotValidationError(
          `Large rank discontinuity between #${prevRank} and #${entry.globalRank} (possible missing page).`
        );
      }
      rankGapCount += 1;
    }

    // Floor times must be non-decreasing across ascending ranks (allow 1s tolerance ONLY at a shifted rank gap)
    if (entry.timeSeconds < prevTime) {
      throw new SnapshotValidationError(
        `Non-monotonic floor time at rank #${entry.globalRank} (${entry.rsn}): ${entry.timeSeconds}s < previous ${prevTime}s.`
      );
    }

    prevRank = entry.globalRank;
    prevTime = entry.timeSeconds;
  }

  // Allow at most a tiny number of live boundary shifts across the entire fetch
  const maxAllowedShifts = Math.max(2, Math.ceil(snapshot.entries.length / 200));
  if (rankGapCount > maxAllowedShifts) {
    throw new SnapshotValidationError(
      `Too many rank discontinuities (${rankGapCount} > ${maxAllowedShifts}) — scrape may be inconsistent.`
    );
  }
}

/**
 * Sequentially fetch, deduplicate, and validate the official RuneScape 3 Solo Dungeoneering hiscores.
 */
export async function fetchOfficialSnapshot(
  options: FetchSnapshotOptions = {}
): Promise<{ snapshot: RawSnapshot; duplicatesRemoved: number; pagesFetched: number }> {
  const limit = options.limit ?? 1000;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`Invalid limit: ${limit}`);
  }

  const source: FetchSource = options.source ?? 'api';
  const pageSize = source === 'api' ? Math.min(Math.max(options.apiPageSize ?? 100, 1), 100) : 20;
  const delayMs = options.delayMs ?? 1000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRetries = options.maxRetries ?? 4;
  const baseBackoffMs = options.baseBackoffMs ?? 1500;
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const onProgress = options.onProgress;

  const basePagesNeeded = Math.ceil(limit / pageSize);
  // Allow up to 2 overflow pages if mid-fetch ranking shifts caused duplicates reducing unique count below limit
  const maxPagesToTry = basePagesNeeded + 2;

  const collected: RawHiscoreEntry[] = [];
  let totalOfficialEntries: number | null = null;
  let pagesFetched = 0;

  for (let pageIdx = 0; pageIdx < maxPagesToTry; pageIdx++) {
    if (pageIdx > 0 && delayMs > 0) {
      await sleepFn(delayMs);
    }

    let parsed: ParsedPageResult;
    if (source === 'api') {
      const url = buildApiPageUrl(pageIdx, pageSize);
      onProgress?.(`Fetching API page ${pageIdx + 1}/${basePagesNeeded} (${url})`);
      const res = await fetchWithRetry(url, 'application/json', {
        timeoutMs,
        maxRetries,
        baseBackoffMs,
        fetchFn,
        sleepFn,
        onProgress,
      });
      let json: unknown;
      try {
        json = await res.json();
      } catch (err) {
        throw new AcquisitionStructureError(
          `Failed to parse JSON from ${url}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      parsed = parseHiscoresApiPage(json, pageIdx);
    } else {
      const pageNum = pageIdx + 1;
      const url = buildHtmlPageUrl(pageNum);
      onProgress?.(`Fetching HTML page ${pageNum}/${basePagesNeeded} (${url})`);
      const res = await fetchWithRetry(
        url,
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        {
          timeoutMs,
          maxRetries,
          baseBackoffMs,
          fetchFn,
          sleepFn,
          onProgress,
        }
      );
      const html = await res.text();
      parsed = parseHiscoresHtmlPage(html, pageNum);
    }

    pagesFetched += 1;
    if (parsed.totalElements != null) {
      totalOfficialEntries = parsed.totalElements;
    }

    if (parsed.entries.length === 0) {
      break;
    }

    collected.push(...parsed.entries);

    const { entries: uniqueSoFar } = deduplicateAndOrderEntries(collected, limit);
    const effectiveTarget =
      totalOfficialEntries != null ? Math.min(limit, totalOfficialEntries) : limit;

    if (uniqueSoFar.length >= effectiveTarget) {
      break;
    }

    if (parsed.entries.length < pageSize) {
      // Reached end of official hiscores
      break;
    }
  }

  const { entries, duplicatesRemoved } = deduplicateAndOrderEntries(collected, limit);
  const fetchedAt = options.nowIso ?? new Date().toISOString();
  const dataHash = computeSnapshotDataHash(entries);

  const snapshot: RawSnapshot = {
    schemaVersion: 1,
    source,
    sourceUrl: source === 'api' ? JAGEX_API_BASE_URL : JAGEX_HTML_BASE_URL,
    fetchedAt,
    dataHash,
    trackedLimit: limit,
    totalOfficialEntries,
    entries,
  };

  validateSnapshot(snapshot);
  return { snapshot, duplicatesRemoved, pagesFetched };
}
