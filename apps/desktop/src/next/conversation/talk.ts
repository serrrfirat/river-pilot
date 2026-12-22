import type { Item } from '../../types';
import type { WorkRun } from '../../WorkBlock';

/**
 * What threads say to each other, kept out of the user's conversation: a worker's report to the
 * Chief, the Chief's answer to it, and what the Chief notes while it reads them. Each stretch of
 * it folds into one quiet line, which opens to show it as it was.
 */
export interface TalkRun {
  kind: 'talk';
  id: string;
  /** The messages and the work between them, in order. */
  entries: (Item | WorkRun)[];
}

/** Who a conversation belongs to: the Chief and captains run other threads; a worker does the work. */
export type Listener = 'chief' | 'captain' | 'worker';

/** The threads one answers to: whatever passed with them is its own conversation. */
export type Callers = ReadonlySet<string>;

/**
 * Whether `item` passed between threads rather than between the thread and the user. The Chief's
 * conversation keeps only what was said with the user. A captain's keeps that and what passed
 * with its `callers`, the threads it answers to (the Chief, and the one it reports to): its
 * orders, the notes they relay from the user, and its reports back. Without those a captain the
 * Chief started has next to nothing of its own to show. A worker's keeps the same, and every
 * request it was given with its answer, which are its work. Reports from threads under it, and
 * what it hears from watching them, fold.
 */
export function isTalk(item: Item, listener: Listener, callers?: Callers): boolean {
  const other = item.from ?? item.to;
  const withCaller = listener !== 'chief' && !!other && !!callers?.has(other);
  if (item.kind === 'peer') return !withCaller || item.peer?.kind === 'watch';
  if (listener === 'worker') return false;
  if (item.kind === 'user') return !!item.scheduled || (!!item.from && !withCaller);
  if (item.kind === 'assistant')
    return !item.notification && (item.display === 'background' || (!!item.to && !withCaller));
  return false;
}

/**
 * Folds each stretch of talk between threads into one entry, with the work done among it. Work
 * at a stretch's end stays outside when an answer to the user follows it, so it shows with that
 * answer, and when it is still under way, so the line under it can say what it does.
 */
export function foldTalk(
  entries: readonly (Item | WorkRun)[],
  listener: Listener,
  callers?: Callers,
): (Item | WorkRun | TalkRun)[] {
  const out: (Item | WorkRun | TalkRun)[] = [];
  let run: TalkRun | null = null;
  const close = (next: Item | WorkRun | undefined) => {
    if (!run) return;
    const tail: WorkRun[] = [];
    const last = () => run!.entries.at(-1);
    const answered = next?.kind === 'assistant';
    while (last()?.kind === 'work') {
      const work = last() as WorkRun;
      if (!(answered || (!next && work.continuing))) break;
      tail.unshift(run.entries.pop() as WorkRun);
    }
    out.push(run, ...tail);
    run = null;
  };
  for (const entry of entries) {
    if (entry.kind === 'work') {
      if (run) run.entries.push(entry);
      else out.push(entry);
      continue;
    }
    const item = entry as Item;
    if (isTalk(item, listener, callers)) {
      if (run) run.entries.push(item);
      else run = { kind: 'talk', id: `talk-${item.id}`, entries: [item] };
      continue;
    }
    close(item);
    out.push(item);
  }
  close(undefined);
  return out;
}

/** The threads a stretch of talk was with, in the order they first spoke. */
export function talkThreads(run: TalkRun): string[] {
  const seen: string[] = [];
  for (const entry of run.entries) {
    if (entry.kind === 'work') continue;
    const other = (entry as Item).to ?? (entry as Item).from;
    if (other && !seen.includes(other)) seen.push(other);
  }
  return seen;
}

/** The messages in a stretch, its work left out. */
export function talkItems(run: TalkRun): Item[] {
  return run.entries.filter((entry): entry is Item => entry.kind !== 'work');
}

/**
 * A stretch of talk in a few words: who it was with, and whether this thread spoke too. Names
 * longer than a few would only be cut off, so past one thread it counts them.
 */
export function talkWords(run: TalkRun, names: Record<string, string>): string {
  const threads = talkThreads(run);
  const items = talkItems(run);
  const replied = items.some((item) => item.kind === 'assistant' && item.to);
  const only = threads.length === 1 ? (names[threads[0]] ?? 'another thread') : undefined;
  if (!threads.length) return 'Worked on its own';
  const who = only ?? `${threads.length} threads`;
  return replied ? `Talked with ${who}` : `Heard from ${who}`;
}
