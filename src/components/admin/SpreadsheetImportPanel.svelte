<script lang="ts">
  import { applySpreadsheetImport, type SpreadsheetImportPreview } from '@lib/engine/importer';
  import type { Classification, CurationFile, RegistryFile } from '@lib/types';

  interface Props {
    curation: CurationFile;
    registry: RegistryFile;
    onApplyDraft: (updated: CurationFile, summary: string) => void;
  }

  let { curation, registry, onApplyDraft }: Props = $props();

  let rawText = $state('');
  let defaultClassification = $state<'' | Classification>('');
  let applyClassificationToAlts = $state(true);

  const previewResult = $derived.by(() => {
    if (!rawText.trim()) return null;
    return applySpreadsheetImport({
      rawText,
      curation,
      registry,
      defaultClassification: defaultClassification || null,
      applyClassificationToAlts,
    });
  });

  function handleFileUpload(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    file.text().then((content) => {
      rawText = content;
    });
  }

  function applyImport() {
    if (!previewResult || previewResult.preview.rows.length === 0) return;
    onApplyDraft(
      previewResult.updatedCuration,
      `Imported ${previewResult.preview.rows.length} spreadsheet rows (${previewResult.preview.groupsToCreateOrUpdate} groups, ${previewResult.preview.classificationsToUpdate} classification updates)`
    );
    rawText = '';
  }

  function loadExample() {
    rawText = [
      'Player\tClassification\tAlts',
      'Joris\tLegit\tPlink 11, J oris, DG Noob, Jor',
      'ExampleRunner\tBought\tExampleAlt1, ExampleAlt2',
    ].join('\n');
  }
</script>

<div class="panel">
  <div class="import-head">
    <h2 class="panel-title" style="margin: 0;">Import Spreadsheet Data (CSV or Tab-Separated)</h2>
    <div class="import-tools">
      <button type="button" class="btn" onclick={loadExample}>Load example format</button>
      <label class="btn" style="cursor: pointer;">
        Upload .csv / .tsv
        <input type="file" accept=".csv,.tsv,.txt" hidden onchange={handleFileUpload} />
      </label>
    </div>
  </div>

  <p class="help-text">
    Paste rows directly from Google Sheets / Excel (tab-separated) or CSV. Supports columns like
    <code>Player, Classification, Alts</code> as well as leaderboard pastes like
    <code>Rank, Global, Player, Time, Alt1, Alt2…</code>. Changes are applied to your unsaved draft first so you can review, preview, or undo before saving.
  </p>

  <div class="import-options">
    <label class="opt-label">
      <span>Default classification (when row omits one):</span>
      <select class="select-input" bind:value={defaultClassification}>
        <option value="">Leave unchanged</option>
        <option value="legit">Legit</option>
        <option value="bought">Bought</option>
        <option value="not_sure">Not sure</option>
      </select>
    </label>

    <label class="opt-check">
      <input type="checkbox" bind:checked={applyClassificationToAlts} />
      <span>Apply row classification to listed alt accounts too</span>
    </label>
  </div>

  <textarea
    class="import-textarea mono"
    rows="8"
    bind:value={rawText}
    placeholder={"Player\tClassification\tAlts\nBorn for DG\tLegit\tBorn for XP\n..."}
  ></textarea>

  {#if previewResult}
    {@const p = previewResult.preview as SpreadsheetImportPreview}
    <div class="preview-box">
      <div class="stat-strip" style="margin-bottom: 10px;">
        <div class="stat-pill">
          <div class="stat-label">Parsed Rows</div>
          <div class="stat-value tabular">{p.rows.length}</div>
        </div>
        <div class="stat-pill">
          <div class="stat-label">Matched Accounts</div>
          <div class="stat-value tabular">{p.matchedAccountCount}</div>
        </div>
        <div class="stat-pill">
          <div class="stat-label">Pre-seeded (New)</div>
          <div class="stat-value tabular">{p.newSeedAccountCount}</div>
        </div>
        <div class="stat-pill">
          <div class="stat-label">Groups Updated</div>
          <div class="stat-value tabular">{p.groupsToCreateOrUpdate}</div>
        </div>
        <div class="stat-pill">
          <div class="stat-label">Classifications Changed</div>
          <div class="stat-value tabular">{p.classificationsToUpdate}</div>
        </div>
      </div>

      {#if p.warnings.length > 0}
        <div class="warn-box">
          <strong>Warnings:</strong>
          <ul>
            {#each p.warnings as w}
              <li>{w}</li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if p.rows.length > 0}
        <div class="table-frame" style="max-height: 260px; overflow-y: auto; margin-bottom: 10px;">
          <table class="lb-table">
            <thead>
              <tr>
                <th>Line</th>
                <th>Player</th>
                <th>Classification</th>
                <th>Alternate Accounts</th>
              </tr>
            </thead>
            <tbody>
              {#each p.rows.slice(0, 100) as row}
                <tr class="lb-row">
                  <td class="tabular">{row.lineNumber}</td>
                  <td><strong>{row.playerName}</strong></td>
                  <td>{row.classification ?? '(unchanged)'}</td>
                  <td>{row.alts.length > 0 ? row.alts.join(', ') : '—'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>

        <button type="button" class="btn btn-gold" onclick={applyImport}>
          Apply {p.rows.length} Row(s) to Draft
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .import-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }

  .import-tools {
    display: flex;
    gap: 6px;
  }

  .help-text {
    color: var(--text-secondary);
    font-size: 12.5px;
    margin: 0 0 10px;
  }

  .import-options {
    display: flex;
    gap: 16px;
    align-items: center;
    margin-bottom: 10px;
    flex-wrap: wrap;
    font-size: 12.5px;
  }

  .opt-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text-secondary);
  }

  .opt-check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-secondary);
    cursor: pointer;
  }

  .import-textarea {
    width: 100%;
    padding: 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-strong);
    background: var(--bg-input);
    color: var(--text-primary);
    font-size: 12.5px;
    resize: vertical;
  }

  .preview-box {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--border-subtle);
  }

  .warn-box {
    background: var(--cls-notsure-bg);
    border: 1px solid var(--cls-notsure-border);
    color: var(--cls-notsure-text);
    border-radius: var(--radius-sm);
    padding: 8px 12px;
    margin-bottom: 10px;
    font-size: 12px;
  }

  .warn-box ul {
    margin: 4px 0 0 18px;
    padding: 0;
  }
</style>
