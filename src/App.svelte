<script lang="ts">
  import { formatUtcTimestamp } from '@lib/normalize';
  import {
    navigateTo,
    parseHashToRoute,
    savePreferredTab,
    type Route,
  } from '@lib/router';
  import type { LeaderboardTab, SiteData } from '@lib/types';
  import Header from './components/Header.svelte';
  import HistoricalView from './components/HistoricalView.svelte';
  import LeaderboardTable from './components/LeaderboardTable.svelte';
  import PlayerProfileView from './components/PlayerProfileView.svelte';
  import RecentChangesView from './components/RecentChangesView.svelte';

  let siteData = $state<SiteData | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let route = $state<Route>(parseHashToRoute(window.location.hash));

  $effect(() => {
    const onHashChange = () => {
      route = parseHashToRoute(window.location.hash);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  });

  $effect(() => {
    const url = `${import.meta.env.BASE_URL}data/site-data.json`;
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading leaderboard data`);
        return res.json() as Promise<SiteData>;
      })
      .then((data) => {
        siteData = data;
      })
      .catch((err) => {
        error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        loading = false;
      });
  });

  function handleSelectMainTab(tab: LeaderboardTab) {
    savePreferredTab(tab);
    navigateTo({ view: 'leaderboard', tab });
  }
</script>

{#if loading}
  <div class="page-shell">
    <div class="empty-state" style="padding-top: 64px;">Loading RS3 Solo Dungeoneering leaderboard…</div>
  </div>
{:else if error || !siteData}
  <div class="page-shell">
    <div class="panel" style="margin-top: 32px;">
      <h1 class="section-title">Unable to load leaderboard data</h1>
      <p style="color: var(--text-secondary);">{error ?? 'Missing site-data.json.'}</p>
      <p style="color: var(--text-muted); font-size: 12px;">
        Run <code>pnpm fetch</code> locally to collect the official RuneScape 3 Solo Dungeoneering hiscores.
      </p>
    </div>
  </div>
{:else}
  <Header
    {route}
    lastSyncedAt={siteData.lastSyncedAt}
    trackedLimit={siteData.trackedLimit}
    officialHiscoresUrl={siteData.officialHiscoresUrl}
  />

  <main class="page-shell">
    {#if route.view === 'leaderboard'}
      <LeaderboardTable
        board={siteData.current}
        activeTab={route.tab}
        onSelectTab={handleSelectMainTab}
        sortScope="main"
      />
    {:else if route.view === 'changes'}
      <RecentChangesView changes={siteData.recentChanges} />
    {:else if route.view === 'history'}
      <HistoricalView
        historicalDates={siteData.historicalDates}
        selectedTimestamp={route.timestamp}
        activeTab={route.tab}
      />
    {:else if route.view === 'player'}
      <PlayerProfileView
        profile={siteData.players[route.playerId] ?? null}
        playerId={route.playerId}
      />
    {/if}

    <footer class="site-footer">
      <span>
        Classifications (Legit, Bought, Not sure) are community judgments maintained by the leaderboard curator, not official Jagex determinations. Bought and Not sure apply only to floor times ≤ 6:15.
      </span>
      <span class="tabular">
        Top {siteData.trackedLimit.toLocaleString()}
        {#if siteData.totalOfficialEntries}
          of {siteData.totalOfficialEntries.toLocaleString()} official solo runs
        {/if}
        · Synced {formatUtcTimestamp(siteData.lastSyncedAt)}
      </span>
    </footer>
  </main>
{/if}
