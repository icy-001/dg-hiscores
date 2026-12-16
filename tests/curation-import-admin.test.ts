import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startAdminApiServer, type AdminServerHandle } from '../src/lib/admin-server-core.js';
import {
  assignAccountToPlayer,
  bulkClassifyAccounts,
  computePendingDiff,
  groupAccountsAsPlayer,
  setAccountClassification,
  setPerformanceOverride,
  setPlayerDisplayName,
  setPlayerMainAccount,
  splitAccountFromPlayer,
  UndoStack,
} from '../src/lib/admin-mutations.js';
import { createInitialCuration, validateCuration } from '../src/lib/engine/curation.js';
import { applySpreadsheetImport, parseSpreadsheetImport } from '../src/lib/engine/importer.js';
import { computeSnapshotDataHash } from '../src/lib/acquisition/fetcher.js';
import { createEmptyHistory, createEmptyRegistry, processSnapshot } from '../src/lib/engine/processor.js';
import { buildSiteData } from '../src/lib/engine/site-builder.js';
import { getDataPaths, saveGeneratedStore, writeJsonAtomic } from '../src/lib/storage.js';
import type { CurationFile, RawSnapshot, RegistryFile } from '../src/lib/types.js';

const tempDirs: string[] = [];
const handles: AdminServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Manual curation validation', () => {
  it('validates the initial seeded curation cleanly and catches structural violations', () => {
    const initial = createInitialCuration('2026-12-16T00:00:00.000Z');
    const res = validateCuration(initial);
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);

    // Duplicate ownership violation
    const bad = structuredClone(initial);
    bad.players.push({
      id: 'pl_conflict',
      displayName: 'Conflict',
      mainAccountId: 'acc_joris',
      accountIds: ['acc_joris'], // already owned by pl_joris
    });
    const badRes = validateCuration(bad);
    expect(badRes.valid).toBe(false);
    expect(badRes.errors.some((e) => e.message.includes('multiple players'))).toBe(true);

    // Missing / invalid mainAccountId violation
    const badMain = structuredClone(initial);
    badMain.players[0]!.mainAccountId = 'acc_not_owned';
    expect(validateCuration(badMain).valid).toBe(false);

    // Invalid classification value
    const badCls = structuredClone(initial);
    (badCls.accounts.acc_fiery001 as any).classification = 'cheated';
    expect(validateCuration(badCls).valid).toBe(false);
  });
});

describe('CSV and tab-separated spreadsheet imports', () => {
  it('parses quoted CSV, pasted TSV, and headerless spreadsheet rows and applies cleanly to curation', () => {
    const tsv = [
      'Player\tClassification\tAlts',
      'Joris\tLegit\tPlink 11, J oris, NewJorisAlt',
      'SellerGuy\tBought\tSellerAlt1; SellerAlt2',
    ].join('\n');

    const parsedTsv = parseSpreadsheetImport(tsv);
    expect(parsedTsv.rows).toHaveLength(2);
    expect(parsedTsv.rows[0]!.alts).toEqual(['Plink 11', 'J oris', 'NewJorisAlt']);
    expect(parsedTsv.rows[1]!.classification).toBe('bought');

    const headerless = [
      '1\t1\tL2ggs\t4:42\tLegit',
      '2\t4\tBorn for DG\t4:55\tBorn for XP\tExtraAlt',
    ].join('\n');
    const parsedHeaderless = parseSpreadsheetImport(headerless, 'legit');
    expect(parsedHeaderless.rows).toHaveLength(2);
    expect(parsedHeaderless.rows[0]!.playerName).toBe('L2ggs');
    expect(parsedHeaderless.rows[1]!.playerName).toBe('Born for DG');
    expect(parsedHeaderless.rows[1]!.alts).toEqual(['Born for XP', 'ExtraAlt']);

    const csv = 'Player,Status,Alts\n"Bib Bab Bob",Legit,"Lourensnt, ExtraBib"\n';
    const initial = createInitialCuration('2026-12-16T00:00:00.000Z');
    const emptyReg = createEmptyRegistry('2026-12-16T00:00:00.000Z');
    const applied = applySpreadsheetImport({
      rawText: csv,
      curation: initial,
      registry: emptyReg,
    });

    expect(applied.preview.rows).toHaveLength(1);
    const bib = applied.updatedCuration.players.find((p) => p.displayName === 'Bib Bab Bob')!;
    expect(bib.accountIds.length).toBe(3);
    expect(validateCuration(applied.updatedCuration).valid).toBe(true);
  });
});

describe('Admin mutations, undo/redo stack, and pending diffs', () => {
  it('supports classification, bulk updates, grouping, splitting, renaming display name, overrides, and full undo/redo', () => {
    const base = createInitialCuration('2026-12-16T00:00:00.000Z');
    const registry: RegistryFile = createEmptyRegistry('2026-12-16T00:00:00.000Z');
    const stack = new UndoStack<CurationFile>(base);

    // 1. Classify a new account
    const step1 = stack.push(
      setAccountClassification(stack.state, 'acc_00001', 'RunnerOne', 'bought')
    );
    expect(step1.accounts.acc_00001!.classification).toBe('bought');

    // 2. Bulk classify
    const step2 = stack.push(
      bulkClassifyAccounts(
        stack.state,
        [
          { accountId: 'acc_00002', labelRsn: 'RunnerTwo' },
          { accountId: 'acc_00003', labelRsn: 'RunnerThree' },
        ],
        'legit'
      )
    );
    expect(step2.accounts.acc_00002!.classification).toBe('legit');
    expect(step2.accounts.acc_00003!.classification).toBe('legit');

    // 3. Group accounts as a player with explicit Main account & set custom known player name
    const step3 = stack.push(
      groupAccountsAsPlayer(stack.state, ['acc_00002', 'acc_00003'], 'RunnerTwo', 'acc_00003')
    );
    const player = step3.players.find((p) => p.displayName === 'RunnerTwo')!;
    expect(player.accountIds).toEqual(['acc_00002', 'acc_00003']);
    expect(player.mainAccountId).toBe('acc_00003');

    const step3b = stack.push(setPlayerMainAccount(stack.state, player.id, 'acc_00002'));
    expect(step3b.players.find((p) => p.id === player.id)!.mainAccountId).toBe('acc_00002');

    const step4 = stack.push(
      setPlayerDisplayName(stack.state, {
        playerId: player.id,
        accountId: 'acc_00002',
        newDisplayName: 'Runner Preferred',
      })
    );
    expect(step4.players.find((p) => p.id === player.id)!.displayName).toBe('Runner Preferred');

    // 4. Assign another account to that player & then split one off
    const step5 = stack.push(assignAccountToPlayer(stack.state, 'acc_00001', player.id));
    expect(step5.players.find((p) => p.id === player.id)!.accountIds).toContain('acc_00001');

    const step6 = stack.push(splitAccountFromPlayer(stack.state, 'acc_00001'));
    expect(step6.players.find((p) => p.id === player.id)!.accountIds).not.toContain('acc_00001');

    // 5. Add performance-specific override
    const step7 = stack.push(
      setPerformanceOverride(stack.state, {
        accountId: 'acc_00001',
        labelRsn: 'RunnerOne',
        timeSeconds: 310,
        classification: 'legit',
      })
    );
    expect(step7.accounts.acc_00001!.performanceOverrides).toHaveLength(1);

    // Pending diff reports our unsaved mutations
    const diff = computePendingDiff(base, stack.state, registry);
    expect(diff.some((d) => d.category === 'classification')).toBe(true);
    expect(diff.some((d) => d.category === 'override')).toBe(true);
    expect(diff.some((d) => d.category === 'ownership')).toBe(true);

    // Undo and redo restore exact snapshots
    expect(stack.canUndo).toBe(true);
    const undone = stack.undo()!;
    expect(undone.accounts.acc_00001!.performanceOverrides).toBeUndefined();
    expect(stack.canRedo).toBe(true);
    const redone = stack.redo()!;
    expect(redone.accounts.acc_00001!.performanceOverrides).toHaveLength(1);
  });
});

describe('Localhost-only Admin HTTP API security and persistence', () => {
  it('loads state, validates, persists curation atomically, logs history, and rejects cross-origin writes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-admin-test-'));
    tempDirs.push(tmpDir);
    const paths = getDataPaths(tmpDir);

    const t0 = '2026-12-16T00:00:00.000Z';
    const initialCuration = createInitialCuration(t0);
    writeJsonAtomic(paths.curationPath, initialCuration, true);

    const entries = [
      { globalRank: 1, rsn: 'L2ggs', normalizedRsn: 'l2ggs', timeSeconds: 282 },
      { globalRank: 2, rsn: 'MysteryRunner', normalizedRsn: 'mysteryrunner', timeSeconds: 300 },
    ];
    const snap: RawSnapshot = {
      schemaVersion: 1,
      source: 'api',
      sourceUrl: 'https://example.test',
      fetchedAt: t0,
      dataHash: computeSnapshotDataHash(entries),
      trackedLimit: 2,
      totalOfficialEntries: 2,
      entries,
    };

    const processed = processSnapshot({
      snapshot: snap,
      previousSnapshot: null,
      registry: createEmptyRegistry(t0),
      history: createEmptyHistory(),
      curation: initialCuration,
    });
    const siteData = buildSiteData({
      latestSnapshot: snap,
      registry: processed.registry,
      history: processed.history,
      curation: initialCuration,
    });
    saveGeneratedStore(paths, {
      latestRaw: snap,
      registry: processed.registry,
      history: processed.history,
      suggestions: processed.suggestions,
      siteData,
    });

    const handle = await startAdminApiServer(tmpDir, 0);
    handles.push(handle);
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1. Reject cross-origin POST
    const csrfRes = await fetch(`${baseUrl}/api/admin/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ curation: initialCuration }),
    });
    expect(csrfRes.status).toBe(403);

    // 2. Fetch state
    const stateRes = await fetch(`${baseUrl}/api/admin/state`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as { curation: CurationFile; registry: RegistryFile };
    const mysteryId = Object.values(state.registry.accounts).find(
      (a) => a.currentRsn === 'MysteryRunner'
    )!.id;

    // 3. Reject invalid curation without overwriting file
    const invalidRes = await fetch(`${baseUrl}/api/admin/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ curation: { schemaVersion: 999 } }),
    });
    expect(invalidRes.status).toBe(400);

    // 4. Save valid classification update
    const updated = setAccountClassification(state.curation, mysteryId, 'MysteryRunner', 'bought');
    const saveRes = await fetch(`${baseUrl}/api/admin/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ curation: updated }),
    });
    expect(saveRes.status).toBe(200);
    const saveBody = (await saveRes.json()) as { ok: boolean; historyEventsLogged: number };
    expect(saveBody.ok).toBe(true);
    expect(saveBody.historyEventsLogged).toBe(1);

    // Verify persisted curation.json & rebuilt site-data.json on disk
    const persistedCuration = JSON.parse(fs.readFileSync(paths.curationPath, 'utf8')) as CurationFile;
    expect(persistedCuration.accounts[mysteryId]!.classification).toBe('bought');

    const persistedSite = JSON.parse(fs.readFileSync(paths.siteDataPath, 'utf8'));
    expect(persistedSite.current.counts.bought).toBe(1);
    expect(persistedSite.current.categories.bought[0].playerName).toBe('MysteryRunner');
  });
});
