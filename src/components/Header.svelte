<script lang="ts">
  import { formatUtcTimestamp } from '@lib/normalize';
  import { routeToHash, type Route } from '@lib/router';

  interface Props {
    route: Route;
    lastSyncedAt: string;
    trackedLimit: number;
    officialHiscoresUrl: string;
  }

  let { route, lastSyncedAt, trackedLimit, officialHiscoresUrl }: Props = $props();
</script>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-group">
      <a class="brand" href={routeToHash({ view: 'leaderboard', tab: 'legit' })}>
        <svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M12 2L22 12L12 22L2 12Z"
            fill="none"
            stroke="#d8b566"
            stroke-width="2"
          />
          <circle cx="12" cy="12" r="3.2" fill="#d8b566" />
        </svg>
        <span>RS3 Solo <span class="brand-accent">DG</span> Hiscores</span>
      </a>

      <nav class="primary-nav" aria-label="Primary navigation">
        <a
          class="nav-link"
          class:active={route.view === 'leaderboard' || route.view === 'player'}
          href={routeToHash({
            view: 'leaderboard',
            tab: route.view === 'leaderboard' ? route.tab : 'legit',
          })}
        >
          Leaderboard
        </a>
        <a
          class="nav-link"
          class:active={route.view === 'changes'}
          href={routeToHash({ view: 'changes' })}
        >
          Recent Changes
        </a>
        <a
          class="nav-link"
          class:active={route.view === 'history'}
          href={routeToHash({ view: 'history', tab: 'legit' })}
        >
          Historical
        </a>
      </nav>
    </div>

    <div class="meta-strip">
      <span class="tabular" title="Tracked range from the official solo Dungeoneering hiscores">
        Top {trackedLimit.toLocaleString()} tracked
      </span>
      <span class="meta-sep" aria-hidden="true">·</span>
      <span class="tabular" title="Last successful synchronization with official Jagex hiscores">
        Synced {formatUtcTimestamp(lastSyncedAt)}
      </span>
      <span class="meta-sep" aria-hidden="true">·</span>
      <a
        class="official-link"
        href={officialHiscoresUrl}
        target="_blank"
        rel="noopener noreferrer"
      >
        Official Hiscores ↗
      </a>
    </div>
  </div>
</header>
