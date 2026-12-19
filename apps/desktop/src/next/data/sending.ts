import { useSyncExternalStore } from 'react';

/*
 * The threads with a message of the user's on its way: sent, not yet in the thread's transcript.
 * Each counts as working from the frame its message shows, as the classic chat's status line does,
 * so the header and the sidebar say Working with the conversation instead of when the host does.
 * The open conversation knows which messages its transcript shows, so it keeps this.
 */

const sending = new Set<string>();
const listeners = new Set<() => void>();

export function markSending(threadId: string, on: boolean) {
  if (sending.has(threadId) === on) return;
  if (on) sending.add(threadId);
  else sending.delete(threadId);
  listeners.forEach((listener) => listener());
}

/** Whether `threadId` has a message on its way; the view rerenders when that changes. */
export function useSending(threadId: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => sending.has(threadId),
  );
}
