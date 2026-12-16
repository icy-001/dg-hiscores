/**
 * RuneScape display name normalization and floor time utilities.
 */

const NBSP_AND_ODD_SPACE_RE = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Clean raw RSN scraped from Jagex while preserving original casing and intent.
 * Replaces nonbreaking spaces (\u00A0) with standard ASCII spaces and trims ends.
 */
export function cleanDisplayName(raw: string): string {
  return raw.replace(NBSP_AND_ODD_SPACE_RE, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Normalize RSN for case-insensitive matching where spaces, underscores,
 * and nonbreaking spaces are all equivalent.
 */
export function normalizeRsn(raw: string): string {
  return raw
    .replace(NBSP_AND_ODD_SPACE_RE, ' ')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Generate a readable, URL-safe slug from a player or account display name.
 */
export function slugifyName(name: string): string {
  const cleaned = normalizeRsn(name)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'unknown';
}

/**
 * Parse HH:MM:SS or M:SS or MM:SS into non-negative integer seconds.
 * Throws if invalid.
 */
export function parseTimeToSeconds(raw: string): number {
  const trimmed = raw.trim();
  const hms = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hms) {
    const hours = Number(hms[1]);
    const minutes = Number(hms[2]);
    const seconds = Number(hms[3]);
    if (minutes >= 60 || seconds >= 60) {
      throw new Error(`Invalid floor time components: "${raw}"`);
    }
    return hours * 3600 + minutes * 60 + seconds;
  }

  const ms = /^(\d{1,3}):(\d{2})$/.exec(trimmed);
  if (ms) {
    const minutes = Number(ms[1]);
    const seconds = Number(ms[2]);
    if (seconds >= 60) {
      throw new Error(`Invalid floor time components: "${raw}"`);
    }
    return minutes * 60 + seconds;
  }

  throw new Error(`Unrecognized floor time format: "${raw}"`);
}

/**
 * Convert raw floating-point Jagex killTimeSeconds (e.g. 287.40002)
 * into clean 0.6s tick-exact seconds (e.g. 287.4) and floored integer seconds (287).
 */
export function parseJagexKillTime(killTimeSeconds: number): {
  timeSeconds: number;
  exactTimeSeconds: number;
} {
  if (!Number.isFinite(killTimeSeconds) || killTimeSeconds <= 0) {
    throw new Error(`Invalid Jagex killTimeSeconds: ${killTimeSeconds}`);
  }
  const ticks = Math.round(killTimeSeconds / 0.6);
  const exactFromTicks = Math.round(ticks * 6) / 10;
  // Use exactFromTicks if within 0.05s of raw float (handles float32 artifacts like 287.40002)
  const exactTimeSeconds =
    Math.abs(exactFromTicks - killTimeSeconds) < 0.05
      ? exactFromTicks
      : Math.round(killTimeSeconds * 10) / 10;
  const timeSeconds = Math.floor(exactTimeSeconds + 1e-9);
  return { timeSeconds, exactTimeSeconds };
}

/**
 * Format integer seconds as M:SS (under 1 hour) or H:MM:SS (1 hour or more).
 */
export function formatFloorTime(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return '—';
  }
  const secs = Math.floor(totalSeconds);
  const hours = Math.floor(secs / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const remSeconds = secs % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');

  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(remSeconds)}`;
  }
  return `${minutes}:${pad2(remSeconds)}`;
}

/**
 * Format tick-exact seconds (e.g. 282.6 -> "4:42.6") for tooltips/details.
 */
export function formatExactFloorTime(exactSeconds: number | null | undefined): string {
  if (exactSeconds === null || exactSeconds === undefined || !Number.isFinite(exactSeconds) || exactSeconds < 0) {
    return '—';
  }
  const base = Math.floor(exactSeconds + 1e-9);
  const tenths = Math.round((exactSeconds - base) * 10);
  if (tenths >= 10) {
    return `${formatFloorTime(base + 1)}.0`;
  }
  return `${formatFloorTime(base)}.${tenths}`;
}

/**
 * Format time improvement in seconds (e.g. 7 -> "-7s", 65 -> "-1:05").
 */
export function formatImprovement(improvementSeconds: number): string {
  if (improvementSeconds <= 0) return '0s';
  if (improvementSeconds < 60) return `-${improvementSeconds}s`;
  return `-${formatFloorTime(improvementSeconds)}`;
}

/**
 * Format UTC ISO timestamp concisely for speedrunner UI.
 */
export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}

export function formatUtcDate(iso: string | null | undefined): string {
  if (!iso) return 'Unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Safely deep-clone plain JSON data structures, including Svelte 5 reactive $state proxies
 * (which throw DataCloneError under structuredClone).
 */
export function clonePlain<T>(value: T): T {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}
