import { useSyncExternalStore } from 'react';
import { reportUnscoped } from '../../report';
import type { Item } from '../../types';
import { approve } from './actions';

/** How long a decline can be taken back before its thread hears it. */
export const UNDO_MS = 5000;

/**
 * The approvals the user just declined, by item id. A decline waits a moment before it goes, and
 * undoing it means the thread never heard: it is still waiting, as before. It is held here and
 * not on the card, so it goes on time though the user opens another card meanwhile, and the card
 * in Needs you and the one in the conversation say the same.
 */
export interface Decline {
  state: 'held' | 'sent' | 'done';
  /** When it goes, on `performance.now()`'s clock. */
  goes: number;
}

let declines: ReadonlyMap<string, Decline> = new Map();
const waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; send(): void }>();
const listeners = new Set<() => void>();

function set(id: string, decline: Decline | undefined) {
  const next = new Map(declines);
  if (decline) next.set(id, decline);
  else next.delete(id);
  declines = next;
  listeners.forEach((listener) => listener());
}

/** Declines `item`, an approval, once `UNDO_MS` has passed without an undo. */
export function decline(item: Item) {
  if (declines.has(item.id)) return;
  const goes = performance.now() + UNDO_MS;
  const send = () => {
    waiting.delete(item.id);
    set(item.id, { state: 'sent', goes });
    approve(item.threadId, item.request?.id ?? item.id, false).then(
      () => set(item.id, { state: 'done', goes }),
      (error: unknown) => {
        // It still waits: its buttons come back.
        set(item.id, undefined);
        reportUnscoped(error);
      },
    );
  };
  waiting.set(item.id, { timer: setTimeout(send, UNDO_MS), send });
  set(item.id, { state: 'held', goes });
}

/** Takes a decline back, while its thread hasn't heard it. */
export function undoDecline(id: string) {
  const held = waiting.get(id);
  if (!held) return;
  clearTimeout(held.timer);
  waiting.delete(id);
  set(id, undefined);
}

// The window is going away, and the choice was made: what still waits goes now.
if (typeof window !== 'undefined')
  window.addEventListener('pagehide', () => {
    for (const { timer, send } of waiting.values()) {
      clearTimeout(timer);
      send();
    }
  });

export function useDecline(id: string | undefined): Decline | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => (id === undefined ? undefined : declines.get(id)),
  );
}

/** Forgets every decline, for tests. */
export function resetDeclinesForTest() {
  for (const { timer } of waiting.values()) clearTimeout(timer);
  waiting.clear();
  declines = new Map();
}
