import { useSyncExternalStore } from 'react';

/**
 * Which of the window's two side panels are folded away: the sidebar on the left (⌘B) and the
 * artifact beside a conversation on the right (⌘⌥B). Kept per machine, as the classic app keeps
 * its panes, so the window opens as it was left.
 */
export type Panel = 'rail' | 'artifact';

const KEYS: Record<Panel, string> = {
  rail: 'river-pilot-next-rail-folded',
  artifact: 'river-pilot-next-artifact-folded',
};

const listeners = new Set<() => void>();
const folded: Record<Panel, boolean> = { rail: read('rail'), artifact: read('artifact') };

function read(panel: Panel): boolean {
  try {
    return localStorage.getItem(KEYS[panel]) === '1';
  } catch {
    return false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether `panel` is folded away, kept current. */
export function useFolded(panel: Panel): boolean {
  return useSyncExternalStore(
    subscribe,
    () => folded[panel],
    () => folded[panel],
  );
}

export function isFolded(panel: Panel): boolean {
  return folded[panel];
}

/** Folds `panel` away or brings it back; the window shows it on the next frame. */
export function setFolded(panel: Panel, fold: boolean) {
  if (folded[panel] === fold) return;
  folded[panel] = fold;
  try {
    if (fold) localStorage.setItem(KEYS[panel], '1');
    else localStorage.removeItem(KEYS[panel]);
  } catch {
    // Storage full or gone: the panel still folds for this window.
  }
  listeners.forEach((listener) => listener());
}

export function toggleFolded(panel: Panel) {
  setFolded(panel, !folded[panel]);
}
