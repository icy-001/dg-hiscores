<script lang="ts">
  import { formatFloorTime } from '@lib/normalize';
  import type { AccountRecord, CurationFile, RenameSuggestion } from '@lib/types';

  interface Props {
    suggestions: RenameSuggestion[];
    curation: CurationFile;
    accounts: AccountRecord[];
    onConfirm: (params: { accountId: string; fromRsn: string; toRsn: string }) => void;
    onReject: (params: {
      fromAccountId: string;
      toAccountId: string;
      fromRsn: string;
      toRsn: string;
    }) => void;
  }

  let { suggestions, curation, accounts, onConfirm, onReject }: Props = $props();

  let manualAccountId = $state('');
  let manualToRsn = $state('');
  let manualError = $state<string | null>(null);

  const pendingSuggestions = $derived.by(() => {
    const confirmedIds = new Set(curation.confirmedRenames.map((r) => r.accountId));
    const rejectedPairs = new Set(
      curation.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`)
    );
    return suggestions.filter(
      (s) =>
        !confirmedIds.has(s.fromAccountId) &&
        !rejectedPairs.has(`${s.fromAccountId}::${s.toAccountId}`)
    );
  });

  interface RenameOption {
    id: string;
    currentRsn: string;
    statusLabel: string;
  }

  const sortedAccounts = $derived.by((): RenameOption[] => {
    const out: RenameOption[] = [];
    const seen = new Set<string>();

    for (const a of accounts) {
      if (a.mergedInto) continue;
      seen.add(a.id);
      out.push({
        id: a.id,
        currentRsn: a.currentRsn,
        statusLabel: a.inTrackedRange && a.currentGlobalRank ? `#${a.currentGlobalRank}` : 'out of range',
      });
    }

    // Also include pre-seeded accounts from curation.json not yet observed in registry
    for (const rule of Object.values(curation.accounts)) {
      if (seen.has(rule.accountId)) continue;
      out.push({
        id: rule.accountId,
        currentRsn: rule.labelRsn,
        statusLabel: 'pre-seeded / unobserved',
      });
    }

    return out.sort((a, b) => a.currentRsn.localeCompare(b.currentRsn));
  });

  const activeRsnOptions = $derived(
    accounts
      .filter((a) => !a.mergedInto && a.inTrackedRange)
      .map((a) => a.currentRsn)
      .sort((a, b) => a.localeCompare(b))
  );

  function submitManualRename() {
    manualError = null;
    const acc = sortedAccounts.find((a) => a.id === manualAccountId);
    if (!acc) {
      manualError = 'Select an existing account.';
      return;
    }
    if (!manualToRsn.trim()) {
      manualError = 'Enter the new display name.';
      return;
    }
    try {
      onConfirm({
        accountId: acc.id,
        fromRsn: acc.currentRsn,
        toRsn: manualToRsn.trim(),
      });
      manualAccountId = '';
      manualToRsn = '';
    } catch (err) {
      manualError = err instanceof Error ? err.message : String(err);
    }
  }

  const CONF_LABELS: Record<RenameSuggestion['confidence'], string> = {
    very_high: 'Very High',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  };
</script>

<div class="rename-layout">
  <div class="panel">
    <h2 class="panel-title">Pending Rename Suggestions ({pendingSuggestions.length})</h2>
    <p class="help-text">
      Confirming a rename merges the new account into the permanent account ID, preserving ownership,
      classifications, overrides, performance history, and previous RSNs. Identities are never merged automatically.
    </p>

    {#if pendingSuggestions.length === 0}
      <div class="empty-state">No pending rename suggestions between snapshots.</div>
    {:else}
      <div class="suggestion-list">
        {#each pendingSuggestions as s (s.id)}
          <div class="suggestion-card">
            <div class="suggestion-head">
              <div>
                <strong class="rsn-from">{s.fromRsn}</strong>
                <span class="arrow">→</span>
                <strong class="rsn-to">{s.toRsn}</strong>
                <span class="meta-inline mono">
                  {formatFloorTime(s.fromTimeSeconds)} (#{s.fromGlobalRank} → #{s.toGlobalRank})
                </span>
              </div>
              <div class="conf-group">
                <span class="conf-badge conf-{s.confidence}">
                  {CONF_LABELS[s.confidence]} ({s.score}/100)
                </span>
                <button
                  type="button"
                  class="btn btn-confirm"
                  onclick={() =>
                    onConfirm({
                      accountId: s.fromAccountId,
                      fromRsn: s.fromRsn,
                      toRsn: s.toRsn,
                    })}
                >
                  Confirm Rename
                </button>
                <button
                  type="button"
                  class="btn btn-reject"
                  onclick={() =>
                    onReject({
                      fromAccountId: s.fromAccountId,
                      toAccountId: s.toAccountId,
                      fromRsn: s.fromRsn,
                      toRsn: s.toRsn,
                    })}
                >
                  Reject
                </button>
              </div>
            </div>
            <ul class="reason-list">
              {#each s.reasons as reason}
                <li>{reason}</li>
              {/each}
            </ul>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <div class="panel">
    <h2 class="panel-title">Manual Rename Confirmation / Correction</h2>
    <p class="help-text">
      Use this when an account renamed outside automatic detection (e.g., renamed and improved PB simultaneously without a matching record ID).
    </p>
    <div class="manual-form">
      <select class="select-input" bind:value={manualAccountId} aria-label="Select source account">
        <option value="">Select original account…</option>
        {#each sortedAccounts as acc (acc.id)}
          <option value={acc.id}>
            {acc.currentRsn} ({acc.id}, {acc.statusLabel})
          </option>
        {/each}
      </select>
      <input
        type="text"
        class="search-input"
        style="max-width: 240px;"
        list="active-rsn-datalist"
        placeholder="New RSN (exact spelling)…"
        bind:value={manualToRsn}
      />
      <datalist id="active-rsn-datalist">
        {#each activeRsnOptions as rsn}
          <option value={rsn}></option>
        {/each}
      </datalist>
      <button type="button" class="btn btn-gold" onclick={submitManualRename}>
        Add Confirmed Rename
      </button>
    </div>
    {#if manualError}
      <div class="err-msg">{manualError}</div>
    {/if}

    {#if curation.confirmedRenames.length > 0}
      <h3 class="sub-heading">Confirmed Renames ({curation.confirmedRenames.length})</h3>
      <ul class="confirmed-list">
        {#each curation.confirmedRenames as cr (cr.id)}
          <li class="mono">
            {cr.fromRsn} → {cr.toRsn} <span class="muted">({cr.accountId})</span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .help-text {
    color: var(--text-secondary);
    font-size: 12.5px;
    margin: 0 0 12px;
  }

  .suggestion-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .suggestion-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
  }

  .suggestion-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .rsn-from {
    color: var(--text-secondary);
  }

  .rsn-to {
    color: var(--text-gold-bright);
  }

  .arrow {
    margin: 0 6px;
    color: var(--text-muted);
  }

  .meta-inline {
    margin-left: 10px;
    font-size: 12px;
    color: var(--text-muted);
  }

  .conf-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .conf-badge {
    padding: 2px 7px;
    border-radius: 3px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid transparent;
  }

  .conf-very_high,
  .conf-high {
    color: var(--cls-legit-text);
    background: var(--cls-legit-bg);
    border-color: var(--cls-legit-border);
  }

  .conf-medium {
    color: var(--cls-notsure-text);
    background: var(--cls-notsure-bg);
    border-color: var(--cls-notsure-border);
  }

  .conf-low {
    color: var(--cls-bought-text);
    background: var(--cls-bought-bg);
    border-color: var(--cls-bought-border);
  }

  .btn-confirm {
    border-color: var(--cls-legit-border);
    background: var(--cls-legit-bg);
    color: var(--cls-legit-text);
  }

  .btn-reject {
    border-color: var(--cls-bought-border);
    background: var(--cls-bought-bg);
    color: var(--cls-bought-text);
  }

  .reason-list {
    margin: 8px 0 0 18px;
    padding: 0;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .reason-list li {
    margin-bottom: 2px;
  }

  .manual-form {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }

  .err-msg {
    margin-top: 8px;
    color: var(--cls-bought-text);
    font-size: 12px;
  }

  .sub-heading {
    margin: 14px 0 6px;
    font-size: 12px;
    color: var(--text-secondary);
    text-transform: uppercase;
  }

  .confirmed-list {
    margin: 0;
    padding-left: 18px;
    font-size: 12px;
    color: var(--text-primary);
  }

  .muted {
    color: var(--text-muted);
  }
</style>
