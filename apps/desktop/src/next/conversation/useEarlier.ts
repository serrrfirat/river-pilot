import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { DaemonCapabilities } from '../../hooks';
import { hostInvoke } from '../../provisional';
import type { Entry } from '../../rows';
import { withText, type TurnEntry } from '../../transcriptView';
import type { Item } from '../../types';

/** The daemon capability that answers `pull`, a turns read for any thread. */
const PULL = 'pull';
const NONE: Item[] = [];

interface TurnsPage {
  entries: Entry[];
  before?: number | null;
}

interface Read {
  threadId: string;
  items: Item[];
  /** The seq the next page ends before; null once there is none, or it can't be read. */
  next: number | null | undefined;
  /** The seq everything older than is read, back to `next`. */
  from: number;
}

/**
 * What was said in `threadId` before the items its transcript holds, to show until those load:
 * the host's `turns` rows, which hold each message and only count the steps between them. A page
 * of them is a few kilobytes and reaches back through hours of work, where a page of items is a
 * hundred steps with all they printed, megabytes over a link. Long messages come cut.
 *
 * `before` is the oldest item loaded: a seq, null when that is the first, undefined while none
 * is. `read` reads the page before those already read, calling `landing` as it lands.
 */
export function useEarlier(threadId: string, before: number | null | undefined) {
  const able = useContext(DaemonCapabilities).includes(PULL);
  const [held, setHeld] = useState<Read | null>(null);
  const reading = useRef<string | null>(null);
  // Which page was read last: a page landed but not yet shown is not asked for again.
  const asked = useRef<string | null>(null);
  const mine = held?.threadId === threadId ? held : null;
  // The transcript was read anew from a later point: what lies between was never read here, so
  // reading starts over from there. What was read stays on show.
  const current = mine && (before == null || before <= mine.from) ? mine : null;
  const next = current ? current.next : (before ?? undefined);
  const more = able && before !== null && next !== null;
  const read = useCallback(
    (landing: () => void) => {
      const page = `${threadId} ${current?.from ?? 'new'} ${next ?? 'latest'}`;
      if (!more || reading.current === threadId || asked.current === page) return;
      reading.current = threadId;
      asked.current = page;
      const land = (items: Item[], from: number, upTo: number | null) => {
        // The user went to another thread meanwhile, and that one is being read.
        if (reading.current !== threadId) return;
        reading.current = null;
        landing();
        setHeld({
          threadId,
          items: mine
            ? [...new Map([...mine.items, ...items].map((item) => [item.id, item])).values()].sort(
                (a, b) => a.seq! - b.seq!,
              )
            : items,
          from: current?.from ?? from,
          next: upTo,
        });
      };
      hostInvoke<TurnsPage | null>('pull', {
        call: 'turns',
        args: { threadId, ...(next === undefined ? {} : { before: next }) },
      }).then(
        (page) => {
          const items = said(threadId, page?.entries ?? []);
          const oldest = page?.before ?? null;
          land(
            items,
            next ?? newest(page?.entries ?? []),
            // A page that doesn't reach further back would be read for ever.
            oldest !== null && (next === undefined || oldest < next) ? oldest : null,
          );
        },
        // The items' own load says what is wrong; this only shows them sooner.
        () => land([], next ?? Infinity, null),
      );
    },
    [threadId, more, next, current, mine],
  );
  const items = useMemo(() => {
    if (!mine || before === null) return NONE;
    const older = mine.items.filter((item) => before === undefined || item.seq! < before);
    return older.length ? older : NONE;
  }, [mine, before]);
  return { items, more, read };
}

const entriesOf = ({ row }: Entry) =>
  (row as { body?: { entries?: TurnEntry[] } } | null)?.body?.entries ?? [];

/** The seq a page of the newest turns reaches, its steps counted. */
const newest = (entries: readonly Entry[]) =>
  Math.max(
    0,
    ...entries
      .flatMap(entriesOf)
      .map((entry) => (entry.kind === 'work' ? entry.through : (entry.seq ?? 0))),
  );

/** The messages in a page of turns, oldest first. What is still open shows from the thread. */
function said(threadId: string, entries: readonly Entry[]): Item[] {
  const items: Item[] = [];
  for (const entry of entries.flatMap(entriesOf)) {
    if (entry.kind === 'work' || entry.seq === undefined) continue;
    if (entry.state !== 'complete' && entry.state !== 'resolved') continue;
    const cut = (entry as { textBytes?: number }).textBytes !== undefined;
    const text = cut ? `${entry.text.trimEnd()}…` : entry.text;
    items.push({ ...entry, text, message: withText({ ...entry, text }), threadId });
  }
  return items.sort((a, b) => a.seq! - b.seq!);
}
