import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { act } from '../../api';
import { notCreated } from '../../provisional';
import { reportUnscoped } from '../../report';
import { useApp } from './store';

/**
 * Tells the host which conversation is on screen. A thread on another
 * computer sends its steps as they happen only while it is the one shown;
 * without this the window reads its whole latest page again for each of
 * them. It also marks the thread read and holds its alerts while the window
 * is in front. Looking is not using: when it was last used stays as it was.
 */
export function useShown(threadId: string | undefined) {
  const ready = useApp((state) => state.ready);
  // A reopened connection to the host has forgotten what is shown.
  const connection = useApp((state) => state.connection);
  // The host hears of a thread made here once it has it.
  const waiting = useApp(
    (state) => !!threadId && state.provisional.some((thread) => thread.id === threadId),
  );
  useEffect(() => {
    if (!ready || waiting) return;
    void act({ action: 'select_thread', id: threadId ?? null, glance: true })
      .then(() => invoke('attach_resumed'))
      .catch((error: unknown) => {
        if (!notCreated(error)) reportUnscoped(error);
      });
  }, [threadId, ready, waiting, connection]);
}
