import { useSyncExternalStore } from 'react';

/**
 * The new app's accent: the colour of the Chief of Staff and of the app's few
 * highlights (live dots, finished steps, the selection). Chosen per machine in
 * Settings › Look, like light or dark, and set on the root element as
 * `data-accent`, so the first frame already wears it.
 */
export type Accent = 'green' | 'sky' | 'violet' | 'pink' | 'ink';

export const ACCENTS: readonly { key: Accent; name: string; swatch: string }[] = [
  { key: 'green', name: 'Green', swatch: '#00ec97' },
  { key: 'sky', name: 'Sky', swatch: '#5cc8ff' },
  { key: 'violet', name: 'Violet', swatch: '#b79cff' },
  { key: 'pink', name: 'Pink', swatch: '#ff8fc8' },
  { key: 'ink', name: 'Ink, which follows light and dark', swatch: 'var(--ink)' },
];

const KEY = 'river-pilot-accent';
const listeners = new Set<() => void>();

function savedAccent(): Accent {
  const saved = localStorage.getItem(KEY);
  return ACCENTS.some((accent) => accent.key === saved) ? (saved as Accent) : 'green';
}

function apply(accent: Accent) {
  if (accent === 'green') delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = accent;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window's choice arrives as a storage event.
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function chooseAccent(accent: Accent) {
  // Absence means the default green, including in builds from before the choice.
  if (accent === 'green') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, accent);
  apply(accent);
  for (const listener of listeners) listener();
}

/** The saved accent, the same in every window. */
export function useAccent(): Accent {
  return useSyncExternalStore(subscribe, savedAccent, savedAccent);
}

// Set before the first render, and follow other windows' choices.
apply(savedAccent());
window.addEventListener('storage', (event) => {
  if (event.key === KEY) apply(savedAccent());
});
