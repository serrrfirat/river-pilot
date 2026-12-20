import { useSyncExternalStore } from 'react';

/**
 * How much of an agent's work a conversation shows. `lite`, the default, shows only what the
 * thread is working on while it works, in one line, and the answers it gives; the steps behind
 * an answer open from that answer. `steps` shows every run of work as its own line, open for
 * each step. Kept per machine, as light or dark is.
 */
export type WorkView = 'lite' | 'steps';

const KEY = 'river-pilot-next-work-view';
const listeners = new Set<() => void>();

function saved(): WorkView {
  try {
    return localStorage.getItem(KEY) === 'steps' ? 'steps' : 'lite';
  } catch {
    return 'lite';
  }
}

// Read on first use, so a window that sets its storage before it renders is read as set.
let current: WorkView | undefined;

function onStorage(event: StorageEvent) {
  if (event.key !== KEY && event.key !== null) return;
  current = saved();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window's choice arrives as a storage event.
  if (listeners.size === 1) window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

export function workView(): WorkView {
  return (current ??= saved());
}

/** The chosen view, kept current. */
export function useWorkView(): WorkView {
  return useSyncExternalStore(subscribe, workView, workView);
}

/** Shows the work as `view` from the next frame, in every conversation. */
export function chooseWorkView(view: WorkView) {
  if (workView() === view) return;
  current = view;
  try {
    // Absence means the default, lite.
    if (view === 'steps') localStorage.setItem(KEY, view);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage full or gone: the choice still holds in this window.
  }
  listeners.forEach((listener) => listener());
}
