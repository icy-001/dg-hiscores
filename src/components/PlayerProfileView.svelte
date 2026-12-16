<script lang="ts">
  import {
    formatExactFloorTime,
    formatFloorTime,
    formatUtcDate,
    formatUtcTimestamp,
  } from '@lib/normalize';
  import { routeToHash } from '@lib/router';
  import type { Classification, PlayerProfileSummary } from '@lib/types';
  import ClassificationBadge from './ClassificationBadge.svelte';
  import ImprovementChart from './ImprovementChart.svelte';

  interface Props {
    profile: PlayerProfileSummary | null;
    playerId: string;
  }

  let { profile, playerId }: Props = $props();

  const CATEGORY_NAMES: Record<Classification, string> = {
    legit: 'Legit',
    bought: 'Bought',
    not_sure: 'Not sure',
  };
</script>

{#if !profile}
  <div class="panel" style="margin-top: 14px;">
    <h1 class="section-title">Player not found</h1>
    <p style="color: var(--text-secondary);">
      No player record exists for ID <code>{playerId}</code>.
    </p>
    <a class="btn btn-gold" href={routeToHash({ view: 'leaderboard', tab: 'legit' })}>
      ← Back to Leaderboard
    </a>
  </div>
{:else}
  <section class="profile-section">
    <div class="section-header">
      <div class="profile-heading">
        <a class="back-link" href={routeToHash({ view: 'leaderboard', tab: 'legit' })}>
          ← Leaderboard
        </a>
        <h1 class="section-title">{profile.displayName}</h1>
        {#if profile.mainAccountRsn && profile.mainAccountRsn.toLowerCase() !== profile.displayName.toLowerCase()}
          <span class="main-rsn-tag" title="Current RuneScape display name of this player's main account">
            Main: {profile.mainAccountRsn}
          </span>
        {/if}
      </div>
      <span class="id-tag mono" title="Permanent internal player ID">{profile.playerId}</span>
    </div>

    <div class="stat-strip">
      <div class="stat-pill">
        <div class="stat-label">Best Floor Time</div>
        <div class="stat-value mono">{formatFloorTime(profile.bestTimeSeconds)}</div>
      </div>

      <div class="stat-pill">
        <div class="stat-label">Best Global Rank</div>
        <div class="stat-value tabular">
          {profile.bestGlobalRank ? `#${profile.bestGlobalRank}` : 'Outside Top 1,000'}
        </div>
      </div>

      <div class="stat-pill">
        <div class="stat-label">Category Ranks</div>
        <div class="stat-value cat-ranks">
          {#if Object.keys(profile.categoryRanks).length === 0}
            <span class="muted">—</span>
          {:else}
            {#each Object.entries(profile.categoryRanks) as [cat, rank]}
              <a
                class="cat-rank-chip badge-{cat}"
                href={routeToHash({ view: 'leaderboard', tab: cat as Classification })}
              >
                {CATEGORY_NAMES[cat as Classification]} #{rank}
              </a>
            {/each}
          {/if}
        </div>
      </div>

      <div class="stat-pill">
        <div class="stat-label">Known Accounts</div>
        <div class="stat-value tabular">{profile.accounts.length}</div>
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">Known Accounts</h2>
      <div class="table-frame">
        <table class="lb-table">
          <thead>
            <tr>
              <th>Current RSN</th>
              <th>Role</th>
              <th>Previous RSNs</th>
              <th class="num">Global Rank</th>
              <th class="num">Personal Best</th>
              <th>Classification</th>
              <th>Official Record Date</th>
            </tr>
          </thead>
          <tbody>
            {#each profile.accounts as acc, idx (acc.accountId)}
              <tr class="lb-row" class:even={idx % 2 === 1}>
                <td>
                  <strong>{acc.rsn}</strong>
                  <span class="acc-id mono">{acc.accountId}</span>
                </td>
                <td>
                  <span class="role-badge role-{acc.role}">
                    {acc.isMain ? 'Main' : 'Alt'}
                  </span>
                </td>
                <td class="prev-cell">
                  {acc.previousRsns.length > 0 ? acc.previousRsns.join(', ') : '—'}
                </td>
                <td class="num tabular">
                  {#if acc.inTrackedRange && acc.globalRank}
                    #{acc.globalRank}
                  {:else}
                    <span class="out-range">Outside Top 1,000</span>
                  {/if}
                </td>
                <td class="num mono">
                  <span>{formatFloorTime(acc.timeSeconds)}</span>
                  {#if acc.exactTimeSeconds != null}
                    <span class="tick-sub">({formatExactFloorTime(acc.exactTimeSeconds)})</span>
                  {/if}
                </td>
                <td>
                  <ClassificationBadge
                    classification={acc.effectiveClassification}
                    hasOverride={acc.hasPerformanceOverride}
                    autoLegitByThreshold={acc.autoLegitByThreshold}
                  />
                  {#if acc.hasPerformanceOverride}
                    <span class="base-cls-note">Account default: {CATEGORY_NAMES[acc.accountClassification]}</span>
                  {/if}
                </td>
                <td class="tabular date-cell">
                  {acc.officialCompletedAt ? formatUtcDate(acc.officialCompletedAt) : 'Not supplied'}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>

    <div class="profile-grid">
      <div class="panel">
        <h2 class="panel-title">Personal Best Progression</h2>
        <ImprovementChart series={profile.pbSeries} />
      </div>

      <div class="panel">
        <h2 class="panel-title">Chronological Record History</h2>
        {#if profile.history.length === 0}
          <p class="empty-note">
            No post-baseline changes recorded yet. Current PBs are shown in the accounts table above.
          </p>
        {:else}
          <ul class="history-list">
            {#each profile.history as ev (ev.id)}
              <li class="history-item">
                <div class="history-meta">
                  <span class="mono">{formatUtcTimestamp(ev.timestamp)}</span>
                  <span class="history-rsn">{ev.rsn}</span>
                </div>
                <div class="history-summary">{ev.summary}</div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
  </section>
{/if}

<style>
  .profile-heading {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .back-link {
    font-size: 12.5px;
    color: var(--text-gold);
    font-weight: 500;
  }

  .back-link:hover {
    text-decoration: underline;
  }

  .id-tag {
    font-size: 11.5px;
    color: var(--text-muted);
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    padding: 2px 7px;
    border-radius: 3px;
  }

  .cat-ranks {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 12.5px;
    margin-top: 4px;
  }

  .cat-rank-chip {
    padding: 1px 7px;
    border-radius: 3px;
    font-weight: 600;
    border: 1px solid transparent;
  }

  .acc-id {
    margin-left: 7px;
    font-size: 11px;
    color: var(--text-muted);
  }

  .prev-cell,
  .date-cell {
    color: var(--text-secondary);
    font-size: 12.5px;
  }

  .out-range {
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .tick-sub {
    margin-left: 4px;
    font-size: 11px;
    color: var(--text-muted);
  }

  .base-cls-note {
    margin-left: 6px;
    font-size: 11px;
    color: var(--text-muted);
  }

  .profile-grid {
    display: grid;
    grid-template-columns: 1.15fr 1fr;
    gap: 12px;
  }

  .history-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .history-item {
    padding: 6px 0;
    border-bottom: 1px solid var(--border-subtle);
  }

  .history-item:last-child {
    border-bottom: none;
  }

  .history-meta {
    display: flex;
    justify-content: space-between;
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .history-rsn {
    color: var(--text-gold);
    font-weight: 500;
  }

  .history-summary {
    font-size: 12.5px;
    color: var(--text-primary);
    margin-top: 2px;
  }

  .empty-note,
  .muted {
    color: var(--text-muted);
    font-size: 12.5px;
    margin: 4px 0;
  }

  @media (max-width: 900px) {
    .profile-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
