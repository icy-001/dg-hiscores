import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseHiscoresApiPage } from '../src/lib/acquisition/api-client.js';
import {
  computeSnapshotDataHash,
  deduplicateAndOrderEntries,
  fetchOfficialSnapshot,
  SnapshotValidationError,
  validateSnapshot,
} from '../src/lib/acquisition/fetcher.js';
import {
  AcquisitionStructureError,
  parseHiscoresHtmlPage,
} from '../src/lib/acquisition/html-parser.js';
import type { RawHiscoreEntry, RawSnapshot } from '../src/lib/types.js';

const FIXTURES_DIR = path.resolve(process.cwd(), 'tests', 'fixtures');

describe('Real captured HTML and JSON fixture parsing', () => {
  it('parses real captured HTML pages 1, 2, and 50 while skipping loading placeholders', () => {
    const p1Html = fs.readFileSync(path.join(FIXTURES_DIR, 'page-1.html'), 'utf8');
    const p2Html = fs.readFileSync(path.join(FIXTURES_DIR, 'page-2.html'), 'utf8');
    const p50Html = fs.readFileSync(path.join(FIXTURES_DIR, 'page-50.html'), 'utf8');

    const p1 = parseHiscoresHtmlPage(p1Html, 1);
    expect(p1.entries).toHaveLength(20);
    expect(p1.skippedLoadingRows).toBeGreaterThan(20);
    expect(p1.pageNumber).toBe(1);
    expect(p1.totalPages).toBeGreaterThan(1000);
    expect(p1.entries[0]).toMatchObject({
      globalRank: 1,
      rsn: 'L2ggs',
      normalizedRsn: 'l2ggs',
      timeSeconds: 282,
      officialCompletedAt: null,
    });
    // Verifies nonbreaking spaces in "Born\u00A0For\u00A0DG" are cleaned while preserving original casing
    expect(p1.entries[3]).toMatchObject({
      globalRank: 4,
      rsn: 'Born For DG',
      normalizedRsn: 'born for dg',
      timeSeconds: 295,
    });

    const p2 = parseHiscoresHtmlPage(p2Html, 2);
    expect(p2.entries).toHaveLength(20);
    expect(p2.entries[0]!.globalRank).toBe(21);
    expect(p2.entries[19]!.globalRank).toBe(40);

    const p50 = parseHiscoresHtmlPage(p50Html, 50);
    expect(p50.entries).toHaveLength(20);
    expect(p50.entries[0]!.globalRank).toBe(981);
    expect(p50.entries[19]!.globalRank).toBe(1000);
    expect(p50.entries[19]!.timeSeconds).toBe(676);
  });

  it('parses real Jagex JSON API fixture and matches HTML page 1 row-for-row', () => {
    const apiRaw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'api-page-0.json'), 'utf8'));
    const htmlRaw = fs.readFileSync(path.join(FIXTURES_DIR, 'page-1.html'), 'utf8');

    const apiParsed = parseHiscoresApiPage(apiRaw, 0);
    const htmlParsed = parseHiscoresHtmlPage(htmlRaw, 1);

    expect(apiParsed.entries).toHaveLength(20);
    expect(apiParsed.totalElements).toBeGreaterThan(20_000);

    for (let i = 0; i < 20; i++) {
      expect(apiParsed.entries[i]!.globalRank).toBe(htmlParsed.entries[i]!.globalRank);
      expect(apiParsed.entries[i]!.rsn).toBe(htmlParsed.entries[i]!.rsn);
      expect(apiParsed.entries[i]!.timeSeconds).toBe(htmlParsed.entries[i]!.timeSeconds);
      expect(apiParsed.entries[i]!.officialCompletedAt).toBeTruthy();
      expect(apiParsed.entries[i]!.jagexGroupId).toBeGreaterThan(0);
    }
  });

  it('throws AcquisitionStructureError on loading-only, malformed, or truncated HTML', () => {
    expect(() => parseHiscoresHtmlPage('')).toThrow(AcquisitionStructureError);
    expect(() =>
      parseHiscoresHtmlPage(
        '<html><body><div role="table" aria-busy="true"><div role="row"><div role="cell"></div></div></div>' +
          ' '.repeat(120) +
          '</body></html>'
      )
    ).toThrow(AcquisitionStructureError);
    expect(() =>
      parseHiscoresHtmlPage(
        '<html><body><div role="table"><div role="row"><div role="columnheader">Rank</div><div role="columnheader">Players</div></div>' +
          '<div role="row"><div role="cell">1</div><div role="cell">Foo</div></div>' +
          ' '.repeat(120) +
          '</div></body></html>'
      )
    ).toThrow(AcquisitionStructureError);
  });
});

describe('Pagination, rate-limiting retries, deduplication, and snapshot validation', () => {
  it('handles sequential HTML pagination, 429 rate-limit backoff, and boundary duplicates', async () => {
    const p1Html = fs.readFileSync(path.join(FIXTURES_DIR, 'page-1.html'), 'utf8');
    const p2Html = fs.readFileSync(path.join(FIXTURES_DIR, 'page-2.html'), 'utf8');

    let p2Attempts = 0;
    const sleeps: number[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('page=1')) {
        return new Response(p1Html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (url.includes('page=2')) {
        p2Attempts += 1;
        if (p2Attempts === 1) {
          return new Response('Rate limited', {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        return new Response(p2Html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const result = await fetchOfficialSnapshot({
      source: 'html',
      limit: 40,
      delayMs: 250,
      baseBackoffMs: 100,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      nowIso: '2026-12-16T18:00:00.000Z',
    });

    expect(p2Attempts).toBe(2);
    expect(result.pagesFetched).toBe(2);
    expect(result.snapshot.entries).toHaveLength(40);
    expect(result.snapshot.entries[0]!.globalRank).toBe(1);
    expect(result.snapshot.entries[39]!.globalRank).toBe(40);
    // Sequential delay between page 1 and 2 + retry backoff
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
  });

  it('deduplicates accounts appearing on adjacent pages when rankings shift mid-fetch', () => {
    const entries: RawHiscoreEntry[] = [
      { globalRank: 1, rsn: 'Alpha', normalizedRsn: 'alpha', timeSeconds: 280 },
      { globalRank: 2, rsn: 'Bravo', normalizedRsn: 'bravo', timeSeconds: 290 },
      // Bravo shifted from rank 2 to rank 3 during pagination
      { globalRank: 3, rsn: 'BRAVO', normalizedRsn: 'bravo', timeSeconds: 290 },
      { globalRank: 4, rsn: 'Charlie', normalizedRsn: 'charlie', timeSeconds: 295 },
    ];
    const { entries: deduped, duplicatesRemoved } = deduplicateAndOrderEntries(entries, 3);
    expect(duplicatesRemoved).toBe(1);
    expect(deduped.map((e) => e.rsn)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('rejects incomplete snapshots, missing rank 1, and non-monotonic times', () => {
    const makeEntry = (rank: number, rsn: string, timeSeconds: number): RawHiscoreEntry => ({
      globalRank: rank,
      rsn,
      normalizedRsn: rsn.toLowerCase(),
      timeSeconds,
    });

    const partial: RawSnapshot = {
      schemaVersion: 1,
      source: 'api',
      sourceUrl: 'https://example.test',
      fetchedAt: '2026-12-16T00:00:00.000Z',
      dataHash: 'abc',
      trackedLimit: 20,
      totalOfficialEntries: 500,
      entries: [makeEntry(1, 'A', 280), makeEntry(2, 'B', 285)],
    };
    expect(() => validateSnapshot(partial)).toThrow(SnapshotValidationError);

    const wrongStart: RawSnapshot = {
      ...partial,
      trackedLimit: 2,
      entries: [makeEntry(2, 'A', 280), makeEntry(3, 'B', 285)],
    };
    expect(() => validateSnapshot(wrongStart)).toThrow(SnapshotValidationError);

    const nonMonotonicTime: RawSnapshot = {
      ...partial,
      trackedLimit: 2,
      entries: [makeEntry(1, 'A', 300), makeEntry(2, 'B', 290)],
    };
    expect(() => validateSnapshot(nonMonotonicTime)).toThrow(SnapshotValidationError);

    const validEntries = [makeEntry(1, 'A', 280), makeEntry(2, 'B', 280)];
    const validSnap: RawSnapshot = {
      ...partial,
      trackedLimit: 2,
      dataHash: computeSnapshotDataHash(validEntries),
      entries: validEntries,
    };
    expect(() => validateSnapshot(validSnap)).not.toThrow();
  });
});
