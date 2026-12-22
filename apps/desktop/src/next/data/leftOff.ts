import { useCallback, useEffect, useRef, useState } from 'react';
import { NEXT_LEFT_OFF_KEY } from '../../localHistory';
import type { Item } from '../../types';

/** Where the user left a conversation: when they last had it on screen, and what was newest then. */
export interface Look {
  at: string;
  /** When the newest finished item they saw was written, on its own host's clock. */
  last: string;
}

/** How many conversations are remembered, the last left first to stay. */
const KEPT = 400;
/** The window out of sight for less than this is a glance elsewhere, not leaving. */
const AWAY_MS = 60_000;

let looks: Record<string, Look> | undefined;

function all(): Record<string, Look> {
  if (looks) return looks;
  looks = {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(NEXT_LEFT_OFF_KEY) ?? '{}');
    if (saved && typeof saved === 'object')
      for (const [id, look] of Object.entries(saved as Record<string, Partial<Look> | null>))
        if (typeof look?.at === 'string' && typeof look.last === 'string')
          looks[id] = { at: look.at, last: look.last };
  } catch {
    // What can't be read is as good as never seen.
  }
  return looks;
}

function leave(threadId: string, last: string) {
  const { [threadId]: before, ...others } = all();
  const look = { at: new Date().toISOString(), last };
  if (before && before.last > last) look.last = before.last;
  const entries = [...Object.entries(others), [threadId, look] as const];
  looks = Object.fromEntries(entries.slice(-KEPT));
  try {
    localStorage.setItem(NEXT_LEFT_OFF_KEY, JSON.stringify(looks));
  } catch {
    // A full or blocked store remembers for this window only.
  }
}

/** When the newest finished item was written; one still being written has more to say. */
function newest(items: readonly Item[]): string {
  let last = '';
  for (const item of items.slice(-50))
    if (item.state !== 'running' && item.at && item.at > last) last = item.at;
  return last;
}

export interface LeftOff {
  threadId: string;
  /** Where the user left it; none for a conversation never opened here. */
  look?: Look;
  /** When they came back: what is written after that, they watch arrive. */
  back: string;
  /** They opened it just now, rather than came back to a window that had it on screen. */
  opened: boolean;
}

/**
 * Where the user left `threadId`, as it stood when they opened it or came back to the window,
 * and keeps where they leave it next. Only this window's looks count: it is where they read.
 */
export function useLeftOff(threadId: string, items: readonly Item[], loaded: boolean): LeftOff {
  const read = useCallback(
    (opened: boolean): LeftOff => ({
      threadId,
      look: all()[threadId],
      back: new Date().toISOString(),
      opened,
    }),
    [threadId],
  );
  const [left, setLeft] = useState(() => read(true));
  const current = left.threadId === threadId ? left : read(true);
  if (current !== left) setLeft(current);

  const seen = useRef({ items, loaded });
  useEffect(() => {
    seen.current = { items, loaded };
  });
  useEffect(() => {
    let blurred: number | undefined;
    const keep = () => {
      const last = seen.current.loaded && newest(seen.current.items);
      if (last) leave(threadId, last);
    };
    const onBlur = () => {
      if (blurred !== undefined) return;
      blurred = Date.now();
      keep();
    };
    const onFocus = () => {
      if (blurred !== undefined && Date.now() - blurred >= AWAY_MS) setLeft(read(false));
      blurred = undefined;
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onBlur);
      // Out of sight since the blur, which kept it as it was then.
      if (blurred === undefined) keep();
    };
  }, [threadId, read]);
  return current;
}

/** Whether `item` says something the user has not seen since they left. */
export function isNew(item: Item, { look, back }: LeftOff): boolean {
  if (!look || !item.at || item.at <= look.last || item.at > back) return false;
  if (item.kind === 'assistant') return !!item.text.trim();
  return item.kind === 'question' || item.kind === 'approval' || item.kind === 'peer';
}

/** Forgets every look, for tests. */
export function resetLeftOffForTest() {
  looks = undefined;
}
