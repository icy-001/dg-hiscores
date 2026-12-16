<script lang="ts">
  import {
    formatFloorTime,
    formatImprovement,
    formatUtcDate,
    formatUtcTimestamp,
  } from '@lib/normalize';
  import { routeToHash } from '@lib/router';
  import type { Classification, RecentChangeItem } from '@lib/types';
  import ClassificationBadge from './ClassificationBadge.svelte';

  interface Props {
    changes: RecentChangeItem[];
  }

  let { changes }: Props = $props();

  let classificationFilter = $state<'all' | Classification>('all');
  let typeFilter = $state<'all' | RecentChangeItem['type']>('all');

  const filtered = $derived(
    changes.filter((item) => {
      if (classificationFilter !== 'all' && item.classification !== classificationFilter) {
        return false;
      }
      if (typeFilter !== 'all' && item.type !== typeFilter) {
        return false;
      }
      return true;
    })
  );

  const TYPE_LABELS: Record<RecentChangeItem['type'], string> = {
    pb_improved: 'PB Improved',
    new_entry: 'New Entry',
    renamed: 'Confirmed Rename',
    reclassified: 'Reclassified',
  };
</script>

<section>
  <div class="section-header">
    <h1 class="section-title">Recent Changes</h1>
    <div class="filter-row">
      <select
        class="select-input"
        bind:value={classificationFilter}
        aria-label="Filter by classification"
      >
        <option value="all">All classifications</option>
        <option value="legit">Legit</option>
        <option value="bought">Bought</option>
        <option value="not_sure">Not sure</option>
      </select>

      <select class="select-input" bind:value={typeFilter} aria-label="Filter by change type">
        <option value="all">All change types</option>
        <option value="pb_improved">PB Improvements</option>
        <option value="new_entry">New Entries</option>
        <option value="renamed">Confirmed Renames</option>
        <option value="reclassified">Reclassifications</option>
      </select>
    </div>
  </div>

  <div class="table-frame">
    <table class="lb-table">
      <thead>
        <tr>
          <th>Observed (UTC)</th>
          <th>Change</th>
          <th>Player / Account</th>
          <th>Classification</th>
          <th class="num">Time Change</th>
          <th class="num">Rank Movement</th>
          <th>Cause</th>
        </tr>
      </thead>
      <tbody>
        {#if filtered.length === 0}
          <tr>
            <td colspan="7" class="empty-state">
              {#if changes.length === 0}
                No historical changes recorded yet. Subsequent synchronization runs and curation updates will appear here chronologically.
              {:else}
                No changes match the selected filters.
              {/if}
            </td>
          </tr>
        {:else}
          {#each filtered as item, idx (item.id)}
            <tr class="lb-row" class:even={idx % 2 === 1}>
              <td class="tabular muted-col" title={item.officialCompletedAt ? `Jagex recorded: ${formatUtcDate(item.officialCompletedAt)}` : undefined}>
                {formatUtcTimestamp(item.timestamp)}
              </td>

              <td>
                <span class="type-pill type-{item.type}">{TYPE_LABELS[item.type]}</span>
              </td>

              <td class="player-cell">
                <a class="player-link" href={routeToHash({ view: 'player', playerId: item.playerId })}>
                  {item.playerName}
                </a>
                {#if item.type === 'renamed' && item.fromRsn && item.toRsn}
                  <span class="rename-inline">{item.fromRsn} → {item.toRsn}</span>
                {:else if item.rsn.toLowerCase() !== item.playerName.toLowerCase()}
                  <span class="alt-holder-tag">{item.rsn}</span>
                {/if}
              </td>

              <td>
                {#if item.type === 'reclassified' && item.oldClassification}
                  <span class="reclass-flow">
                    <ClassificationBadge classification={item.oldClassification} compact />
                    <span class="arrow">→</span>
                    <ClassificationBadge classification={item.classification} compact />
                  </span>
                {:else}
                  <ClassificationBadge classification={item.classification} compact />
                {/if}
              </td>

              <td class="num mono">
                {#if item.type === 'pb_improved' && item.oldTimeSeconds != null && item.newTimeSeconds != null}
                  <span class="old-val">{formatFloorTime(item.oldTimeSeconds)}</span>
                  <span class="arrow">→</span>
                  <strong class="new-val">{formatFloorTime(item.newTimeSeconds)}</strong>
                  {#if item.improvementSeconds && item.improvementSeconds > 0}
                    <span class="imp-delta">{formatImprovement(item.improvementSeconds)}</span>
                  {/if}
                {:else if item.newTimeSeconds != null}
                  <strong>{formatFloorTime(item.newTimeSeconds)}</strong>
                {:else}
                  <span class="muted-dash">—</span>
                {/if}
              </td>

              <td class="num tabular">
                {#if item.oldGlobalRank != null && item.newGlobalRank != null}
                  <span>#{item.oldGlobalRank} → #{item.newGlobalRank}</span>
                  {#if item.globalRankDelta && item.globalRankDelta !== 0}
                    <span
                      class="rank-delta"
                      class:delta-up={item.globalRankDelta > 0}
                      class:delta-down={item.globalRankDelta < 0}
                    >
                      {item.globalRankDelta > 0 ? `▲${item.globalRankDelta}` : `▼${Math.abs(item.globalRankDelta)}`}
                    </span>
                  {/if}
                {:else if item.newGlobalRank != null}
                  <span>#{item.newGlobalRank}</span>
                {:else if item.newCategoryRank != null}
                  <span>Cat #{item.newCategoryRank}</span>
                {:else}
                  <span class="muted-dash">—</span>
                {/if}
              </td>

              <td>
                {#if item.cause === 'performance'}
                  <span class="cause-tag cause-perf">Performance</span>
                {:else if item.cause === 'reclassification'}
                  <span class="cause-tag cause-admin">Administrative</span>
                {:else}
                  <span class="cause-tag cause-rename">Identity</span>
                {/if}
              </td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
</section>

<style>
  .muted-col {
    color: var(--text-secondary);
    white-space: nowrap;
    font-size: 12px;
  }

  .muted-dash {
    color: var(--text-muted);
    opacity: 0.5;
  }

  .type-pill {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    white-space: nowrap;
  }

  .type-pb_improved {
    color: var(--cls-legit-text);
    border-color: var(--cls-legit-border);
    background: var(--cls-legit-bg);
  }

  .type-new_entry {
    color: var(--text-gold-bright);
    border-color: var(--border-gold);
    background: var(--accent-gold-dim);
  }

  .type-renamed {
    color: #9dc5ff;
    border-color: rgba(134, 179, 245, 0.35);
    background: rgba(110, 160, 245, 0.12);
  }

  .type-reclassified {
    color: #d4b0ff;
    border-color: rgba(192, 148, 255, 0.35);
    background: rgba(162, 110, 245, 0.12);
  }

  .rename-inline {
    margin-left: 8px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .reclass-flow {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .old-val {
    color: var(--text-muted);
  }

  .new-val {
    color: var(--text-primary);
  }

  .arrow {
    color: var(--text-muted);
    margin: 0 3px;
  }

  .imp-delta {
    margin-left: 6px;
    color: var(--delta-up);
    font-weight: 600;
    font-size: 11.5px;
  }

  .cause-tag {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 11px;
    font-weight: 500;
    white-space: nowrap;
  }

  .cause-perf {
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.05);
  }

  .cause-admin {
    color: var(--delta-admin);
    background: rgba(134, 179, 245, 0.12);
  }

  .cause-rename {
    color: var(--text-gold);
    background: var(--accent-gold-dim);
  }
</style>
