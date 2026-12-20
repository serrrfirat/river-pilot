import { useSyncExternalStore } from 'react';
import { backend } from './api';
import { claudeKey, noteOpened, openedAt } from './artifactOpened';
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

/** Forgets the last listing, once the user signed out of Claude: the next account lists anew. */
export function forgetClaudeArtifacts() {
  generation++;
  set({ artifacts: null, at: null, listing: false, failed: false });
  try {
    localStorage.removeItem(CLAUDE_ARTIFACTS_KEY);
  } catch {
    // Storage gone: nothing was kept.
  }
}

/** Lists them again when the last listing is missing or a few minutes old. */
export function listClaudeArtifactsIfStale(now = Date.now()) {
  if (shelf.listing) return;
  if (shelf.at === null || now - shelf.at > FRESH_MS) void listClaudeArtifacts();
}

/** Opens one on claude.ai, in the user's browser. */
export function openClaudeArtifact(artifact: Pick<ClaudeArtifact, 'url'>) {
  noteOpened(claudeKey(artifact.url));
  void openWebUrl(artifact.url).catch(reportUnscoped);
}

const UNITS: Record<string, number> = {
  second: 1_000,
  sec: 1_000,
  minute: 60_000,
  min: 60_000,
  hour: 3_600_000,
  hr: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
  year: 365 * 86_400_000,
};
const MONTH = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;

/**
 * The moment claude.ai's words for when one changed name, as of `now`: a date and time
 * ("2026-12-19T22:10:00Z", "Dec 9, 2026"), a day of this year ("9 Dec", the year before if
 * that is still to come), or a while ago ("2 hours ago", "yesterday"). Undefined when they
 * name none.
 */
export function parseWhen(words: string, now: number): number | undefined {
  const text = words.trim().toLowerCase();
  if (!text) return undefined;
  if (/^(just now|now|moments? ago|a moment ago|today)$/.test(text)) return now;
  if (text === 'yesterday') return now - UNITS.day;
  const ago = /^(\d+|an?|one)\s*(second|sec|minute|min|hour|hr|day|week|month|year)s?\s+ago$/.exec(
    text,
  );
  if (ago) return now - (/^\d+$/.test(ago[1]) ? Number(ago[1]) : 1) * UNITS[ago[2]];
  if (/\d{4}/.test(text)) {
    const at = Date.parse(words.trim());
    return Number.isNaN(at) ? undefined : at;
  }
  if (MONTH.test(text)) {
    const year = new Date(now).getFullYear();
    const at = Date.parse(`${words.trim()} ${year}`);
    if (Number.isNaN(at)) return undefined;
    return at > now + UNITS.day ? Date.parse(`${words.trim()} ${year - 1}`) : at;
  }
  return undefined;
}

/**
 * When each listed artifact was last opened or changed, for listing them among River Pilot's
 * own by time. claude.ai lists them most recently opened or changed first, so one is at least
 * as recent as any below it; one opened from here is as recent as that. Undefined for one
 * with no time at or below it.
 */
export function claudeTimes(
  artifacts: readonly ClaudeArtifact[],
  listedAt: number,
): (number | undefined)[] {
  const times: (number | undefined)[] = [];
  let below: number | undefined;
  for (let index = artifacts.length - 1; index >= 0; index--) {
    const artifact = artifacts[index];
    const said = parseWhen(artifact.updated, listedAt);
    const here = openedAt(claudeKey(artifact.url));
    const known = [said, below, here].filter((at): at is number => at !== undefined);
    const at = known.length ? Math.max(...known) : undefined;
    times[index] = at;
    if (said !== undefined || below !== undefined)
      below = Math.max(said ?? -Infinity, below ?? -Infinity);
  }
  return times;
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
