<script lang="ts">
  import { formatFloorTime, formatUtcDate } from '@lib/normalize';
  import type { PlayerProfileSummary } from '@lib/types';

  interface Props {
    series: PlayerProfileSummary['pbSeries'];
  }

  let { series }: Props = $props();

  const W = 680;
  const H = 195;
  const PAD = { top: 18, right: 48, bottom: 32, left: 54 };

  const chart = $derived.by(() => {
    if (series.length === 0) return null;

    const times = series.map((p) => Date.parse(p.timestamp));
    const secs = series.map((p) => p.timeSeconds);

    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const minS = Math.min(...secs);
    const maxS = Math.max(...secs);

    const sPad = Math.max(5, Math.ceil((maxS - minS) * 0.15));
    const yMin = Math.max(0, minS - sPad);
    const yMax = maxS + sPad;
    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;

    const xOf = (t: number, idx: number) => {
      if (maxT === minT) {
        return PAD.left + (series.length === 1 ? innerW / 2 : (idx / (series.length - 1)) * innerW);
      }
      return PAD.left + ((t - minT) / (maxT - minT)) * innerW;
    };

    // Faster floor time (lower seconds) plotted HIGHER on Y-axis!
    const yOf = (s: number) => {
      if (yMax === yMin) return PAD.top + innerH / 2;
      return PAD.top + ((s - yMin) / (yMax - yMin)) * innerH;
    };

    const points = series.map((p, idx) => ({
      ...p,
      x: xOf(times[idx]!, idx),
      y: yOf(p.timeSeconds),
    }));

    const pathD = points
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');

    const yTicks = [yMin, Math.round((yMin + yMax) / 2), yMax].map((val) => ({
      val,
      y: yOf(val),
      label: formatFloorTime(val),
    }));

    const xTicks =
      points.length === 1
        ? [{ x: points[0]!.x, label: formatUtcDate(points[0]!.timestamp) }]
        : [
            { x: points[0]!.x, label: formatUtcDate(points[0]!.timestamp) },
            {
              x: points[points.length - 1]!.x,
              label: formatUtcDate(points[points.length - 1]!.timestamp),
            },
          ];

    return { points, pathD, yTicks, xTicks };
  });
</script>

{#if !chart}
  <div class="empty-chart">No recorded floor time points yet.</div>
{:else}
  <div class="chart-wrap">
    <svg viewBox="0 0 {W} {H}" class="pb-svg" role="img" aria-label="Floor time progression chart">
      {#each chart.yTicks as tick}
        <line
          x1={PAD.left}
          y1={tick.y}
          x2={W - PAD.right}
          y2={tick.y}
          stroke="#1f2a3d"
          stroke-dasharray="3 3"
        />
        <text
          x={PAD.left - 8}
          y={tick.y + 4}
          text-anchor="end"
          fill="#6e7d96"
          font-size="10.5"
          font-family="var(--font-mono)"
        >
          {tick.label}
        </text>
      {/each}

      {#if chart.points.length > 1}
        <path d={chart.pathD} fill="none" stroke="#8596b3" stroke-width="1.75" />
      {/if}

      {#each chart.points as pt}
        <circle
          cx={pt.x}
          cy={pt.y}
          r="4"
          fill={pt.dateSource === 'official' ? '#5cd68d' : '#cfa854'}
          stroke="#0b0f17"
          stroke-width="1.5"
        >
          <title>
            {pt.rsn}: {formatFloorTime(pt.timeSeconds)} (#{pt.globalRank}) — {pt.dateSource === 'official'
              ? 'Jagex record date'
              : 'Observed'}: {formatUtcDate(pt.timestamp)}
          </title>
        </circle>
      {/each}

      {#each chart.xTicks as tick, i}
        <text
          x={tick.x}
          y={H - 8}
          text-anchor={chart.xTicks.length === 1 ? 'middle' : i === 0 ? 'start' : 'end'}
          fill="#6e7d96"
          font-size="10.5"
          font-family="var(--font-mono)"
        >
          {tick.label}
        </text>
      {/each}
    </svg>
    <div class="chart-legend">
      <span>Higher = faster floor time</span>
      <span>
        <span class="legend-dot dot-official"></span> Jagex official date
        <span class="legend-dot dot-observed"></span> Observation date
      </span>
    </div>
  </div>
{/if}

<style>
  .chart-wrap {
    width: 100%;
  }

  .pb-svg {
    width: 100%;
    max-width: 720px;
    height: auto;
    display: block;
  }

  .chart-legend {
    display: flex;
    justify-content: space-between;
    max-width: 720px;
    font-size: 11px;
    color: var(--text-muted);
    margin-top: 4px;
    gap: 10px;
    flex-wrap: wrap;
  }

  .legend-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    margin: 0 3px 0 8px;
  }

  .dot-official {
    background: #5cd68d;
  }

  .dot-observed {
    background: #cfa854;
  }

  .empty-chart {
    color: var(--text-muted);
    font-size: 12.5px;
    padding: 8px 0;
  }
</style>
