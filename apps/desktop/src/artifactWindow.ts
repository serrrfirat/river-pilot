import { invoke } from '@tauri-apps/api/core';

/** The artifact a window of its own shows: its id, the thread that keeps it, and that thread's host. */
export interface ArtifactWindowTarget {
  id: string;
  threadId: string;
  /** The owning thread's host; absent or `null` for this machine. */
  host?: string | null;
  title: string;
  /** The owning thread's title, for the window's way back to it. */
  threadTitle?: string;
}

/**
 * Opens `target` in a window of its own, or brings forward the window it has
 * (`artifact_window.rs`). The window is the classic and the new app's alike:
 * `artifact.html`, which follows the artifact as its owner saves it.
 */
export function openArtifactWindow(target: ArtifactWindowTarget): Promise<void> {
  return invoke<void>('open_artifact_window', {
    threadId: target.threadId,
    artifactId: target.id,
    host: target.host ?? null,
    title: target.title,
    threadTitle: target.threadTitle ?? null,
    dark: document.documentElement.dataset.theme === 'dark',
  }).catch((error: unknown) => {
    // No thread's work failed: the window could not be made.
    console.debug('Opening an artifact in its own window failed:', error);
  });
}

/** What `artifact.html` shows, as its address names it; `undefined` when it names nothing. */
export function artifactWindowTarget(
  search: string,
): Pick<ArtifactWindowTarget, 'id' | 'threadId' | 'host' | 'threadTitle'> | undefined {
  const params = new URLSearchParams(search);
  const id = params.get('artifact')?.trim();
  const threadId = params.get('thread')?.trim();
  if (!id || !threadId) return undefined;
  const host = params.get('host')?.trim();
  const threadTitle = params.get('from')?.trim();
  return { id, threadId, host: host || null, ...(threadTitle ? { threadTitle } : {}) };
}

/** Brings the main window forward at thread `threadId`, as a link to it would. */
export function showArtifactThread(threadId: string): Promise<void> {
  return invoke<void>('show_artifact_thread', { threadId }).catch((error: unknown) => {
    console.debug('Showing an artifact’s thread in River Pilot failed:', error);
  });
}
