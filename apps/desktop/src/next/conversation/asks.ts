import type { Item } from '../../types';
import type { WorkRun } from '../../WorkBlock';
import type { TalkRun } from './talk';

type Entry = Item | WorkRun | TalkRun;

/**
 * Moves each question and approval to the end of its turn. A model often asks before it has
 * finished saying why, so the card would land above the answer it rests on and the user would
 * read down, then scroll back up to choose. A turn ends at the user's next message or the next
 * stretch of talk between threads; cards keep their order among themselves.
 */
export function asksLast<T extends Entry>(entries: readonly T[]): T[] {
  if (!entries.some(isAsk)) return entries as T[];
  const out: T[] = [];
  let held: T[] = [];
  for (const entry of entries) {
    if (isAsk(entry)) {
      held.push(entry);
      continue;
    }
    if (entry.kind === 'user' || entry.kind === 'talk') {
      out.push(...held);
      held = [];
    }
    out.push(entry);
  }
  out.push(...held);
  return out;
}

function isAsk(entry: Entry): boolean {
  return entry.kind === 'question' || entry.kind === 'approval';
}
