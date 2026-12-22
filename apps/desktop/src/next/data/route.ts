import { useSyncExternalStore } from 'react';

/** Where the new app is: one of its screens, and what is open on it. */
export type Route =
  | {
      page: 'chief';
      tab?: ChiefTab;
      artifact?: string;
      memory?: string;
      /** The Artifacts tab shows the user's claude.ai artifacts instead of the library. */
      claude?: true;
    }
  | { page: 'needs'; id?: string }
  | { page: 'project'; key: string; tab?: ProjectTab; decision?: string }
  | { page: 'thread'; id: string; tab?: ThreadTab }
  | { page: 'start' };

export type ChiefTab = 'conversation' | 'daily' | 'schedules' | 'artifacts' | 'memory';
export type ThreadTab = 'conversation' | 'instructions' | 'scratchpad';
/** A project opens on its updates; its decisions are a tab beside them. */
export type ProjectTab = 'updates' | 'decisions';
export type SettingsPage =
  'general' | 'models' | 'usage' | 'connectors' | 'agents' | 'computers' | 'look' | 'privacy';

interface Place {
  route: Route;
  back: Route[];
  forward: Route[];
  /** Settings is a panel over the screen, not a screen of its own. */
  settings: SettingsPage | null;
}

const KEY = 'river-pilot-next-place';
const PAGES = new Set<string>(['chief', 'needs', 'project', 'thread', 'start']);

function readPlace(): Place {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Partial<Place> | null;
    // A place this version no longer has, such as the old Projects list, starts at the Chief.
    if (saved?.route && typeof saved.route === 'object' && PAGES.has(saved.route.page))
      return { route: saved.route, back: [], forward: [], settings: null };
  } catch {
    // A place that does not read starts at the Chief.
  }
  return { route: { page: 'chief' }, back: [], forward: [], settings: null };
}

let place: Place = readPlace();
const listeners = new Set<() => void>();

function update(next: Place) {
  place = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ route: next.route }));
  } catch {
    // Storage full or gone: the place is still right for this session.
  }
  listeners.forEach((listener) => listener());
}

const same = (a: Route, b: Route) => JSON.stringify(a) === JSON.stringify(b);

/** Opens `route`; Back returns to where the user was. */
export function go(route: Route, { replace = false } = {}) {
  if (same(route, place.route) && !place.settings) return;
  update({
    route,
    back: replace ? place.back : [...place.back.slice(-49), place.route],
    forward: [],
    settings: null,
  });
}

export function goBack() {
  const previous = place.back.at(-1);
  if (!previous) return;
  update({
    route: previous,
    back: place.back.slice(0, -1),
    forward: [place.route, ...place.forward],
    settings: place.settings,
  });
}

export function goForward() {
  const next = place.forward[0];
  if (!next) return;
  update({
    route: next,
    back: [...place.back, place.route],
    forward: place.forward.slice(1),
    settings: place.settings,
  });
}

export function openSettings(page: SettingsPage = 'general') {
  update({ ...place, settings: page });
}

export function closeSettings() {
  if (place.settings) update({ ...place, settings: null });
}

export const currentPlace = () => place;

export function usePlace(): Place {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => place,
  );
}

/** For the lab and tests: start somewhere. */
export function resetPlace(route: Route = { page: 'chief' }, settings: SettingsPage | null = null) {
  update({ route, back: [], forward: [], settings });
}
