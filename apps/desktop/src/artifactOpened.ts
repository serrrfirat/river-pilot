import { useSyncExternalStore } from 'react';

/**
 * When the user last opened each artifact on this computer, so the library and ⌘K can list
 * them by when they were last opened, as claude.ai lists its own. Keyed by an artifact's id,
 * or `claude:` and the address of one on claude.ai. Kept per machine; the newest few hundred.
 */

export const ARTIFACT_OPENED_KEY = 'river-pilot-artifact-opened';
const KEEP = 400;

let opened: Record<string, number> = read();
let version = 0;
const watchers = new Set<() => void>();

function read(): Record<string, number> {
  try {
    const kept = JSON.parse(localStorage.getItem(ARTIFACT_OPENED_KEY) ?? '{}') as unknown;
    if (kept && typeof kept === 'object' && !Array.isArray(kept))
      return Object.fromEntries(
        Object.entries(kept).filter((entry): entry is [string, number] =>
          Number.isFinite(entry[1]),
        ),
      );
  } catch {
    // What doesn't read starts afresh.
  }
  return {};
}

/** The key of a claude.ai artifact at `url`. */
export const claudeKey = (url: string) => `claude:${url}`;

/** Notes that the artifact `key` was opened now. */
export function noteOpened(key: string, at = Date.now()) {
  opened = { ...opened, [key]: at };
  const keys = Object.keys(opened);
  if (keys.length > KEEP)
    opened = Object.fromEntries(
      Object.entries(opened)
        .sort((a, b) => b[1] - a[1])
        .slice(0, KEEP),
    );
  try {
    localStorage.setItem(ARTIFACT_OPENED_KEY, JSON.stringify(opened));
  } catch {
    // Storage full or gone: the order still holds while the app runs.
  }
  version++;
  for (const watcher of watchers) watcher();
}

/** When the artifact `key` was last opened here, if it was. */
export const openedAt = (key: string): number | undefined => opened[key];

/** Changes when any artifact is opened, for lists that order by it. */
export function useArtifactOpened(): number {
  return useSyncExternalStore(
    (watcher) => {
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },
    () => version,
  );
}

/** For tests: forgets every opening. */
export function resetArtifactOpenedForTests() {
  opened = read();
  version++;
  for (const watcher of watchers) watcher();
}
