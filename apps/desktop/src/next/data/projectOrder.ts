import { useSyncExternalStore } from 'react';

/*
 * The order of the sidebar's project cards, as the user dragged them, on this computer. A project
 * not placed yet (a new one) comes after the placed ones, in the order the app gives it; one that
 * is gone keeps its place, so it comes back where it was.
 */

const KEY = 'river-pilot-next-project-order';
const listeners = new Set<() => void>();
let cached: readonly string[] | undefined;

function read(): readonly string[] {
  if (cached) return cached;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    cached = Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : [];
  } catch {
    cached = [];
  }
  return cached;
}

function write(order: readonly string[]) {
  cached = order;
  try {
    localStorage.setItem(KEY, JSON.stringify(order));
  } catch (error) {
    // Storage full or gone: the order holds for this window.
    console.debug('project order: not saved', error);
  }
  listeners.forEach((listener) => listener());
}

/** The saved order, by project key; the view rerenders when it changes. */
export function useProjectOrder(): readonly string[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, read);
}

/** `projects` in the saved order: the placed ones first, then the rest as they came. */
export function ordered<T extends { key: string }>(
  projects: readonly T[],
  order: readonly string[],
): T[] {
  if (!order.length) return [...projects];
  const at = new Map(order.map((key, index) => [key, index]));
  return projects
    .map((project, index) => ({ project, index, place: at.get(project.key) }))
    .sort(
      (a, b) =>
        (a.place ?? Infinity) - (b.place ?? Infinity) || // placed ones in their order
        a.index - b.index,
    )
    .map(({ project }) => project);
}

/**
 * Moves `key` to `to` among `shown` (the keys in the order on screen) and keeps that order. Keys
 * saved for projects not on screen stay, after the shown ones.
 */
export function moveProject(shown: readonly string[], key: string, to: number) {
  const from = shown.indexOf(key);
  if (from < 0) return;
  const target = Math.max(0, Math.min(shown.length - 1, to));
  if (target === from) return;
  const next = shown.filter((each) => each !== key);
  next.splice(target, 0, key);
  const placed = new Set(next);
  write([...next, ...read().filter((each) => !placed.has(each))]);
}

/** Forgets the order, for tests. */
export function resetProjectOrderForTest() {
  cached = undefined;
  listeners.forEach((listener) => listener());
}

/** Gives `from`'s place to `to`, as when a folder's threads become a named project. */
export function renameProjectKey(from: string, to: string) {
  const order = read();
  if (!order.includes(from) || from === to) return;
  write(order.filter((key) => key !== to).map((key) => (key === from ? to : key)));
}
