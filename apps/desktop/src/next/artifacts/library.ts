import { openedAt } from '../../artifactOpened';
import { artifactFolder, artifactPinned } from '../../artifactPlaces';
import { briefArchived, briefUnread } from '../../briefState';
import { claudeTimes, type ClaudeArtifact } from '../../claudeArtifacts';
import { CREATED_DOCUMENTS, createdPlan } from '../../transcriptView';
import type { Item, PlanSummary } from '../../types';

/**
 * Which artifacts the library shows: those not yet read, every one kept (with the user's
 * claude.ai ones), only the claude.ai ones, or those archived.
 */
export type LibraryFilter = 'unread' | 'all' | 'claude' | 'archived';

/** One artifact as the library lists it, with where the user put it. */
export interface LibraryItem {
  brief: PlanSummary;
  unread: boolean;
  archived: boolean;
  pinned: boolean;
  /** Its folder, '' for none. */
  folder: string;
}

/** Every artifact (a brief that is not in the trash) as the library lists it. */
export function libraryItems(summaries: readonly PlanSummary[]): LibraryItem[] {
  return summaries
    .filter((brief) => brief.kind === 'brief' && !brief.trashed)
    .map((brief) => ({
      brief,
      unread: briefUnread(brief),
      archived: briefArchived(brief),
      pinned: artifactPinned(brief),
      folder: artifactFolder(brief),
    }));
}

/** One of the user's claude.ai artifacts as the library lists it, opening on claude.ai. */
export interface ClaudeItem {
  artifact: ClaudeArtifact;
  /** When it was last opened or changed, in ms, as far as is known. */
  at: number | undefined;
}

/** A row of the library: one of River Pilot's artifacts, or one on claude.ai. */
export type LibraryEntry =
  | { kind: 'here'; item: LibraryItem; at: number | undefined }
  | { kind: 'claude'; item: ClaudeItem; at: number | undefined };

/** The user's claude.ai artifacts, from a listing made at `listedAt`, as the library lists them. */
export function claudeItems(
  artifacts: readonly ClaudeArtifact[] | null,
  listedAt: number | null,
): ClaudeItem[] {
  if (!artifacts) return [];
  const times = claudeTimes(artifacts, listedAt ?? Date.now());
  return artifacts.map((artifact, index) => ({ artifact, at: times[index] }));
}

/** When one of River Pilot's artifacts was last opened here or changed, whichever is later. */
export function lastTouched(brief: PlanSummary): number | undefined {
  const changed = brief.at ? Date.parse(brief.at) : NaN;
  const opened = openedAt(brief.id);
  const known = [Number.isNaN(changed) ? undefined : changed, opened].filter(
    (at): at is number => at !== undefined,
  );
  return known.length ? Math.max(...known) : undefined;
}

/** The later first; one with no time after every one with a time. */
const byTime = (a: number | undefined, b: number | undefined) =>
  (b ?? -Infinity) - (a ?? -Infinity);

/**
 * What the library shows for `filter` in `folder` (`null` for every folder): pinned artifacts
 * first, then the most recently opened or changed, here or on claude.ai. claude.ai has no
 * folders, so its artifacts show only with every folder.
 */
export function libraryEntries(
  items: readonly LibraryItem[],
  claude: readonly ClaudeItem[],
  filter: LibraryFilter,
  folder: string | null,
): LibraryEntry[] {
  const here: LibraryEntry[] =
    filter === 'claude'
      ? []
      : items
          .filter((item) => {
            if (folder !== null && item.folder !== folder) return false;
            if (filter === 'archived') return item.archived;
            if (item.archived) return false;
            return filter === 'unread' ? item.unread : true;
          })
          .map((item) => ({ kind: 'here', item, at: lastTouched(item.brief) }));
  const there: LibraryEntry[] =
    (filter === 'all' || filter === 'claude') && folder === null
      ? claude.map((item) => ({ kind: 'claude', item, at: item.at }))
      : [];
  const pinned = (entry: LibraryEntry) => entry.kind === 'here' && entry.item.pinned;
  const title = (entry: LibraryEntry) =>
    entry.kind === 'here' ? entry.item.brief.title : entry.item.artifact.title;
  // claude.ai's own order holds among its artifacts with no time.
  const order = new Map(there.map((entry, index) => [entry, index]));
  return [...here, ...there].sort(
    (a, b) =>
      Number(pinned(b)) - Number(pinned(a)) ||
      byTime(a.at, b.at) ||
      (order.get(a) ?? -1) - (order.get(b) ?? -1) ||
      title(a).localeCompare(title(b)),
  );
}

/**
 * The words of `text` as a search sees them: lower case, split at anything but a letter or a
 * digit and where a lower-case letter meets an upper-case one ("formatDuration" is two words).
 */
export function searchWords(text: string): string[] {
  return text
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Whether each word of `query` starts one of the words `found`, in any order. */
export function wordsMatch(query: readonly string[], found: readonly string[]): boolean {
  return query.every((word) => found.some((each) => each.startsWith(word)));
}

/**
 * Whether `text` holds a word starting with each word of `query`, in any order and any case:
 * "pro fin" finds "Proactive fin", but "ro" doesn't find "growth". An empty query finds
 * everything; one with no letters or digits finds nothing.
 */
export function matchesQuery(query: string, ...text: readonly (string | undefined)[]): boolean {
  if (!query.trim()) return true;
  const words = searchWords(query);
  return words.length > 0 && wordsMatch(words, searchWords(text.filter(Boolean).join(' ')));
}

/** The entries whose name, summary or folder hold every word of `query`, in the same order. */
export function searchEntries(entries: readonly LibraryEntry[], query: string): LibraryEntry[] {
  if (!query.trim()) return [...entries];
  return entries.filter((entry) =>
    entry.kind === 'here'
      ? matchesQuery(query, entry.item.brief.title, entry.item.brief.summary, entry.item.folder)
      : matchesQuery(query, entry.item.artifact.title),
  );
}

/** What the library shows for `filter` in `folder`, of River Pilot's own artifacts only. */
export function libraryRows(
  items: readonly LibraryItem[],
  filter: LibraryFilter,
  folder: string | null,
): LibraryItem[] {
  return libraryEntries(items, [], filter, folder).flatMap((entry) =>
    entry.kind === 'here' ? [entry.item] : [],
  );
}

/** How many artifacts each filter shows in `folder`, with `claude` of the user's on claude.ai. */
export function libraryCounts(
  items: readonly LibraryItem[],
  folder: string | null,
  claude = 0,
): Record<LibraryFilter, number> {
  const counts = { unread: 0, all: 0, claude: folder === null ? claude : 0, archived: 0 };
  for (const item of items) {
    if (folder !== null && item.folder !== folder) continue;
    if (item.archived) counts.archived++;
    else {
      counts.all++;
      if (item.unread) counts.unread++;
    }
  }
  counts.all += counts.claude;
  return counts;
}

/** The artifact or plan a finished `create_brief` or `create_plan` call made, as a chat card shows it. */
export function madeDocument(
  item: Item,
): { id: string; title: string; summary: string; kind: 'plan' | 'brief' } | undefined {
  const made = createdPlan(item);
  const kind = CREATED_DOCUMENTS[item.tool?.name ?? ''];
  return made && kind ? { ...made, kind } : undefined;
}
