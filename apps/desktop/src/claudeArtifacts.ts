import { useSyncExternalStore } from 'react';
import { backend } from './api';
import { openWebUrl } from './openLink';
import { reportUnscoped } from './report';

/**
 * The user's own claude.ai artifacts, to look at (crates/core/src/claude_gallery.rs): Claude
 * Code, signed in to their Claude account on the host, lists them, and each opens on claude.ai,
 * where every kind (a page, a design, a doc, a deck) shows as it should. Nothing is copied into
 * River Pilot's own artifacts. River Pilot never holds that sign-in.
 *
 * Both apps share this store. The last listing is kept on this computer, so it shows at once,
 * and is asked for again in the background once it is a few minutes old.
 */

/** One of the user's claude.ai artifacts, as Claude Code listed it. */
export interface ClaudeArtifact {
  url: string;
  title: string;
  /** When it last changed, in claude.ai's words. */
  updated: string;
}

export interface ClaudeShelf {
  /** The last listing; null before the first. */
  artifacts: ClaudeArtifact[] | null;
  /** When it was listed, in ms. */
  at: number | null;
  listing: boolean;
  /** The last listing failed; why is in the debug log. */
  failed: boolean;
}

export const CLAUDE_ARTIFACTS_KEY = 'river-pilot-claude-artifacts';
/** A listing this old is asked for again when the list is looked at. */
const FRESH_MS = 5 * 60_000;

const watchers = new Set<() => void>();
let generation = 0;
let shelf: ClaudeShelf = { ...saved(), listing: false, failed: false };

function saved(): Pick<ClaudeShelf, 'artifacts' | 'at'> {
  try {
    const kept = JSON.parse(localStorage.getItem(CLAUDE_ARTIFACTS_KEY) ?? 'null') as {
      artifacts?: unknown;
      at?: unknown;
    } | null;
    if (kept && Array.isArray(kept.artifacts) && typeof kept.at === 'number')
      return { artifacts: kept.artifacts.filter(isArtifact), at: kept.at };
  } catch {
    // A listing that doesn't read is listed again.
  }
  return { artifacts: null, at: null };
}

function isArtifact(value: unknown): value is ClaudeArtifact {
  const artifact = value as Partial<ClaudeArtifact> | null;
  return (
    typeof artifact?.url === 'string' &&
    typeof artifact.title === 'string' &&
    typeof artifact.updated === 'string'
  );
}

function set(next: Partial<ClaudeShelf>) {
  shelf = { ...shelf, ...next };
  for (const watcher of watchers) watcher();
}

function subscribe(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** The last listing, and whether Claude Code is listing them again, kept current. */
export function useClaudeArtifacts(): ClaudeShelf {
  return useSyncExternalStore(subscribe, () => shelf);
}

/** Asks Claude Code for the user's artifacts again; the last listing stays shown meanwhile. */
export async function listClaudeArtifacts() {
  const current = ++generation;
  set({ listing: true, failed: false });
  try {
    const { artifacts } = await backend<{ artifacts: ClaudeArtifact[] }>(
      'claude_artifacts_list',
      {},
    );
    if (current !== generation) return;
    const at = Date.now();
    set({ artifacts, at, listing: false });
    try {
      localStorage.setItem(CLAUDE_ARTIFACTS_KEY, JSON.stringify({ artifacts, at }));
    } catch {
      // Storage full or gone: the listing still shows while the app runs.
    }
  } catch (failure) {
    if (current !== generation) return;
    // No thread is behind it: why goes to the debug log, and the list offers Try again.
    reportUnscoped(failure);
    set({ listing: false, failed: true });
  }
}

/** Lists them again when the last listing is missing or a few minutes old. */
export function listClaudeArtifactsIfStale(now = Date.now()) {
  if (shelf.listing) return;
  if (shelf.at === null || now - shelf.at > FRESH_MS) void listClaudeArtifacts();
}

/** Opens one on claude.ai, in the user's browser. */
export function openClaudeArtifact(artifact: Pick<ClaudeArtifact, 'url'>) {
  void openWebUrl(artifact.url).catch(reportUnscoped);
}

/**
 * When it last changed, for a row: a time claude.ai gave as a date reads as `when` says it,
 * anything else ("2 hours ago") as claude.ai said it.
 */
export function changedAt(updated: string, when: (at: string) => string): string {
  const text = updated.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text) && !Number.isNaN(Date.parse(text))) return when(text);
  return text;
}

/** How long ago they were listed, in a few words. */
export function listedAgo(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'Listed just now';
  if (minutes < 60) return `Listed ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Listed ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  return `Listed ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/** A copy of a claude.ai artifact an earlier River Pilot brought into the library. */
export interface ClaudeCopy {
  id: string;
  threadId: string;
  url: string;
}

let copies: readonly ClaudeCopy[] | null = null;
const copyWatchers = new Set<() => void>();

/** The copies an earlier import left in the library, not archived yet; null until known. */
export function useClaudeCopies(): readonly ClaudeCopy[] | null {
  return useSyncExternalStore(
    (watcher) => {
      copyWatchers.add(watcher);
      return () => void copyWatchers.delete(watcher);
    },
    () => copies,
  );
}

/** Asks the host which copies an earlier import left in the library. */
export async function findClaudeCopies() {
  try {
    const found = await backend<{ copies: ClaudeCopy[] }>('claude_artifacts_copies', {});
    copies = found.copies;
  } catch (failure) {
    // A host that can't say offers nothing to archive; why is for the debug log.
    reportUnscoped(failure);
    copies = [];
  }
  for (const watcher of copyWatchers) watcher();
}

/** For tests: forgets every listing. */
export function resetClaudeArtifactsForTests() {
  generation++;
  shelf = { ...saved(), listing: false, failed: false };
  copies = null;
  for (const watcher of watchers) watcher();
  for (const watcher of copyWatchers) watcher();
}
