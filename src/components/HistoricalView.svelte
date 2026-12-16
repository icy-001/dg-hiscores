<script lang="ts">
  import { reconstructLeaderboardAt } from '@lib/engine/history';
  import { formatUtcTimestamp } from '@lib/normalize';
  import { navigateTo } from '@lib/router';
  import type { ComputedLeaderboards, HistoryFile, LeaderboardTab, SiteData } from '@lib/types';
  import LeaderboardTable from './LeaderboardTable.svelte';

  interface Props {
    historicalDates: SiteData['historicalDates'];
    selectedTimestamp?: string;
    activeTab: LeaderboardTab;
  }

  let { historicalDates, selectedTimestamp, activeTab }: Props = $props();

  let historyData = $state<HistoryFile | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);

  const effectiveTimestamp = $derived(
    selectedTimestamp && historicalDates.some((d) => d.timestamp === selectedTimestamp)
      ? selectedTimestamp
      : historicalDates[0]?.timestamp
  );

  const currentIdx = $derived(
    effectiveTimestamp ? historicalDates.findIndex((d) => d.timestamp === effectiveTimestamp) : -1
  );

  $effect(() => {
    if (historyData || loading) return;
    loading = true;
    const url = `${import.meta.env.BASE_URL}data/history.json`;
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading historical log`);
        return res.json() as Promise<HistoryFile>;
      })
      .then((data) => {
        historyData = data;
      })
      .catch((err) => {
        loadError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        loading = false;
      });
  });

  const reconstructed = $derived.by((): ComputedLeaderboards | null => {
    if (!historyData || !effectiveTimestamp) return null;
    return reconstructLeaderboardAt(historyData, effectiveTimestamp);
  });

  function selectDate(ts: string) {
    navigateTo({ view: 'history', timestamp: ts, tab: activeTab });
  }

  function selectTab(tab: LeaderboardTab) {
    navigateTo({ view: 'history', timestamp: effectiveTimestamp, tab });
  }
</script>

<section>
  <div class="section-header">
    <h1 class="section-title">Historical Leaderboard</h1>

    <div class="filter-row">
      <button
        type="button"
        class="btn"
        disabled={currentIdx < 0 || currentIdx >= historicalDates.length - 1}
        onclick={() => {
          const older = historicalDates[currentIdx + 1];
          if (older) selectDate(older.timestamp);
        }}
      >
        ← Older
      </button>

      <select
        class="select-input mono"
        value={effectiveTimestamp ?? ''}
        onchange={(e) => selectDate((e.currentTarget as HTMLSelectElement).value)}
        aria-label="Select recorded historical snapshot"
      >
        {#each historicalDates as item (item.timestamp)}
          <option value={item.timestamp}>
            {item.label}{item.eventCount > 0 ? ` (${item.eventCount} changes)` : ' (baseline)'}
          </option>
        {/each}
      </select>

      <button
        type="button"
        class="btn"
        disabled={currentIdx <= 0}
        onclick={() => {
          const newer = historicalDates[currentIdx - 1];
          if (newer) selectDate(newer.timestamp);
        }}
      >
        Newer →
      </button>
    </div>
  </div>

  {#if loading}
    <div class="panel empty-state">Loading historical event log…</div>
  {:else if loadError}
    <div class="panel empty-state">Could not load history: {loadError}</div>
  {:else if !reconstructed}
    <div class="panel empty-state">No historical checkpoints available yet.</div>
  {:else}
    <LeaderboardTable
      board={reconstructed}
      {activeTab}
      onSelectTab={selectTab}
      sortScope="historical"
      historicalNotice={`Viewing reconstructed leaderboard as observed on ${formatUtcTimestamp(reconstructed.asOf)} (including historical classifications and ownership mappings as of that date).`}
    />
  {/if}
</section>
