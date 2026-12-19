import type { Item } from '../../types';

/** Where Retry or an edit branches from: the message asked again, and the item before it. */
export interface BranchPoint {
  question: Item;
  /** The item before the question; `undefined` when the question opens the thread. */
  before: string | undefined;
}

/**
 * For each answer, the message of the user's it answers; for each such message, itself. With
 * `more` earlier history unloaded, the first loaded message has none, since the item before it
 * is unknown and a branch from it would lose that history.
 */
export function branchPoints(items: readonly Item[], more: boolean): Map<string, BranchPoint> {
  const points = new Map<string, BranchPoint>();
  let previous: string | undefined;
  let asked: BranchPoint | undefined;
  for (const item of items) {
    if (isAsk(item)) {
      asked = previous || !more ? { question: item, before: previous } : undefined;
      if (asked) points.set(item.id, asked);
    } else if (item.kind === 'assistant' && asked) points.set(item.id, asked);
    previous = item.id;
  }
  return points;
}

/** A message the user wrote to the thread: not an answer, a notice or another thread's. */
const isAsk = (item: Item) =>
  item.kind === 'user' && !item.from && (!item.message || item.message.type === 'text');
