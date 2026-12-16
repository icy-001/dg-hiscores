import type { LeaderboardTab } from './types.js';

export type Route =
  | { view: 'leaderboard'; tab: LeaderboardTab }
  | { view: 'changes' }
  | { view: 'history'; timestamp?: string; tab: LeaderboardTab }
  | { view: 'player'; playerId: string };

const TAB_TO_SLUG: Record<LeaderboardTab, string> = {
  legit: 'legit',
  bought: 'bought',
  not_sure: 'not-sure',
  all: 'all',
};

const SLUG_TO_TAB: Record<string, LeaderboardTab> = {
  legit: 'legit',
  bought: 'bought',
  'not-sure': 'not_sure',
  not_sure: 'not_sure',
  all: 'all',
};

const PREF_TAB_KEY = 'dg_hiscores_preferred_tab';
const PREF_SORT_KEY = 'dg_hiscores_sort_pref';

export interface SortPreference {
  key: string;
  dir: 'asc' | 'desc';
}

export function loadSavedTab(): LeaderboardTab {
  try {
    const val = localStorage.getItem(PREF_TAB_KEY);
    if (val && val in SLUG_TO_TAB) return SLUG_TO_TAB[val]!;
  } catch {
    // ignore storage errors
  }
  return 'legit';
}

export function savePreferredTab(tab: LeaderboardTab): void {
  try {
    localStorage.setItem(PREF_TAB_KEY, TAB_TO_SLUG[tab]);
  } catch {
    // ignore storage errors
  }
}

export function loadSortPreference(scope: string, fallback: SortPreference): SortPreference {
  try {
    const raw = localStorage.getItem(`${PREF_SORT_KEY}:${scope}`);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SortPreference>;
    if (typeof parsed.key === 'string' && (parsed.dir === 'asc' || parsed.dir === 'desc')) {
      return { key: parsed.key, dir: parsed.dir };
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function saveSortPreference(scope: string, pref: SortPreference): void {
  try {
    localStorage.setItem(`${PREF_SORT_KEY}:${scope}`, JSON.stringify(pref));
  } catch {
    // ignore storage errors
  }
}

export function routeToHash(route: Route): string {
  switch (route.view) {
    case 'leaderboard':
      return `#/${TAB_TO_SLUG[route.tab]}`;
    case 'changes':
      return '#/changes';
    case 'player':
      return `#/player/${encodeURIComponent(route.playerId)}`;
    case 'history': {
      const params = new URLSearchParams();
      if (route.timestamp) params.set('at', route.timestamp);
      if (route.tab !== 'legit') params.set('tab', TAB_TO_SLUG[route.tab]);
      const qs = params.toString();
      return qs ? `#/history?${qs}` : '#/history';
    }
  }
}

export function parseHashToRoute(hash: string): Route {
  const cleaned = hash.replace(/^#/, '').trim();
  if (!cleaned || cleaned === '/') {
    return { view: 'leaderboard', tab: loadSavedTab() };
  }

  const [pathPart, queryPart] = cleaned.split('?');
  const segments = (pathPart ?? '').split('/').filter(Boolean);
  const first = segments[0]?.toLowerCase() ?? '';

  if (first in SLUG_TO_TAB) {
    return { view: 'leaderboard', tab: SLUG_TO_TAB[first]! };
  }

  if (first === 'changes') {
    return { view: 'changes' };
  }

  if (first === 'player' && segments[1]) {
    return { view: 'player', playerId: decodeURIComponent(segments.slice(1).join('/')) };
  }

  if (first === 'history') {
    const params = new URLSearchParams(queryPart ?? '');
    const at = params.get('at') ?? undefined;
    const tabParam = params.get('tab')?.toLowerCase() ?? 'legit';
    const tab = SLUG_TO_TAB[tabParam] ?? 'legit';
    return { view: 'history', timestamp: at, tab };
  }

  return { view: 'leaderboard', tab: 'legit' };
}

export function navigateTo(route: Route): void {
  const target = routeToHash(route);
  if (window.location.hash !== target) {
    window.location.hash = target;
  }
}
