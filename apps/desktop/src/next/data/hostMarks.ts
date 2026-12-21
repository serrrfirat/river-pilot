import { useSyncExternalStore } from 'react';

/**
 * The mark each computer wears beside its threads in the sidebar: a laptop, a desktop or a
 * server, picked in Settings › Computers and kept per machine. A computer nobody picked a mark
 * for gets one from what it says it is: this computer is a laptop, a Mac elsewhere a desktop,
 * anything else a server.
 */
export type HostMark = 'laptop' | 'monitor' | 'server';

export const HOST_MARKS: readonly (readonly [HostMark, string])[] = [
  ['laptop', 'Laptop'],
  ['monitor', 'Desktop'],
  ['server', 'Server'],
];

const KEY = 'river-pilot-next-host-marks';
const listeners = new Set<() => void>();
let marks: Readonly<Record<string, HostMark>> = read();

function read(): Record<string, HostMark> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!stored || typeof stored !== 'object') return {};
    return Object.fromEntries(
      Object.entries(stored).filter(([, mark]) => HOST_MARKS.some(([each]) => each === mark)),
    ) as Record<string, HostMark>;
  } catch {
    return {};
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = () => marks;

/** The mark for a computer, by its host id; `''` names this computer. */
export function markOf(
  all: Readonly<Record<string, HostMark>>,
  id: string,
  os: string | undefined,
): HostMark {
  return (
    all[id] ?? (id === '' ? 'laptop' : os === 'macos' || os === 'windows' ? 'monitor' : 'server')
  );
}

/** The mark for a computer, kept current. */
export function useHostMark(id: string, os: string | undefined): HostMark {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return markOf(all, id, os);
}

/** Picks the mark for a computer, by its host id (`''` for this one). */
export function setHostMark(id: string, mark: HostMark) {
  marks = { ...marks, [id]: mark };
  try {
    localStorage.setItem(KEY, JSON.stringify(marks));
  } catch {
    // A full or blocked store keeps the mark for this window only.
  }
  listeners.forEach((listener) => listener());
}
