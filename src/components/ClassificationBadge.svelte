<script lang="ts">
  import type { Classification } from '@lib/types';

  interface Props {
    classification: Classification;
    hasOverride?: boolean;
    autoLegitByThreshold?: boolean;
    compact?: boolean;
  }

  let {
    classification,
    hasOverride = false,
    autoLegitByThreshold = false,
    compact = false,
  }: Props = $props();

  const LABELS: Record<Classification, string> = {
    legit: 'Legit',
    bought: 'Bought',
    not_sure: 'Not sure',
  };

  const tooltip = $derived(
    hasOverride
      ? `${LABELS[classification]} (performance-specific override)`
      : autoLegitByThreshold
        ? 'Legit (automatic for floor times slower than 6:15)'
        : LABELS[classification]
  );
</script>

<span class="badge badge-{classification}" class:compact title={tooltip}>
  <span class="tab-dot dot-{classification}" aria-hidden="true"></span>
  <span>{LABELS[classification]}</span>
</span>

{#if hasOverride}
  <span class="badge badge-override" title="Classification overridden for this specific floor time">
    Override
  </span>
{/if}

<style>
  .compact {
    padding: 0 5px;
    font-size: 10.5px;
  }
</style>
