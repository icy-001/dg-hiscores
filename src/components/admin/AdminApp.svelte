<script lang="ts">
  import {
    assignAccountToPlayer,
    bulkClassifyAccounts,
    computePendingDiff,
    confirmRename,
    groupAccountsAsPlayer,
    rejectRename,
    removePerformanceOverride,
    setAccountClassification,
    setPerformanceOverride,
    setPlayerDisplayName,
    setPlayerMainAccount,
    splitAccountFromPlayer,
    splitEntirePlayerGroup,
    UndoStack,
  } from '@lib/admin-mutations';
  import {
    buildAccountOwnerMap,
    CLASSIFICATION_THRESHOLD_SECONDS,
    getPlayerMainAccountId,
    resolveEffectiveClassification,
    validateCuration,
  } from '@lib/engine/curation';
  import { computeLeaderboards, type ActiveTrackedAccount } from '@lib/engine/leaderboard';
  import { applyConfirmedRenames, createEmptyHistory } from '@lib/engine/processor';
  import {
    clonePlain,
    formatFloorTime,
    formatUtcTimestamp,
    normalizeRsn,
    parseTimeToSeconds,
  } from '@lib/normalize';
  import type {
    AccountRecord,
    Classification,
    CurationFile,
    LeaderboardTab,
    RegistryFile,
    RenameSuggestionsFile,
  } from '@lib/types';
  import ClassificationBadge from '../ClassificationBadge.svelte';
  import LeaderboardTable from '../LeaderboardTable.svelte';
  import RenameSuggestionsPanel from './RenameSuggestionsPanel.svelte';
  import SpreadsheetImportPanel from './SpreadsheetImportPanel.svelte';

  type AdminView = 'accounts' | 'queue' | 'renames' | 'import' | 'preview' | 'pending';

  interface AdminStatePayload {
    curation: CurationFile;
    registry: RegistryFile;
    suggestions: RenameSuggestionsFile;
    latestRaw: {
      fetchedAt: string;
      source: string;
      trackedLimit: number;
      totalOfficialEntries: number | null;
      entryCount: number;
    } | null;
    newlyDiscoveredIds: string[];
  }

  interface UnifiedAccountRow {
    accountId: string;
    rsn: string;
    previousRsns: string[];
    globalRank: number | null;
    timeSeconds: number | null;
    officialCompletedAt: string | null;
    inTrackedRange: boolean;
    accountClassification: Classification;
    effectiveClassification: Classification;
    hasPerformanceOverride: boolean;
    autoLegitByThreshold: boolean;
    ownerPlayerId: string | null;
    ownerDisplayName: string;
    ownerAccountCount: number;
    isMain: boolean;
    isNewlyDiscovered: boolean;
    searchBlob: string;
  }

  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let saving = $state(false);
  let statusBanner = $state<{ kind: 'ok' | 'err'; text: string } | null>(null);

  let savedCuration = $state<CurationFile | null>(null);
  let draftCuration = $state<CurationFile | null>(null);
  let registry = $state<RegistryFile | null>(null);
  let suggestions = $state<RenameSuggestionsFile | null>(null);
  let latestRawMeta = $state<AdminStatePayload['latestRaw']>(null);
  let newlyDiscoveredSet = $state<Set<string>>(new Set());

  let undoStack = new UndoStack<CurationFile | null>(null);
  let canUndo = $state(false);
  let canRedo = $state(false);

  // Navigation & filtering
  let activeView = $state<AdminView>('accounts');
  let searchQuery = $state('');
  let classFilter = $state<'all' | 'under_cutoff' | Classification | 'new' | 'grouped'>('all');
  let queueOnlyNew = $state(false);
  let autoAdvance = $state(true);
  let sessionClassifiedCount = $state(0);

  // Focus & bulk selection
  let focusedIndex = $state(0);
  let selectedIds = $state<Record<string, boolean>>({});
  let inspectedAccountId = $state<string | null>(null);
  let previewTab = $state<LeaderboardTab>('legit');

  // Group / Player modal form state
  let groupNameInput = $state('');
  let groupMainSelectId = $state('');
  let customPlayerNameInput = $state('');
  let assignTargetPlayerId = $state('');
  let overrideTimeInput = $state('');
  let overrideClassInput = $state<Classification>('legit');

  async function fetchAdminState() {
    loading = true;
    loadError = null;
    try {
      const res = await fetch('/api/admin/state', { cache: 'no-store' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${res.status} loading admin state`);
      }
      const data = (await res.json()) as AdminStatePayload;
      savedCuration = clonePlain(data.curation);
      draftCuration = clonePlain(data.curation);
      registry = data.registry;
      suggestions = data.suggestions;
      latestRawMeta = data.latestRaw;
      newlyDiscoveredSet = new Set(data.newlyDiscoveredIds);
      undoStack.reset(clonePlain(data.curation));
      syncUndoFlags();
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void fetchAdminState();
  });

  function syncUndoFlags() {
    canUndo = undoStack.canUndo;
    canRedo = undoStack.canRedo;
  }

  function commitDraft(next: CurationFile, toast?: string) {
    draftCuration = undoStack.push(next);
    syncUndoFlags();
    if (toast) {
      statusBanner = { kind: 'ok', text: toast };
    }
  }

  function handleUndo() {
    const prev = undoStack.undo();
    if (prev) {
      draftCuration = clonePlain(prev);
      syncUndoFlags();
      statusBanner = { kind: 'ok', text: 'Undid last change.' };
    }
  }

  function handleRedo() {
    const next = undoStack.redo();
    if (next) {
      draftCuration = clonePlain(next);
      syncUndoFlags();
      statusBanner = { kind: 'ok', text: 'Redid change.' };
    }
  }

  function handleDiscard() {
    if (!savedCuration) return;
    draftCuration = clonePlain(savedCuration);
    undoStack.reset(clonePlain(savedCuration));
    syncUndoFlags();
    selectedIds = {};
    statusBanner = { kind: 'ok', text: 'Reverted all unsaved changes.' };
  }

  // Unified account list combining registry accounts + pre-seeded curation accounts
  const allUnifiedAccounts = $derived.by((): UnifiedAccountRow[] => {
    if (!draftCuration || !registry) return [];
    const ownerMap = buildAccountOwnerMap(draftCuration);
    const rows: UnifiedAccountRow[] = [];
    const seen = new Set<string>();

    for (const acc of Object.values(registry.accounts)) {
      if (acc.mergedInto) continue;
      seen.add(acc.id);
      const eff = resolveEffectiveClassification(
        acc.id,
        acc.currentTimeSeconds,
        acc.currentOfficialCompletedAt,
        draftCuration
      );
      const owner = ownerMap.get(acc.id);
      const isMain = owner ? getPlayerMainAccountId(owner) === acc.id : true;
      const prevNames = acc.previousRsns.map((p) => p.rsn);
      rows.push({
        accountId: acc.id,
        rsn: acc.currentRsn,
        previousRsns: prevNames,
        globalRank: acc.inTrackedRange ? acc.currentGlobalRank : null,
        timeSeconds: acc.currentTimeSeconds,
        officialCompletedAt: acc.currentOfficialCompletedAt ?? null,
        inTrackedRange: acc.inTrackedRange,
        accountClassification: eff.accountClassification,
        effectiveClassification: eff.effectiveClassification,
        hasPerformanceOverride: eff.hasPerformanceOverride,
        autoLegitByThreshold: eff.autoLegitByThreshold,
        ownerPlayerId: owner?.id ?? null,
        ownerDisplayName: owner?.displayName ?? acc.currentRsn,
        ownerAccountCount: owner?.accountIds.length ?? 1,
        isMain,
        isNewlyDiscovered: newlyDiscoveredSet.has(acc.id),
        searchBlob: [
          normalizeRsn(acc.currentRsn),
          normalizeRsn(owner?.displayName ?? ''),
          normalizeRsn(acc.id),
          ...prevNames.map((n) => normalizeRsn(n)),
        ].join(' | '),
      });
    }

    // Include pre-seeded curation accounts not yet observed in registry
    for (const rule of Object.values(draftCuration.accounts)) {
      if (seen.has(rule.accountId)) continue;
      const owner = ownerMap.get(rule.accountId);
      const isMain = owner ? getPlayerMainAccountId(owner) === rule.accountId : true;
      rows.push({
        accountId: rule.accountId,
        rsn: rule.labelRsn,
        previousRsns: [],
        globalRank: null,
        timeSeconds: null,
        officialCompletedAt: null,
        inTrackedRange: false,
        accountClassification: rule.classification,
        effectiveClassification: rule.classification,
        hasPerformanceOverride: Boolean(rule.performanceOverrides?.length),
        autoLegitByThreshold: false,
        ownerPlayerId: owner?.id ?? null,
        ownerDisplayName: owner?.displayName ?? rule.labelRsn,
        ownerAccountCount: owner?.accountIds.length ?? 1,
        isMain,
        isNewlyDiscovered: false,
        searchBlob: [
          normalizeRsn(rule.labelRsn),
          normalizeRsn(owner?.displayName ?? ''),
          normalizeRsn(rule.accountId),
        ].join(' | '),
      });
    }

    return rows.sort((a, b) => {
      if (a.globalRank != null && b.globalRank != null) return a.globalRank - b.globalRank;
      if (a.globalRank != null) return -1;
      if (b.globalRank != null) return 1;
      return a.rsn.localeCompare(b.rsn);
    });
  });

  const filteredAccounts = $derived.by(() => {
    const q = normalizeRsn(searchQuery);
    return allUnifiedAccounts.filter((row) => {
      if (activeView === 'queue') {
        if (row.effectiveClassification !== 'not_sure') return false;
        if (!row.inTrackedRange || row.timeSeconds === null || row.timeSeconds > CLASSIFICATION_THRESHOLD_SECONDS) {
          return false;
        }
        if (queueOnlyNew && !row.isNewlyDiscovered) return false;
      } else {
        if (classFilter === 'under_cutoff') {
          if (row.timeSeconds === null || row.timeSeconds > CLASSIFICATION_THRESHOLD_SECONDS) return false;
        }
        if (classFilter === 'legit' && row.effectiveClassification !== 'legit') return false;
        if (classFilter === 'bought' && row.effectiveClassification !== 'bought') return false;
        if (classFilter === 'not_sure' && row.effectiveClassification !== 'not_sure') return false;
        if (classFilter === 'new' && !row.isNewlyDiscovered) return false;
        if (classFilter === 'grouped' && row.ownerAccountCount <= 1) return false;
      }
      if (q && !row.searchBlob.includes(q)) return false;
      return true;
    });
  });

  // Clamp focused index cleanly when filter changes
  $effect(() => {
    if (focusedIndex >= filteredAccounts.length) {
      focusedIndex = Math.max(0, filteredAccounts.length - 1);
    }
  });

  const focusedAccount = $derived(filteredAccounts[focusedIndex] ?? null);

  const inspectedAccount = $derived.by(() => {
    const id = inspectedAccountId ?? focusedAccount?.accountId ?? null;
    if (!id) return null;
    return allUnifiedAccounts.find((r) => r.accountId === id) ?? null;
  });

  // Sync inspector inputs when inspectedAccount changes
  $effect(() => {
    const acc = inspectedAccount;
    if (!acc) return;
    customPlayerNameInput = acc.ownerDisplayName;
    assignTargetPlayerId = acc.ownerPlayerId ?? '';
    overrideTimeInput = acc.timeSeconds != null ? formatFloorTime(acc.timeSeconds) : '';
  });

  const validation = $derived.by(() => {
    if (!draftCuration || !registry) return { valid: true, errors: [], warnings: [] };
    return validateCuration(draftCuration, registry);
  });

  const pendingChanges = $derived.by(() => {
    if (!savedCuration || !draftCuration || !registry) return [];
    return computePendingDiff(savedCuration, draftCuration, registry);
  });

  const pendingRenameCount = $derived.by(() => {
    if (!suggestions || !draftCuration) return 0;
    const confirmed = new Set(draftCuration.confirmedRenames.map((r) => r.accountId));
    const rejected = new Set(
      draftCuration.rejectedRenames.map((r) => `${r.fromAccountId}::${r.toAccountId}`)
    );
    return suggestions.suggestions.filter(
      (s) => !confirmed.has(s.fromAccountId) && !rejected.has(`${s.fromAccountId}::${s.toAccountId}`)
    ).length;
  });

  const notSureCount = $derived(
    allUnifiedAccounts.filter(
      (a) =>
        a.effectiveClassification === 'not_sure' &&
        a.inTrackedRange &&
        a.timeSeconds !== null &&
        a.timeSeconds <= CLASSIFICATION_THRESHOLD_SECONDS
    ).length
  );

  const underCutoffCount = $derived(
    allUnifiedAccounts.filter(
      (a) => a.timeSeconds !== null && a.timeSeconds <= CLASSIFICATION_THRESHOLD_SECONDS
    ).length
  );

  const selectedAccountList = $derived(
    allUnifiedAccounts.filter((a) => Boolean(selectedIds[a.accountId]))
  );

  // Live preview of resulting leaderboard computed directly on the unsaved draft!
  // Also simulates any newly confirmed renames so you can verify merged identities before saving.
  const previewLeaderboard = $derived.by(() => {
    if (activeView !== 'preview' || !draftCuration || !registry) return null;
    const simRegistry = clonePlain(registry);
    const simCuration = clonePlain(draftCuration);
    applyConfirmedRenames({
      registry: simRegistry,
      history: createEmptyHistory(),
      curation: simCuration,
    });
    const active: ActiveTrackedAccount[] = Object.values(simRegistry.accounts)
      .filter((a) => !a.mergedInto && a.inTrackedRange && a.currentGlobalRank != null && a.currentTimeSeconds != null)
      .map((a) => ({
        accountId: a.id,
        rsn: a.currentRsn,
        previousRsns: a.previousRsns.map((p) => p.rsn),
        globalRank: a.currentGlobalRank!,
        timeSeconds: a.currentTimeSeconds!,
        exactTimeSeconds: a.currentExactTimeSeconds ?? null,
        officialCompletedAt: a.currentOfficialCompletedAt ?? null,
      }));
    return computeLeaderboards({
      asOf: latestRawMeta?.fetchedAt ?? new Date().toISOString(),
      trackedLimit: latestRawMeta?.trackedLimit ?? 1000,
      activeAccounts: active,
      knownAccounts: simRegistry.accounts,
      curation: simCuration,
    });
  });

  function classifyRow(row: UnifiedAccountRow, cls: Classification, advanceIfEnabled = false) {
    if (!draftCuration) return;
    if (row.autoLegitByThreshold && cls !== 'legit') {
      statusBanner = {
        kind: 'err',
        text: `Bought / Not sure only apply to floor times ≤ 6:15 (${row.rsn} is ${formatFloorTime(row.timeSeconds)}).`,
      };
      return;
    }
    const next = setAccountClassification(draftCuration, row.accountId, row.rsn, cls);
    commitDraft(next);
    if (row.effectiveClassification === 'not_sure' && cls !== 'not_sure') {
      sessionClassifiedCount += 1;
    }
    if (advanceIfEnabled && autoAdvance && activeView !== 'queue') {
      if (focusedIndex < filteredAccounts.length - 1) {
        focusedIndex += 1;
        inspectedAccountId = filteredAccounts[focusedIndex]?.accountId ?? null;
      }
    }
  }

  function handleBulkClassify(cls: Classification) {
    if (!draftCuration || selectedAccountList.length === 0) return;
    const eligible =
      cls === 'legit'
        ? selectedAccountList
        : selectedAccountList.filter((a) => !a.autoLegitByThreshold);
    if (eligible.length === 0) {
      statusBanner = {
        kind: 'err',
        text: 'None of the selected accounts have floor times ≤ 6:15 (Bought / Not sure apply only to ≤ 6:15).',
      };
      return;
    }
    const next = bulkClassifyAccounts(
      draftCuration,
      eligible.map((a) => ({ accountId: a.accountId, labelRsn: a.rsn })),
      cls
    );
    const skipped = selectedAccountList.length - eligible.length;
    commitDraft(
      next,
      skipped > 0
        ? `Classified ${eligible.length} account(s) as ${cls} (${skipped} > 6:15 skipped).`
        : `Classified ${eligible.length} account(s) as ${cls}.`
    );
    selectedIds = {};
  }

  function handleGroupSelected() {
    if (!draftCuration || selectedAccountList.length < 2) return;
    const chosenMain =
      selectedAccountList.find((a) => a.accountId === groupMainSelectId) ?? selectedAccountList[0]!;
    const name = groupNameInput.trim() || chosenMain.rsn;
    try {
      const next = groupAccountsAsPlayer(
        draftCuration,
        selectedAccountList.map((a) => a.accountId),
        name,
        chosenMain.accountId
      );
      commitDraft(
        next,
        `Grouped ${selectedAccountList.length} accounts under "${name}" (Main: ${chosenMain.rsn}).`
      );
      groupNameInput = '';
      groupMainSelectId = '';
      selectedIds = {};
    } catch (err) {
      statusBanner = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function handleSetMainAccount(playerId: string, accountId: string, rsn: string) {
    if (!draftCuration) return;
    try {
      const next = setPlayerMainAccount(draftCuration, playerId, accountId);
      commitDraft(next, `Designated ${rsn} as the player's Main account.`);
    } catch (err) {
      statusBanner = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function handleAssignOwner() {
    if (!draftCuration || !inspectedAccount || !assignTargetPlayerId) return;
    try {
      const next = assignAccountToPlayer(
        draftCuration,
        inspectedAccount.accountId,
        assignTargetPlayerId
      );
      const targetName =
        next.players.find((p) => p.id === assignTargetPlayerId)?.displayName ?? assignTargetPlayerId;
      commitDraft(next, `Assigned ${inspectedAccount.rsn} to ${targetName}.`);
    } catch (err) {
      statusBanner = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function handleSplitAccount() {
    if (!draftCuration || !inspectedAccount) return;
    const next = splitAccountFromPlayer(
      draftCuration,
      inspectedAccount.accountId,
      registry ?? undefined
    );
    commitDraft(next, `Split ${inspectedAccount.rsn} into a standalone account.`);
  }

  function handleSplitGroup(playerId: string, displayName: string) {
    if (!draftCuration) return;
    const next = splitEntirePlayerGroup(draftCuration, playerId);
    commitDraft(next, `Dissolved player group "${displayName}".`);
  }

  function handleSaveDisplayName() {
    if (!draftCuration || !inspectedAccount) return;
    try {
      const next = setPlayerDisplayName(draftCuration, {
        playerId: inspectedAccount.ownerPlayerId,
        accountId: inspectedAccount.accountId,
        newDisplayName: customPlayerNameInput,
      });
      commitDraft(next, `Updated preferred display name to "${customPlayerNameInput.trim()}".`);
    } catch (err) {
      statusBanner = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function handleAddPerformanceOverride() {
    if (!draftCuration || !inspectedAccount) return;
    try {
      const secs = parseTimeToSeconds(overrideTimeInput);
      if (secs > CLASSIFICATION_THRESHOLD_SECONDS && overrideClassInput !== 'legit') {
        statusBanner = {
          kind: 'err',
          text: 'Bought and Not sure overrides only apply to floor times ≤ 6:15.',
        };
        return;
      }
      const next = setPerformanceOverride(draftCuration, {
        accountId: inspectedAccount.accountId,
        labelRsn: inspectedAccount.rsn,
        timeSeconds: secs,
        classification: overrideClassInput,
        officialCompletedAt:
          secs === inspectedAccount.timeSeconds ? inspectedAccount.officialCompletedAt : null,
      });
      commitDraft(
        next,
        `Added ${overrideClassInput} override for ${inspectedAccount.rsn} at ${formatFloorTime(secs)}.`
      );
    } catch (err) {
      statusBanner = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function handleRemoveOverride(accountId: string, overrideId: string) {
    if (!draftCuration) return;
    const next = removePerformanceOverride(draftCuration, accountId, overrideId);
    commitDraft(next, 'Removed performance override.');
  }

  function toggleSelectVisible() {
    const slice = filteredAccounts.slice(0, 100);
    const allSelected = slice.length > 0 && slice.every((r) => selectedIds[r.accountId]);
    const next = { ...selectedIds };
    for (const r of slice) {
      if (allSelected) {
        delete next[r.accountId];
      } else {
        next[r.accountId] = true;
      }
    }
    selectedIds = next;
  }

  async function handleSaveToDisk() {
    if (!draftCuration || !validation.valid || saving) return;
    saving = true;
    statusBanner = null;
    try {
      const res = await fetch('/api/admin/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ curation: draftCuration }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error ?? `HTTP ${res.status} saving curation`);
      }
      savedCuration = clonePlain(body.curation);
      draftCuration = clonePlain(body.curation);
      registry = body.registry;
      suggestions = body.suggestions;
      undoStack.reset(clonePlain(body.curation));
      syncUndoFlags();
      statusBanner = {
        kind: 'ok',
        text: `Saved data/manual/curation.json & rebuilt site-data.json (${body.historyEventsLogged} history event(s), ${body.renamesApplied} rename(s) applied).`,
      };
    } catch (err) {
      statusBanner = {
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      saving = false;
    }
  }

  function scrollFocusedIntoView(idx: number) {
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-admin-row="${idx}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  function handleKeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    const isTyping =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);

    // Undo / Redo shortcuts work globally when not editing text
    if ((e.ctrlKey || e.metaKey) && !isTyping) {
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey)) {
        e.preventDefault();
        handleRedo();
        return;
      }
    }

    // Prevent accidental classification while typing in search fields or forms!
    if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
    if (activeView !== 'accounts' && activeView !== 'queue') return;
    if (filteredAccounts.length === 0) return;

    const key = e.key.toLowerCase();
    if (key === 'arrowdown') {
      e.preventDefault();
      focusedIndex = Math.min(filteredAccounts.length - 1, focusedIndex + 1);
      inspectedAccountId = filteredAccounts[focusedIndex]?.accountId ?? null;
      scrollFocusedIntoView(focusedIndex);
    } else if (key === 'arrowup') {
      e.preventDefault();
      focusedIndex = Math.max(0, focusedIndex - 1);
      inspectedAccountId = filteredAccounts[focusedIndex]?.accountId ?? null;
      scrollFocusedIntoView(focusedIndex);
    } else if (key === 'l' && focusedAccount) {
      e.preventDefault();
      classifyRow(focusedAccount, 'legit', true);
    } else if (key === 'b' && focusedAccount) {
      e.preventDefault();
      classifyRow(focusedAccount, 'bought', true);
    } else if (key === 'n' && focusedAccount) {
      e.preventDefault();
      classifyRow(focusedAccount, 'not_sure', true);
    }
  }

  const inspectedOverrides = $derived(
    inspectedAccount && draftCuration
      ? draftCuration.accounts[inspectedAccount.accountId]?.performanceOverrides ?? []
      : []
  );

  const inspectedGroupMembers = $derived.by(() => {
    if (!inspectedAccount?.ownerPlayerId || !draftCuration) return [];
    const p = draftCuration.players.find((pl) => pl.id === inspectedAccount.ownerPlayerId);
    if (!p) return [];
    const mainId = getPlayerMainAccountId(p);
    return p.accountIds
      .map((id) => allUnifiedAccounts.find((a) => a.accountId === id))
      .filter((x): x is UnifiedAccountRow => Boolean(x))
      .sort((a, b) => {
        const aMain = a.accountId === mainId;
        const bMain = b.accountId === mainId;
        if (aMain !== bMain) return aMain ? -1 : 1;
        return (a.globalRank ?? 999999) - (b.globalRank ?? 999999);
      });
  });
</script>

<svelte:window onkeydown={handleKeydown} />

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-group">
      <span class="brand">
        <span class="local-pill">LOCAL ONLY</span>
        <span>RS3 DG Curation Admin</span>
      </span>

      <nav class="primary-nav" aria-label="Admin sections">
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'accounts'}
          onclick={() => (activeView = 'accounts')}
        >
          Accounts ({allUnifiedAccounts.length})
        </button>
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'queue'}
          onclick={() => {
            activeView = 'queue';
            focusedIndex = 0;
          }}
        >
          Review Queue ({notSureCount})
        </button>
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'renames'}
          onclick={() => (activeView = 'renames')}
        >
          Renames ({pendingRenameCount})
        </button>
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'import'}
          onclick={() => (activeView = 'import')}
        >
          Import
        </button>
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'preview'}
          onclick={() => (activeView = 'preview')}
        >
          Preview
        </button>
        <button
          type="button"
          class="nav-link nav-btn"
          class:active={activeView === 'pending'}
          onclick={() => (activeView = 'pending')}
        >
          Pending ({pendingChanges.length})
        </button>
      </nav>
    </div>

    <div class="admin-actions">
      <button type="button" class="btn" disabled={!canUndo} onclick={handleUndo} title="Undo (Ctrl+Z)">
        ↶ Undo
      </button>
      <button type="button" class="btn" disabled={!canRedo} onclick={handleRedo} title="Redo (Ctrl+Y)">
        ↷ Redo
      </button>
      <button
        type="button"
        class="btn"
        disabled={pendingChanges.length === 0}
        onclick={handleDiscard}
      >
        Discard
      </button>
      <button
        type="button"
        class="btn btn-save"
        disabled={saving || !validation.valid || pendingChanges.length === 0}
        onclick={handleSaveToDisk}
      >
        {saving ? 'Saving…' : `Save (${pendingChanges.length})`}
      </button>
      <a class="official-link" href="/" target="_blank" rel="noopener noreferrer">
        Public Site ↗
      </a>
    </div>
  </div>
</header>

<main class="page-shell">
  {#if loading}
    <div class="empty-state" style="padding-top: 60px;">Connecting to local admin API…</div>
  {:else if loadError || !draftCuration || !registry || !suggestions}
    <div class="panel" style="margin-top: 24px;">
      <h1 class="section-title">Local Admin Server Unavailable</h1>
      <p style="color: var(--text-secondary);">{loadError}</p>
      <p style="color: var(--text-muted); font-size: 12px;">
        Start the local administration interface with <code>pnpm admin</code>.
      </p>
    </div>
  {:else}
    {#if statusBanner}
      <div class="toast" class:toast-err={statusBanner.kind === 'err'}>
        <span>{statusBanner.text}</span>
        <button type="button" class="toast-close" onclick={() => (statusBanner = null)}>×</button>
      </div>
    {/if}

    {#if !validation.valid}
      <div class="toast toast-err">
        <div>
          <strong>Validation failed — resolve before saving:</strong>
          {#each validation.errors as err}
            <div>{err.path}: {err.message}</div>
          {/each}
        </div>
      </div>
    {/if}

    {#if activeView === 'accounts' || activeView === 'queue'}
      <div class="shortcut-bar">
        <div class="shortcut-keys">
          <span>Shortcuts:</span>
          <kbd>↑</kbd><kbd>↓</kbd> Navigate
          <kbd>L</kbd> Legit
          <kbd>B</kbd> Bought
          <kbd>N</kbd> Not sure
          <kbd>Ctrl+Z</kbd> Undo
        </div>
        <div class="shortcut-right">
          <label class="opt-check">
            <input type="checkbox" bind:checked={autoAdvance} />
            <span>Auto-advance on L/B/N</span>
          </label>
          {#if activeView === 'queue'}
            <label class="opt-check">
              <input type="checkbox" bind:checked={queueOnlyNew} />
              <span>Newly discovered only ({newlyDiscoveredSet.size})</span>
            </label>
            <span class="tabular" style="color: var(--cls-legit-text);">
              {sessionClassifiedCount} classified this session
            </span>
          {/if}
        </div>
      </div>

      <div class="admin-toolbar">
        <div class="filter-row">
          <input
            type="search"
            class="search-input"
            style="width: 290px;"
            bind:value={searchQuery}
            placeholder="Search RSN, previous name, player, ID…"
          />

          {#if activeView === 'accounts'}
            <select class="select-input" bind:value={classFilter} aria-label="Filter accounts">
              <option value="all">All accounts ({allUnifiedAccounts.length})</option>
              <option value="under_cutoff">≤ 6:15 only ({underCutoffCount})</option>
              <option value="not_sure">Not sure ≤ 6:15 ({notSureCount})</option>
              <option value="legit">
                Legit ({allUnifiedAccounts.filter((a) => a.effectiveClassification === 'legit').length})
              </option>
              <option value="bought">
                Bought ≤ 6:15 ({allUnifiedAccounts.filter((a) => a.effectiveClassification === 'bought').length})
              </option>
              <option value="new">Newly discovered ({newlyDiscoveredSet.size})</option>
              <option value="grouped">
                Multi-account players ({allUnifiedAccounts.filter((a) => a.ownerAccountCount > 1).length})
              </option>
            </select>
          {/if}
        </div>

        {#if selectedAccountList.length > 0}
          <div class="bulk-bar">
            <strong class="tabular">{selectedAccountList.length} selected:</strong>
            <button type="button" class="btn btn-cls-legit" onclick={() => handleBulkClassify('legit')}>
              Set Legit
            </button>
            <button type="button" class="btn btn-cls-bought" onclick={() => handleBulkClassify('bought')}>
              Set Bought
            </button>
            <button type="button" class="btn btn-cls-not_sure" onclick={() => handleBulkClassify('not_sure')}>
              Set Not sure
            </button>
            {#if selectedAccountList.length >= 2}
              <input
                type="text"
                class="search-input"
                style="width: 155px;"
                bind:value={groupNameInput}
                placeholder={`Known name (${selectedAccountList[0]?.rsn})`}
              />
              <select
                class="select-input"
                bind:value={groupMainSelectId}
                aria-label="Designate Main account"
                title="Choose which selected account is the Main"
              >
                <option value="">Main: {selectedAccountList[0]?.rsn}</option>
                {#each selectedAccountList as sel (sel.accountId)}
                  <option value={sel.accountId}>Main: {sel.rsn}</option>
                {/each}
              </select>
              <button type="button" class="btn btn-gold" onclick={handleGroupSelected}>
                Group as Player
              </button>
            {/if}
            <button type="button" class="btn" onclick={() => (selectedIds = {})}>Clear</button>
          </div>
        {/if}
      </div>

      <div class="admin-split">
        <!-- Left: high-density account triage table -->
        <div class="table-frame admin-table-scroll">
          <table class="lb-table">
            <thead>
              <tr>
                <th style="width: 30px;">
                  <input
                    type="checkbox"
                    aria-label="Select visible accounts"
                    onclick={toggleSelectVisible}
                  />
                </th>
                <th class="num" style="width: 62px;">Global</th>
                <th>Account</th>
                <th class="num" style="width: 78px;">Time</th>
                <th>Player Group</th>
                <th style="width: 158px;">Quick Classify</th>
              </tr>
            </thead>
            <tbody>
              {#if filteredAccounts.length === 0}
                <tr>
                  <td colspan="6" class="empty-state">
                    {activeView === 'queue'
                      ? 'Review queue complete — zero Not sure accounts matching filter!'
                      : 'No accounts match your filter.'}
                  </td>
                </tr>
              {:else}
                {#each filteredAccounts.slice(0, 300) as row, idx (row.accountId)}
                  {@const isFocused = idx === focusedIndex}
                  <tr
                    class="lb-row admin-row"
                    class:even={idx % 2 === 1}
                    class:focused={isFocused}
                    data-admin-row={idx}
                    onclick={() => {
                      focusedIndex = idx;
                      inspectedAccountId = row.accountId;
                    }}
                  >
                    <td onclick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={Boolean(selectedIds[row.accountId])}
                        onchange={(e) => {
                          const checked = (e.currentTarget as HTMLInputElement).checked;
                          const next = { ...selectedIds };
                          if (checked) next[row.accountId] = true;
                          else delete next[row.accountId];
                          selectedIds = next;
                        }}
                        aria-label={`Select ${row.rsn}`}
                      />
                    </td>
                    <td class="num tabular muted-col">
                      {row.globalRank ? `#${row.globalRank}` : 'Out'}
                    </td>
                    <td>
                      <strong class="rsn-text">{row.rsn}</strong>
                      {#if row.isNewlyDiscovered}
                        <span class="new-pill">NEW</span>
                      {/if}
                      {#if row.hasPerformanceOverride}
                        <span class="badge badge-override" style="margin-left: 4px;">Ov</span>
                      {/if}
                      {#if row.previousRsns.length > 0}
                        <div class="sub-rsn">Prev: {row.previousRsns.join(', ')}</div>
                      {/if}
                    </td>
                    <td class="num mono">{formatFloorTime(row.timeSeconds)}</td>
                    <td class="owner-cell">
                      {#if row.ownerPlayerId}
                        <span class="role-badge role-{row.isMain ? 'main' : 'alt'}" style="margin-right: 4px;">
                          {row.isMain ? 'Main' : 'Alt'}
                        </span>
                        <span class="alt-chip">
                          {row.ownerDisplayName}{row.ownerAccountCount > 1 ? ` (${row.ownerAccountCount})` : ''}
                        </span>
                      {:else}
                        <span class="muted-col">Standalone</span>
                      {/if}
                    </td>
                    <td onclick={(e) => e.stopPropagation()}>
                      {#if row.autoLegitByThreshold}
                        <span
                          class="badge badge-legit"
                          title="Floor time is slower than 6:15 — automatically Legit (Bought / Not sure apply only to ≤ 6:15)"
                        >
                          Auto Legit (&gt;6:15)
                        </span>
                      {:else}
                        <div class="quick-cls-group">
                          <button
                            type="button"
                            class="qbtn qbtn-legit"
                            class:active={row.accountClassification === 'legit'}
                            title="Mark Legit (L)"
                            onclick={() => {
                              focusedIndex = idx;
                              inspectedAccountId = row.accountId;
                              classifyRow(row, 'legit', true);
                            }}
                          >
                            L
                          </button>
                          <button
                            type="button"
                            class="qbtn qbtn-bought"
                            class:active={row.accountClassification === 'bought'}
                            title="Mark Bought (B)"
                            onclick={() => {
                              focusedIndex = idx;
                              inspectedAccountId = row.accountId;
                              classifyRow(row, 'bought', true);
                            }}
                          >
                            B
                          </button>
                          <button
                            type="button"
                            class="qbtn qbtn-not_sure"
                            class:active={row.accountClassification === 'not_sure'}
                            title="Mark Not sure (N)"
                            onclick={() => {
                              focusedIndex = idx;
                              inspectedAccountId = row.accountId;
                              classifyRow(row, 'not_sure', true);
                            }}
                          >
                            N
                          </button>
                        </div>
                      {/if}
                    </td>
                  </tr>
                {/each}
              {/if}
            </tbody>
          </table>
          {#if filteredAccounts.length > 300}
            <div class="empty-state" style="padding: 10px;">
              Showing first 300 of {filteredAccounts.length} accounts — narrow with search or filter to jump directly.
            </div>
          {/if}
        </div>

        <!-- Right: Account & Player Inspector -->
        <aside class="inspector-panel panel">
          {#if !inspectedAccount}
            <div class="empty-state">Select an account to inspect ownership, overrides, and details.</div>
          {:else}
            <div class="insp-header">
              <div>
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                  <h2 class="insp-rsn">{inspectedAccount.rsn}</h2>
                  <span class="role-badge role-{inspectedAccount.isMain ? 'main' : 'alt'}">
                    {inspectedAccount.isMain ? 'Main' : 'Alt'}
                  </span>
                </div>
                <div class="mono muted-col" style="font-size: 11px;">
                  {inspectedAccount.accountId} · {inspectedAccount.globalRank
                    ? `Global #${inspectedAccount.globalRank}`
                    : 'Outside Top 1,000'} · {formatFloorTime(inspectedAccount.timeSeconds)}
                </div>
              </div>
              <ClassificationBadge
                classification={inspectedAccount.effectiveClassification}
                hasOverride={inspectedAccount.hasPerformanceOverride}
                autoLegitByThreshold={inspectedAccount.autoLegitByThreshold}
              />
            </div>

            {#if inspectedAccount.autoLegitByThreshold}
              <div class="insp-block">
                <p class="mini-help" style="margin: 0; color: var(--cls-legit-text);">
                  Current time ({formatFloorTime(inspectedAccount.timeSeconds)}) is slower than 6:15, so it is automatically classified as Legit. Bought and Not sure only apply to runs ≤ 6:15.
                </p>
              </div>
            {/if}

            {#if inspectedAccount.previousRsns.length > 0}
              <div class="insp-block">
                <div class="insp-label">Previous RSNs</div>
                <div style="font-size: 12.5px;">{inspectedAccount.previousRsns.join(', ')}</div>
              </div>
            {/if}

            <div class="insp-block">
              <div class="insp-label">Account Classification (General)</div>
              <div class="cls-btn-row">
                <button
                  type="button"
                  class="btn btn-cls-legit"
                  class:selected={inspectedAccount.effectiveClassification === 'legit'}
                  onclick={() => classifyRow(inspectedAccount, 'legit', false)}
                >
                  Legit (L)
                </button>
                <button
                  type="button"
                  class="btn btn-cls-bought"
                  class:selected={inspectedAccount.effectiveClassification === 'bought'}
                  disabled={inspectedAccount.autoLegitByThreshold}
                  title={inspectedAccount.autoLegitByThreshold ? 'Applies only to times ≤ 6:15' : undefined}
                  onclick={() => classifyRow(inspectedAccount, 'bought', false)}
                >
                  Bought (B)
                </button>
                <button
                  type="button"
                  class="btn btn-cls-not_sure"
                  class:selected={inspectedAccount.effectiveClassification === 'not_sure'}
                  disabled={inspectedAccount.autoLegitByThreshold}
                  title={inspectedAccount.autoLegitByThreshold ? 'Applies only to times ≤ 6:15' : undefined}
                  onclick={() => classifyRow(inspectedAccount, 'not_sure', false)}
                >
                  Not sure (N)
                </button>
              </div>
            </div>

            <div class="insp-block">
              <div class="insp-label">Known Player Name & Main / Alt Ownership</div>
              <p class="mini-help">
                Known player name can differ from the Main account's current RSN (even for single-account players).
              </p>

              <div class="field-row">
                <input
                  type="text"
                  class="search-input"
                  bind:value={customPlayerNameInput}
                  placeholder="Known player name…"
                  aria-label="Known player display name"
                />
                <button type="button" class="btn btn-gold" onclick={handleSaveDisplayName}>
                  Set Name
                </button>
              </div>

              <div class="field-row" style="margin-top: 8px;">
                <select
                  class="select-input"
                  style="flex: 1;"
                  bind:value={assignTargetPlayerId}
                  aria-label="Assign account to existing player"
                >
                  <option value="">Assign to existing player…</option>
                  {#each [...draftCuration.players].sort((a, b) => a.displayName.localeCompare(b.displayName)) as pl (pl.id)}
                    <option value={pl.id}>
                      {pl.displayName} ({pl.accountIds.length} accounts)
                    </option>
                  {/each}
                </select>
                <button
                  type="button"
                  class="btn"
                  disabled={!assignTargetPlayerId || assignTargetPlayerId === inspectedAccount.ownerPlayerId}
                  onclick={handleAssignOwner}
                >
                  Assign
                </button>
              </div>

              {#if inspectedAccount.ownerPlayerId}
                <div class="group-box">
                  <div class="group-box-head">
                    <span>Accounts under <strong>{inspectedAccount.ownerDisplayName}</strong>:</span>
                    <div style="display: flex; gap: 4px;">
                      <button type="button" class="btn-mini" onclick={handleSplitAccount}>
                        Detach this account
                      </button>
                      {#if inspectedGroupMembers.length > 1}
                        <button
                          type="button"
                          class="btn-mini btn-mini-danger"
                          onclick={() =>
                            handleSplitGroup(
                              inspectedAccount.ownerPlayerId!,
                              inspectedAccount.ownerDisplayName
                            )}
                        >
                          Split all
                        </button>
                      {/if}
                    </div>
                  </div>
                  <ul class="member-list">
                    {#each inspectedGroupMembers as m (m.accountId)}
                      <li style="align-items: center; gap: 6px;">
                        <span style="display: inline-flex; align-items: center; gap: 5px;">
                          <span class="role-badge role-{m.isMain ? 'main' : 'alt'}">
                            {m.isMain ? 'Main' : 'Alt'}
                          </span>
                          <span>{m.rsn}</span>
                        </span>
                        <span style="display: inline-flex; align-items: center; gap: 6px;">
                          <span class="mono muted-col">
                            {formatFloorTime(m.timeSeconds)} ({m.effectiveClassification})
                          </span>
                          {#if !m.isMain}
                            <button
                              type="button"
                              class="btn-mini"
                              title={`Make ${m.rsn} the designated Main account for ${inspectedAccount.ownerDisplayName}`}
                              onclick={() =>
                                handleSetMainAccount(
                                  inspectedAccount.ownerPlayerId!,
                                  m.accountId,
                                  m.rsn
                                )}
                            >
                              Set Main
                            </button>
                          {/if}
                        </span>
                      </li>
                    {/each}
                  </ul>
                </div>
              {/if}
            </div>

            <div class="insp-block">
              <div class="insp-label">Performance-Specific Classification Override</div>
              <p class="mini-help">
                Classify a specific floor time independently of the account's general classification (e.g., an account with a previously bought time later achieves a legitimate faster PB).
              </p>
              <div class="field-row">
                <input
                  type="text"
                  class="search-input mono"
                  style="width: 92px;"
                  bind:value={overrideTimeInput}
                  placeholder="M:SS"
                  aria-label="Floor time to override"
                />
                <select class="select-input" bind:value={overrideClassInput} aria-label="Override classification">
                  <option value="legit">Legit</option>
                  <option value="bought">Bought</option>
                  <option value="not_sure">Not sure</option>
                </select>
                <button type="button" class="btn btn-gold" onclick={handleAddPerformanceOverride}>
                  Add Override
                </button>
              </div>

              {#if inspectedOverrides.length > 0}
                <ul class="override-list">
                  {#each inspectedOverrides as ov (ov.id)}
                    <li>
                      <span class="mono">{formatFloorTime(ov.timeSeconds)}</span>
                      <ClassificationBadge classification={ov.classification} compact />
                      <button
                        type="button"
                        class="btn-mini btn-mini-danger"
                        onclick={() => handleRemoveOverride(inspectedAccount.accountId, ov.id)}
                      >
                        Remove
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}
        </aside>
      </div>
    {:else if activeView === 'renames'}
      <RenameSuggestionsPanel
        suggestions={suggestions.suggestions}
        curation={draftCuration}
        accounts={Object.values(registry.accounts) as AccountRecord[]}
        onConfirm={(params) => {
          const next = confirmRename(draftCuration!, params);
          commitDraft(next, `Queued confirmed rename: ${params.fromRsn} → ${params.toRsn}.`);
        }}
        onReject={(params) => {
          const next = rejectRename(draftCuration!, params);
          commitDraft(next, `Rejected rename suggestion: ${params.fromRsn} ≠ ${params.toRsn}.`);
        }}
      />
    {:else if activeView === 'import'}
      <SpreadsheetImportPanel
        curation={draftCuration}
        {registry}
        onApplyDraft={(updated, summary) => {
          commitDraft(updated, summary);
          activeView = 'pending';
        }}
      />
    {:else if activeView === 'preview' && previewLeaderboard}
      <div style="margin-top: 8px;">
        <LeaderboardTable
          board={previewLeaderboard}
          activeTab={previewTab}
          onSelectTab={(t) => (previewTab = t)}
          sortScope="admin-preview"
          historicalNotice={`Live preview of unsaved draft (${pendingChanges.length} pending change(s)). Nothing has been written to disk yet.`}
        />
      </div>
    {:else if activeView === 'pending'}
      <div class="panel" style="margin-top: 10px;">
        <div class="insp-header" style="margin-bottom: 10px;">
          <h2 class="panel-title" style="margin: 0;">Pending Unsaved Changes ({pendingChanges.length})</h2>
          <div style="display: flex; gap: 8px;">
            <button type="button" class="btn" onclick={() => (activeView = 'preview')}>
              Preview Leaderboard
            </button>
            <button
              type="button"
              class="btn btn-save"
              disabled={saving || !validation.valid || pendingChanges.length === 0}
              onclick={handleSaveToDisk}
            >
              Validate & Save to data/manual/curation.json
            </button>
          </div>
        </div>

        {#if pendingChanges.length === 0}
          <div class="empty-state">No unsaved changes. Everything on disk is up to date.</div>
        {:else}
          <ul class="pending-list">
            {#each pendingChanges as item (item.id)}
              <li class="pending-item">
                <span class="badge badge-neutral">{item.category}</span>
                <span>{item.summary}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    {#if latestRawMeta}
      <footer class="site-footer">
        <span>Local-only admin bound to 127.0.0.1 — never deployed to GitHub Pages.</span>
        <span class="tabular">
          Snapshot: {latestRawMeta.entryCount} accounts ({latestRawMeta.source}) · Synced {formatUtcTimestamp(latestRawMeta.fetchedAt)}
        </span>
      </footer>
    {/if}
  {/if}
</main>

<style>
  .local-pill {
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.05em;
    background: var(--cls-notsure-bg);
    border: 1px solid var(--cls-notsure-border);
    color: var(--cls-notsure-text);
  }

  .nav-btn {
    border: none;
    background: transparent;
    cursor: pointer;
  }

  .admin-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .btn-save {
    background: var(--cls-legit-bg);
    border-color: var(--cls-legit-border);
    color: var(--cls-legit-text);
    font-weight: 600;
  }

  .btn-save:hover:not(:disabled) {
    background: rgba(45, 164, 98, 0.24);
  }

  .toast {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    margin-top: 10px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--cls-legit-bg);
    border: 1px solid var(--cls-legit-border);
    color: var(--cls-legit-text);
    font-size: 12.5px;
  }

  .toast-err {
    background: var(--cls-bought-bg);
    border-color: var(--cls-bought-border);
    color: var(--cls-bought-text);
  }

  .toast-close {
    background: none;
    border: none;
    color: inherit;
    font-size: 16px;
    cursor: pointer;
  }

  .shortcut-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    margin-top: 10px;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    font-size: 12px;
    color: var(--text-secondary);
    flex-wrap: wrap;
  }

  .shortcut-keys {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  kbd {
    padding: 1px 5px;
    border-radius: 3px;
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: 11px;
  }

  .shortcut-right {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }

  .opt-check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
  }

  .admin-toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 8px 0;
    flex-wrap: wrap;
  }

  .bulk-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 4px 8px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-gold);
    border-radius: var(--radius-sm);
  }

  .admin-split {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(300px, 0.85fr);
    gap: 12px;
    align-items: start;
  }

  .admin-table-scroll {
    max-height: calc(100vh - 205px);
    overflow-y: auto;
  }

  .admin-table-scroll :global(.lb-table thead th) {
    top: 0;
  }

  .admin-row {
    cursor: pointer;
  }

  .admin-row.focused {
    background: rgba(207, 168, 84, 0.14) !important;
    outline: 1px solid var(--border-gold);
    outline-offset: -1px;
  }

  .rsn-text {
    color: var(--text-primary);
  }

  .sub-rsn {
    font-size: 11px;
    color: var(--text-muted);
  }

  .new-pill {
    margin-left: 5px;
    padding: 0 4px;
    border-radius: 3px;
    font-size: 10px;
    font-weight: 700;
    background: var(--accent-gold-dim);
    border: 1px solid var(--border-gold);
    color: var(--text-gold-bright);
  }

  .muted-col {
    color: var(--text-muted);
    font-size: 12px;
  }

  .quick-cls-group {
    display: inline-flex;
    gap: 4px;
  }

  .qbtn {
    width: 30px;
    height: 24px;
    border-radius: 3px;
    border: 1px solid var(--border-strong);
    background: var(--bg-input);
    color: var(--text-muted);
    font-weight: 700;
    font-size: 11.5px;
    cursor: pointer;
  }

  .qbtn-legit:hover,
  .qbtn-legit.active {
    background: var(--cls-legit-bg);
    border-color: var(--cls-legit-border);
    color: var(--cls-legit-text);
  }

  .qbtn-bought:hover,
  .qbtn-bought.active {
    background: var(--cls-bought-bg);
    border-color: var(--cls-bought-border);
    color: var(--cls-bought-text);
  }

  .qbtn-not_sure:hover,
  .qbtn-not_sure.active {
    background: var(--cls-notsure-bg);
    border-color: var(--cls-notsure-border);
    color: var(--cls-notsure-text);
  }

  .inspector-panel {
    position: sticky;
    top: 56px;
  }

  .insp-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .insp-rsn {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
  }

  .insp-block {
    padding: 10px 0;
    border-bottom: 1px solid var(--border-subtle);
  }

  .insp-block:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }

  .insp-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    margin-bottom: 6px;
  }

  .cls-btn-row {
    display: flex;
    gap: 6px;
  }

  .btn-cls-legit.selected,
  .btn-cls-legit:hover {
    background: var(--cls-legit-bg);
    border-color: var(--cls-legit-border);
    color: var(--cls-legit-text);
  }

  .btn-cls-bought.selected,
  .btn-cls-bought:hover {
    background: var(--cls-bought-bg);
    border-color: var(--cls-bought-border);
    color: var(--cls-bought-text);
  }

  .btn-cls-not_sure.selected,
  .btn-cls-not_sure:hover {
    background: var(--cls-notsure-bg);
    border-color: var(--cls-notsure-border);
    color: var(--cls-notsure-text);
  }

  .field-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }

  .group-box {
    margin-top: 8px;
    padding: 8px 10px;
    background: var(--bg-input);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    font-size: 12px;
  }

  .group-box-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    flex-wrap: wrap;
  }

  .member-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .member-list li {
    display: flex;
    justify-content: space-between;
    padding: 3px 0;
    border-top: 1px solid rgba(31, 42, 61, 0.5);
  }

  .btn-mini {
    padding: 2px 7px;
    font-size: 11px;
    border-radius: 3px;
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    cursor: pointer;
  }

  .btn-mini:hover {
    color: var(--text-primary);
  }

  .btn-mini-danger {
    color: var(--cls-bought-text);
    border-color: var(--cls-bought-border);
  }

  .mini-help {
    margin: 0 0 8px;
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .override-list {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .override-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 4px 8px;
    background: var(--bg-input);
    border: 1px solid var(--border-subtle);
    border-radius: 3px;
  }

  .pending-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .pending-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 0;
    border-bottom: 1px solid var(--border-subtle);
    font-size: 12.5px;
  }

  @media (max-width: 860px) {
    .admin-split {
      grid-template-columns: 1fr;
    }
    .inspector-panel {
      position: static;
    }
  }
</style>
