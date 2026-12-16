<script lang="ts">
  import {
    formatExactFloorTime,
    formatFloorTime,
    formatUtcDate,
    formatUtcTimestamp,
    normalizeRsn,
  } from '@lib/normalize';
  import {
    loadSortPreference,
    routeToHash,
    saveSortPreference,
    type SortPreference,
  } from '@lib/router';
  import type {
    AllLeaderboardEntry,
    ComputedLeaderboards,
    CuratedLeaderboardEntry,
    LeaderboardTab,
    RankMovement,
  } from '@lib/types';
  import ClassificationBadge from './ClassificationBadge.svelte';

  interface Props {
    board: ComputedLeaderboards;
    activeTab: LeaderboardTab;
    onSelectTab: (tab: LeaderboardTab) => void;
    historicalNotice?: string | null;
    sortScope?: string;
  }

  let {
    board,
    activeTab,
    onSelectTab,
    historicalNotice = null,
    sortScope = 'main',
  }: Props = $props();

  let searchQuery = $state('');
  let expandedPlayers = $state<Record<string, boolean>>({});
  let visibleLimit = $state(100);
  let searchInputEl = $state<HTMLInputElement | null>(null);

  let curatedSort = $state<SortPreference>({ key: 'categoryRank', dir: 'asc' });
  let allSort = $state<SortPreference>({ key: 'globalRank', dir: 'asc' });

  $effect(() => {
    curatedSort = loadSortPreference(`${sortScope}:curated`, { key: 'categoryRank', dir: 'asc' });
    allSort = loadSortPreference(`${sortScope}:all`, { key: 'globalRank', dir: 'asc' });
  });

  // Reset pagination slice when switching tabs or searching
  $effect(() => {
    void activeTab;
    void searchQuery;
    visibleLimit = 100;
  });

  function toggleCuratedSort(key: string) {
    if (curatedSort.key === key) {
      curatedSort = { key, dir: curatedSort.dir === 'asc' ? 'desc' : 'asc' };
    } else {
      curatedSort = { key, dir: key === 'alts' ? 'desc' : 'asc' };
    }
    saveSortPreference(`${sortScope}:curated`, curatedSort);
  }

  function toggleAllSort(key: string) {
    if (allSort.key === key) {
      allSort = { key, dir: allSort.dir === 'asc' ? 'desc' : 'asc' };
    } else {
      allSort = { key, dir: 'asc' };
    }
    saveSortPreference(`${sortScope}:all`, allSort);
  }

  function toggleExpand(playerId: string) {
    expandedPlayers = {
      ...expandedPlayers,
      [playerId]: !expandedPlayers[playerId],
    };
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    const isTyping =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);

    if (e.key === '/' && !isTyping && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      searchInputEl?.focus();
      searchInputEl?.select();
    } else if (e.key === 'Escape' && document.activeElement === searchInputEl) {
      searchQuery = '';
      searchInputEl?.blur();
    }
  }

  const normalizedQuery = $derived(normalizeRsn(searchQuery));

  const curatedRows = $derived.by((): CuratedLeaderboardEntry[] => {
    if (activeTab === 'all') return [];
    const base = board.categories[activeTab];
    const filtered = normalizedQuery
      ? base.filter((row) => row.searchTokens.some((tok) => tok.includes(normalizedQuery)))
      : base;

    const dirMul = curatedSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (curatedSort.key) {
        case 'globalRank':
          return (a.globalRank - b.globalRank) * dirMul;
        case 'playerName':
          return a.playerName.localeCompare(b.playerName) * dirMul;
        case 'timeSeconds':
          if (a.timeSeconds !== b.timeSeconds) return (a.timeSeconds - b.timeSeconds) * dirMul;
          return (a.globalRank - b.globalRank) * dirMul;
        case 'alts':
          if (a.altAccounts.length !== b.altAccounts.length) {
            return (a.altAccounts.length - b.altAccounts.length) * dirMul;
          }
          return a.categoryRank - b.categoryRank;
        case 'categoryRank':
        default:
          return (a.categoryRank - b.categoryRank) * dirMul;
      }
    });
  });

  const allRows = $derived.by((): AllLeaderboardEntry[] => {
    if (activeTab !== 'all') return [];
    const filtered = normalizedQuery
      ? board.all.filter((row) => row.searchTokens.some((tok) => tok.includes(normalizedQuery)))
      : board.all;

    const dirMul = allSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (allSort.key) {
        case 'rsn':
          return a.rsn.localeCompare(b.rsn) * dirMul;
        case 'timeSeconds':
          if (a.timeSeconds !== b.timeSeconds) return (a.timeSeconds - b.timeSeconds) * dirMul;
          return (a.globalRank - b.globalRank) * dirMul;
        case 'classification':
          if (a.effectiveClassification !== b.effectiveClassification) {
            return a.effectiveClassification.localeCompare(b.effectiveClassification) * dirMul;
          }
          return a.globalRank - b.globalRank;
        case 'globalRank':
        default:
          return (a.globalRank - b.globalRank) * dirMul;
      }
    });
  });

  const displayedCurated = $derived(
    normalizedQuery ? curatedRows : curatedRows.slice(0, visibleLimit)
  );
  const displayedAll = $derived(normalizedQuery ? allRows : allRows.slice(0, visibleLimit));

  const totalMatching = $derived(activeTab === 'all' ? allRows.length : curatedRows.length);
  const currentlyShown = $derived(
    activeTab === 'all' ? displayedAll.length : displayedCurated.length
  );

  function sortIndicator(current: SortPreference, key: string): string {
    if (current.key !== key) return '';
    return current.dir === 'asc' ? '▲' : '▼';
  }

  function rankClass(rank: number): string {
    if (rank === 1) return 'rank-num rank-1';
    if (rank === 2) return 'rank-num rank-2';
    if (rank === 3) return 'rank-num rank-3';
    return 'rank-num';
  }

  function movementTitle(mv: RankMovement): string {
    if (mv.cause === 'new') return 'Newly entered this category since previous snapshot';
    if (mv.delta === null || mv.delta === 0) return '';
    const dir = mv.delta > 0 ? `Up ${mv.delta}` : `Down ${Math.abs(mv.delta)}`;
    if (mv.cause === 'reclassification') return `${dir} (administrative reclassification)`;
    if (mv.cause === 'mixed') return `${dir} (performances + reclassification)`;
    return `${dir} (new performances)`;
  }

  function timeTooltip(
    timeSeconds: number,
    exactTimeSeconds?: number | null,
    officialCompletedAt?: string | null
  ): string {
    const parts: string[] = [];
    if (exactTimeSeconds != null) {
      parts.push(`Exact game-tick time: ${formatExactFloorTime(exactTimeSeconds)}`);
    } else {
      parts.push(`Floor time: ${formatFloorTime(timeSeconds)}`);
    }
    if (officialCompletedAt) {
      parts.push(`Jagex recorded: ${formatUtcTimestamp(officialCompletedAt)}`);
    }
    return parts.join(' · ');
  }

  const tabs: Array<{ id: LeaderboardTab; label: string; count: number; title: string }> = $derived([
    {
      id: 'legit',
      label: 'Legit',
      count: board.counts.legit,
      title: `${board.counts.legit} distinct players with legitimate qualifying runs`,
    },
    {
      id: 'bought',
      label: 'Bought',
      count: board.counts.bought,
      title: `${board.counts.bought} distinct players with bought qualifying runs`,
    },
    {
      id: 'not_sure',
      label: 'Not sure',
      count: board.counts.not_sure,
      title: `${board.counts.not_sure} distinct players awaiting classification`,
    },
    {
      id: 'all',
      label: 'All',
      count: board.counts.all,
      title: `All ${board.counts.all} individual accounts in original official global rank order`,
    },
  ]);
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if historicalNotice}
  <div class="banner-info">{historicalNotice}</div>
{/if}

<div class="controls-bar">
  <div class="tab-list" role="tablist" aria-label="Leaderboard category">
    {#each tabs as tab (tab.id)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === tab.id}
        class="tab-btn tab-{tab.id}"
        class:active={activeTab === tab.id}
        title={tab.title}
        onclick={() => onSelectTab(tab.id)}
      >
        <span class="tab-dot dot-{tab.id}" aria-hidden="true"></span>
        <span>{tab.label}</span>
        <span class="tab-count">({tab.count.toLocaleString()})</span>
      </button>
    {/each}
  </div>

  <div class="search-wrap">
    <input
      bind:this={searchInputEl}
      type="search"
      class="search-input"
      bind:value={searchQuery}
      placeholder="Search player, alt, or previous RSN… (/)"
      aria-label="Search players, alternate accounts, and previous names"
    />
    {#if searchQuery}
      <button type="button" class="btn-clear" onclick={() => (searchQuery = '')}>
        Clear
      </button>
    {/if}
  </div>
</div>

{#if activeTab !== 'all'}
  <div class="table-frame">
    <table class="lb-table">
      <thead>
        <tr>
          <th class="rank-cell num">
            <button
              type="button"
              class="th-sort"
              class:active={curatedSort.key === 'categoryRank'}
              onclick={() => toggleCuratedSort('categoryRank')}
            >
              <span>Rank</span>
              <span>{sortIndicator(curatedSort, 'categoryRank')}</span>
            </button>
          </th>
          <th class="rank-global-cell num">
            <button
              type="button"
              class="th-sort"
              class:active={curatedSort.key === 'globalRank'}
              onclick={() => toggleCuratedSort('globalRank')}
            >
              <span>Global</span>
              <span>{sortIndicator(curatedSort, 'globalRank')}</span>
            </button>
          </th>
          <th class="player-cell">
            <button
              type="button"
              class="th-sort"
              class:active={curatedSort.key === 'playerName'}
              onclick={() => toggleCuratedSort('playerName')}
            >
              <span>Player</span>
              <span>{sortIndicator(curatedSort, 'playerName')}</span>
            </button>
          </th>
          <th class="time-cell num">
            <button
              type="button"
              class="th-sort"
              class:active={curatedSort.key === 'timeSeconds'}
              onclick={() => toggleCuratedSort('timeSeconds')}
            >
              <span>Floor Time</span>
              <span>{sortIndicator(curatedSort, 'timeSeconds')}</span>
            </button>
          </th>
          <th class="alts-cell">
            <button
              type="button"
              class="th-sort"
              class:active={curatedSort.key === 'alts'}
              onclick={() => toggleCuratedSort('alts')}
            >
              <span>Alternate Accounts</span>
              <span>{sortIndicator(curatedSort, 'alts')}</span>
            </button>
          </th>
        </tr>
      </thead>
      <tbody>
        {#if displayedCurated.length === 0}
          <tr>
            <td colspan="5" class="empty-state">
              {#if searchQuery}
                No players matching "{searchQuery}" in this category.
              {:else}
                No players currently ranked in this category.
              {/if}
            </td>
          </tr>
        {:else}
          {#each displayedCurated as row, idx (row.playerId)}
            {@const isExpanded = Boolean(expandedPlayers[row.playerId])}
            {@const hasMultipleAccounts = row.allAccounts.length > 1}
            <tr class="lb-row" class:even={idx % 2 === 1}>
              <td class="rank-cell num tabular">
                <span class={rankClass(row.categoryRank)}>{row.categoryRank}</span>
                {#if row.rankMovement.cause === 'new'}
                  <span class="rank-delta delta-new" title={movementTitle(row.rankMovement)}>NEW</span>
                {:else if row.rankMovement.delta && row.rankMovement.delta !== 0}
                  <span
                    class="rank-delta"
                    class:delta-up={row.rankMovement.delta > 0 && row.rankMovement.cause !== 'reclassification'}
                    class:delta-down={row.rankMovement.delta < 0 && row.rankMovement.cause !== 'reclassification'}
                    class:delta-admin={row.rankMovement.cause === 'reclassification'}
                    title={movementTitle(row.rankMovement)}
                  >
                    {row.rankMovement.delta > 0 ? `▲${row.rankMovement.delta}` : `▼${Math.abs(row.rankMovement.delta)}`}
                  </span>
                {/if}
              </td>

              <td class="rank-global-cell num tabular">#{row.globalRank}</td>

              <td class="player-cell">
                <a class="player-link" href={routeToHash({ view: 'player', playerId: row.playerId })}>
                  {row.playerName}
                </a>
                {#if row.isAltHoldingBest}
                  <span
                    class="alt-holder-tag"
                    title={`Fastest qualifying time held by alternate account ${row.bestAccountRsn} (Main: ${row.mainAccountRsn})`}
                  >
                    Alt: {row.bestAccountRsn}
                  </span>
                {:else if row.isMainRenamedFromPlayerName}
                  <span
                    class="main-rsn-tag"
                    title={`Main account's current RuneScape display name is ${row.bestAccountRsn}`}
                  >
                    Main: {row.bestAccountRsn}
                  </span>
                {/if}
                {#if row.hasPerformanceOverride}
                  <span
                    class="badge badge-override"
                    style="margin-left: 5px;"
                    title="Classification overridden for this specific floor time"
                  >
                    Override
                  </span>
                {/if}
              </td>

              <td
                class="time-cell num mono"
                title={timeTooltip(row.timeSeconds, row.exactTimeSeconds, row.officialCompletedAt)}
              >
                {formatFloorTime(row.timeSeconds)}
              </td>

              <td class="alts-cell">
                {#if row.altAccounts.length > 0}
                  <div class="alts-inline">
                    <button
                      type="button"
                      class="expand-btn"
                      aria-expanded={isExpanded}
                      aria-label={isExpanded
                        ? `Collapse accounts for ${row.playerName}`
                        : `Expand accounts for ${row.playerName}`}
                      onclick={() => toggleExpand(row.playerId)}
                    >
                      {isExpanded ? '▾' : '▸'}
                    </button>
                    {#each row.altAccounts as alt (alt.accountId)}
                      <span
                        class="alt-chip"
                        class:is-best={alt.isFastestInCategory}
                        title={`Alt · ${alt.rsn}: ${alt.timeSeconds != null ? formatFloorTime(alt.timeSeconds) : 'Unranked'} (${alt.globalRank ? `#${alt.globalRank}` : 'Outside Top 1,000'}) · ${alt.effectiveClassification}`}
                      >
                        <span class="alt-chip-dot dot-{alt.effectiveClassification}" aria-hidden="true"></span>
                        <span>{alt.rsn}</span>
                      </span>
                    {/each}
                  </div>
                {:else}
                  <span class="muted-dash">—</span>
                {/if}
              </td>
            </tr>

            {#if isExpanded && hasMultipleAccounts}
              <tr class="expanded-detail-row">
                <td colspan="5">
                  <div class="alt-drawer">
                    <table class="alt-subtable">
                      <thead>
                        <tr>
                          <th>Account RSN</th>
                          <th>Role</th>
                          <th>Global Rank</th>
                          <th>Floor Time</th>
                          <th>Classification</th>
                          <th>Previous RSNs</th>
                          <th>Official Record Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {#each row.allAccounts as acc (acc.accountId)}
                          <tr>
                            <td>
                              <strong style="color: var(--text-primary);">{acc.rsn}</strong>
                              {#if acc.isFastestInCategory}
                                <span class="alt-holder-tag" style="margin-left: 6px;">Best in category</span>
                              {/if}
                            </td>
                            <td>
                              <span class="role-badge role-{acc.role}">
                                {acc.isMain ? 'Main' : 'Alt'}
                              </span>
                            </td>
                            <td class="tabular">
                              {acc.globalRank ? `#${acc.globalRank}` : 'Outside Top 1,000'}
                            </td>
                            <td
                              class="mono"
                              title={acc.exactTimeSeconds != null ? formatExactFloorTime(acc.exactTimeSeconds) : undefined}
                            >
                              {formatFloorTime(acc.timeSeconds)}
                            </td>
                            <td>
                              <ClassificationBadge
                                classification={acc.effectiveClassification}
                                hasOverride={acc.hasPerformanceOverride}
                                autoLegitByThreshold={acc.autoLegitByThreshold}
                                compact
                              />
                            </td>
                            <td>
                              {acc.previousRsns.length > 0 ? acc.previousRsns.join(', ') : '—'}
                            </td>
                            <td class="tabular">
                              {acc.officialCompletedAt ? formatUtcDate(acc.officialCompletedAt) : 'Not supplied'}
                            </td>
                          </tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
{:else}
  <!-- Unfiltered Official All Tab -->
  <div class="table-frame">
    <table class="lb-table">
      <thead>
        <tr>
          <th class="rank-cell num">
            <button
              type="button"
              class="th-sort"
              class:active={allSort.key === 'globalRank'}
              onclick={() => toggleAllSort('globalRank')}
            >
              <span>Global</span>
              <span>{sortIndicator(allSort, 'globalRank')}</span>
            </button>
          </th>
          <th class="player-cell">
            <button
              type="button"
              class="th-sort"
              class:active={allSort.key === 'rsn'}
              onclick={() => toggleAllSort('rsn')}
            >
              <span>Account</span>
              <span>{sortIndicator(allSort, 'rsn')}</span>
            </button>
          </th>
          <th class="time-cell num">
            <button
              type="button"
              class="th-sort"
              class:active={allSort.key === 'timeSeconds'}
              onclick={() => toggleAllSort('timeSeconds')}
            >
              <span>Floor Time</span>
              <span>{sortIndicator(allSort, 'timeSeconds')}</span>
            </button>
          </th>
          <th>
            <button
              type="button"
              class="th-sort"
              class:active={allSort.key === 'classification'}
              onclick={() => toggleAllSort('classification')}
            >
              <span>Classification</span>
              <span>{sortIndicator(allSort, 'classification')}</span>
            </button>
          </th>
          <th>Owner / Previous RSNs</th>
        </tr>
      </thead>
      <tbody>
        {#if displayedAll.length === 0}
          <tr>
            <td colspan="5" class="empty-state">
              No accounts matching "{searchQuery}".
            </td>
          </tr>
        {:else}
          {#each displayedAll as row, idx (row.accountId)}
            <tr class="lb-row" class:even={idx % 2 === 1}>
              <td class="rank-cell num tabular">
                <span class={rankClass(row.globalRank)}>#{row.globalRank}</span>
                {#if row.rankMovement.cause === 'new'}
                  <span class="rank-delta delta-new" title={movementTitle(row.rankMovement)}>NEW</span>
                {:else if row.rankMovement.delta && row.rankMovement.delta !== 0}
                  <span
                    class="rank-delta"
                    class:delta-up={row.rankMovement.delta > 0}
                    class:delta-down={row.rankMovement.delta < 0}
                    title={movementTitle(row.rankMovement)}
                  >
                    {row.rankMovement.delta > 0 ? `▲${row.rankMovement.delta}` : `▼${Math.abs(row.rankMovement.delta)}`}
                  </span>
                {/if}
              </td>
              <td class="player-cell">
                <a class="player-link" href={routeToHash({ view: 'player', playerId: row.playerId })}>
                  {row.rsn}
                </a>
              </td>
              <td
                class="time-cell num mono"
                title={timeTooltip(row.timeSeconds, row.exactTimeSeconds, row.officialCompletedAt)}
              >
                {formatFloorTime(row.timeSeconds)}
              </td>
              <td>
                <ClassificationBadge
                  classification={row.effectiveClassification}
                  hasOverride={row.hasPerformanceOverride}
                  autoLegitByThreshold={row.autoLegitByThreshold}
                />
              </td>
              <td class="owner-col">
                {#if row.isGroupedAlt}
                  <a class="alt-chip" href={routeToHash({ view: 'player', playerId: row.playerId })}>
                    Alt of {row.playerName}
                  </a>
                {:else if row.isMainWithDifferentPlayerName}
                  <a class="alt-chip is-best" href={routeToHash({ view: 'player', playerId: row.playerId })}>
                    Main of {row.playerName}
                  </a>
                {/if}
                {#if row.previousRsns.length > 0}
                  <span class="prev-rsn-note">
                    Prev: {row.previousRsns.join(', ')}
                  </span>
                {/if}
                {#if !row.isGroupedAlt && !row.isMainWithDifferentPlayerName && row.previousRsns.length === 0}
                  <span class="muted-dash">—</span>
                {/if}
              </td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
{/if}

{#if totalMatching > currentlyShown}
  <div class="pagination-strip">
    <span class="tabular">
      Showing {currentlyShown.toLocaleString()} of {totalMatching.toLocaleString()}
      {activeTab === 'all' ? 'accounts' : 'players'}
    </span>
    <div class="pagination-actions">
      <button type="button" class="btn" onclick={() => (visibleLimit += 150)}>
        Show 150 more
      </button>
      <button type="button" class="btn btn-gold" onclick={() => (visibleLimit = totalMatching)}>
        Show all ({totalMatching.toLocaleString()})
      </button>
    </div>
  </div>
{/if}

<style>
  .muted-dash {
    color: var(--text-muted);
    opacity: 0.45;
  }

  .owner-col {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .prev-rsn-note {
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .pagination-strip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 2px 2px;
    font-size: 12.5px;
    color: var(--text-secondary);
    flex-wrap: wrap;
  }

  .pagination-actions {
    display: flex;
    gap: 6px;
  }
</style>
