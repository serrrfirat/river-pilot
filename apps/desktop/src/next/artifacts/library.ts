import { artifactFolder, artifactPinned } from '../../artifactPlaces';
import { briefArchived, briefUnread } from '../../briefState';
import { CREATED_DOCUMENTS, createdPlan } from '../../transcriptView';
import type { Item, PlanSummary } from '../../types';

/** Which artifacts the library shows: those not yet read, every one kept, or those archived. */
export type LibraryFilter = 'unread' | 'all' | 'archived';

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

/**
 * What the library shows for `filter` in `folder` (`null` for every folder): pinned artifacts
 * first, then the most recently changed.
 */
export function libraryRows(
  items: readonly LibraryItem[],
  filter: LibraryFilter,
  folder: string | null,
): LibraryItem[] {
  return items
    .filter((item) => {
      if (folder !== null && item.folder !== folder) return false;
      if (filter === 'archived') return item.archived;
      if (item.archived) return false;
      return filter === 'unread' ? item.unread : true;
    })
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (b.brief.at ?? '').localeCompare(a.brief.at ?? '') ||
        a.brief.title.localeCompare(b.brief.title),
    );
}

/** How many artifacts each filter shows in `folder`. */
export function libraryCounts(
  items: readonly LibraryItem[],
  folder: string | null,
): Record<LibraryFilter, number> {
  const counts = { unread: 0, all: 0, archived: 0 };
  for (const item of items) {
    if (folder !== null && item.folder !== folder) continue;
    if (item.archived) counts.archived++;
    else {
      counts.all++;
      if (item.unread) counts.unread++;
    }
  }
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
