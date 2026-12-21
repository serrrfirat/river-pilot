import { useSyncExternalStore } from 'react';
import { isFolded, setFolded } from '../data/panels';

/**
 * Which artifact is open beside which conversation, by the conversation's thread id. It lasts
 * the session, so going to another thread and back finds the artifact where it was.
 */
type Beside = Readonly<Record<string, string>>;

/** Stands in an artifact's place for the thread's browser (`browser/tab.ts`): the pane holds one thing. */
export const BROWSER = 'browser';

const KEY = 'river-pilot-next-beside';
const WIDTH_KEY = 'river-pilot-next-artifact-width';
/** The pane's width before the user drags it: room for a page laid out for reading. */
export const DEFAULT_WIDTH = 520;
export const MIN_WIDTH = 360;

const listeners = new Set<() => void>();
let beside: Beside = readBeside();
let width = readWidth();

function readBeside(): Beside {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
    if (!saved || typeof saved !== 'object') return {};
    return Object.fromEntries(
      Object.entries(saved).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

function readWidth(): number {
  const saved = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(saved) && saved >= MIN_WIDTH ? saved : DEFAULT_WIDTH;
}

function changed() {
  listeners.forEach((listener) => listener());
}

function save(next: Beside) {
  beside = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or gone: the pane still opens for this window.
  }
  changed();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Opens `artifact` beside the conversation of `thread`, in place of the one open there. */
export function openBeside(thread: string, artifact: string) {
  if (beside[thread] === artifact) return;
  save({ ...beside, [thread]: artifact });
}

/** Closes the artifact beside the conversation of `thread`. */
export function closeBeside(thread: string) {
  if (!(thread in beside)) return;
  const next = { ...beside };
  delete next[thread];
  save(next);
}

/**
 * Opens `artifact` beside `thread`, or closes it when it is the one already open there. A pane
 * folded away comes back to show it instead, as the user asked for it.
 */
export function toggleBeside(thread: string, artifact: string) {
  if (isFolded('artifact')) {
    setFolded('artifact', false);
    openBeside(thread, artifact);
  } else if (beside[thread] === artifact) closeBeside(thread);
  else openBeside(thread, artifact);
}

/** What is open beside the conversation of `thread` now. */
export function besideOf(thread: string): string | undefined {
  return beside[thread];
}

/** The artifact, or `BROWSER`, open beside the conversation of `thread`, if any. */
export function useBeside(thread: string): string | undefined {
  return useSyncExternalStore(subscribe, () => beside[thread]);
}

/** The width the side pane keeps on this computer. */
export function useBesideWidth(): number {
  return useSyncExternalStore(subscribe, () => width);
}

/** Sets the side pane's width now; `keep` stores it once the drag ends. */
export function setBesideWidth(next: number, keep = false) {
  const rounded = Math.round(Math.max(MIN_WIDTH, next));
  if (rounded !== width) {
    width = rounded;
    changed();
  }
  if (keep) {
    try {
      localStorage.setItem(WIDTH_KEY, String(width));
    } catch {
      // The width holds for this window.
    }
  }
}

/** Forgets every open pane and width, for tests. */
export function resetBesideForTest() {
  beside = {};
  width = DEFAULT_WIDTH;
  changed();
}
