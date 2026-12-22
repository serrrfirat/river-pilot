import {
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { listen } from '@tauri-apps/api/event';
import { act, backend } from './api';
import {
  children,
  indentPlace,
  outdentPlace,
  outlineKey,
  place,
  rows,
  slot,
  type Place,
} from './dailyOutline';
import { DailyWriter, unsavedDaily } from './dailyWriter';
import { KeyConfig, imeKey } from './keys';
import { fetchWhenSubscribed } from './subscribed';
import type { DailyBlock, DailyDay, DailyOp } from './types';

/** Where the caret goes when a block starts editing. */
export type Caret = number | 'end';

/**
 * A day of Daily as an outline the user edits in place: the day shown and
 * its blocks, kept current by `river-pilot-daily`, and every change the
 * outline makes, sent in order through a `DailyWriter` so typing never waits
 * on the daemon and nothing typed is lost to a conflict. Both apps' Daily
 * views draw from it.
 */
export function useDaily(fail: (error: unknown) => void) {
  const keys = useContext(KeyConfig);
  const [date, setDate] = useState<string>();
  const [day, setDay] = useState<DailyDay>();
  const [blocks, setBlocks] = useState<DailyBlock[]>([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ id: string; caret: Caret; request: number }>();
  const [highlight, setHighlight] = useState<string>();
  const [page, setPage] = useState<string>();
  const [failure, setFailure] = useState<{ error: unknown }>();
  /** Typed text that could not be saved anywhere, until retried or discarded. */
  const unsaved = useSyncExternalStore(unsavedDaily.subscribe, unsavedDaily.get);
  useEffect(() => {
    if (failure) fail(failure.error);
  }, [failure, fail]);
  // Reads apply only while no write is pending, so a reload never takes
  // back what the user just typed; a skipped reload runs once writes finish.
  const [{ writer, load, target }] = useState(() => {
    const target = {
      date: undefined as string | undefined,
      stale: false,
      /** The day last read, where rescued text goes. */
      shown: '',
      /** The daemon refused to mark a day seen, so the view stops asking. */
      refused: false,
    };
    // After a rejected write: show the fresh day with what the user typed on
    // top of it, and let the writer retry at the fresh revisions.
    const recover = (data: DailyDay) => {
      const { drafts, inserts } = writer;
      target.shown = data.date;
      setDay(data);
      setBlocks((current) => {
        const known = new Set(data.blocks.map((block) => block.id));
        return [
          ...data.blocks.map((block) =>
            drafts.has(block.id) ? { ...block, text: drafts.get(block.id)! } : block,
          ),
          ...current.filter((block) => inserts.has(block.id) && !known.has(block.id)),
        ];
      });
      setError('');
      writer.resume(data.blocks);
    };
    const load = (date?: string) => {
      target.date = date;
      void backend<DailyDay>('daily', date ? { date } : {}).then(
        (data) => {
          if (target.date !== date) return;
          if (writer.stalled) {
            recover(data);
            return;
          }
          if (writer.busy) {
            target.stale = true;
            return;
          }
          writer.known(data.blocks);
          target.shown = data.date;
          setDay(data);
          setBlocks(data.blocks);
          setError('');
        },
        (error: unknown) => {
          setError(`Could not load Daily: ${String(error)}`);
          // Writes wait on a fresh read; keep trying until one succeeds.
          if (writer.stalled) setTimeout(() => load(target.date), 3000);
        },
      );
    };
    const writer = new DailyWriter(
      (op) => act({ action: 'daily', op }),
      // A rejected write: show it and reread the day; `load` recovers.
      (error) => {
        setFailure({ error });
        load(target.date);
      },
      () => {
        if (!target.stale) return;
        target.stale = false;
        load(target.date);
      },
      // Text whose item is gone or keeps being rejected becomes a new item
      // at the top of the day, so nothing typed is lost.
      (text) => ({ op: 'insert', date: target.shown, id: crypto.randomUUID(), text }),
      unsavedDaily.add,
    );
    return { writer, load, target };
  });

  useEffect(() => {
    let active = true;
    const stop = listen('river-pilot-daily', () => load(target.date));
    // The session with the core came back: whatever changed meanwhile is
    // unknown, and a load that failed while disconnected gets its retry.
    const resync = listen('river-pilot-resync', () => load(target.date));
    fetchWhenSubscribed(
      [stop, resync],
      () => load(date),
      () => active,
    );
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
      void resync.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [date, load, target]);

  const send = (op: DailyOp) => writer.op(op);
  const shown = day && (date === undefined || day.date === date) ? day : undefined;
  const outline = rows(blocks);
  const unread = !shown
    ? 0
    : shown.unread -
      shown.blocks.filter(
        (block) => block.unread && !blocks.find((item) => item.id === block.id)?.unread,
      ).length;
  const go = (target: string) => {
    setEditing(undefined);
    setHighlight(undefined);
    setDate(target === shown?.today ? undefined : target);
  };
  const edit = (id: string, caret: Caret) =>
    setEditing((current) => ({ id, caret, request: (current?.request ?? 0) + 1 }));
  const seen = (block: DailyBlock) => {
    if (!block.unread) return;
    setBlocks((blocks) =>
      blocks.map((item) => (item.id === block.id ? { ...item, unread: false } : item)),
    );
    send({ op: 'seen', block: block.id });
  };
  /** The user has the whole day in front of them: every item and subpage on it is seen. */
  const seenDay = () => {
    if (!shown || target.refused) return;
    const on = shown.date;
    const read = <T extends { unread?: boolean }>(items: T[]) =>
      items.map((item) => (item.unread ? { ...item, unread: false } : item));
    const news = [...shown.blocks, ...shown.pages].filter((item) => item.unread).length;
    setDay({
      ...shown,
      blocks: read(shown.blocks),
      pages: read(shown.pages),
      unread: Math.max(0, shown.unread - news),
      unreadDates: shown.unreadDates.filter((item) => item !== on),
    });
    setBlocks(read);
    void act({ action: 'daily', op: { op: 'seen', date: on } }).catch((error: unknown) => {
      target.refused = true;
      setFailure({ error });
    });
  };
  const update = (id: string, patch: Partial<DailyBlock>) =>
    setBlocks((blocks) => blocks.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  const insert = (target: Place, text = '') => {
    // Only the shown day's rows insert, so a day is always shown here.
    const on = shown?.date ?? '';
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const block: DailyBlock = {
      id,
      date: on,
      parent: target.under,
      position: slot(blocks, id, target),
      text,
      author: 'user',
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    setBlocks((blocks) => [...blocks, block]);
    send({
      op: 'insert',
      date: on,
      id,
      under: target.under,
      after: target.after,
      text,
    });
    return id;
  };
  const move = (id: string, target: Place | undefined) => {
    if (!target) return;
    setBlocks((blocks) => place(blocks, id, target));
    send({ op: 'move', block: id, under: target.under, after: target.after });
  };
  const check = (block: DailyBlock, checked: boolean) => {
    update(block.id, { checked, unread: false });
    send({ op: 'check', block: block.id, checked });
  };
  const typed = (block: DailyBlock, text: string) => {
    update(block.id, { text });
    writer.edit(block.id, text);
  };
  const keyed = (
    block: DailyBlock,
    index: number,
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (imeKey(event.nativeEvent)) return;
    const area = event.currentTarget;
    const nested = !!block.parent;
    const action = outlineKey(
      event.nativeEvent,
      {
        start: area.selectionStart,
        end: area.selectionEnd,
        length: area.value.length,
        nested,
      },
      keys,
    );
    if (!action) return;
    event.preventDefault();
    const text = area.value;
    switch (action) {
      case 'split': {
        if (!text && nested) {
          move(block.id, outdentPlace(blocks, block.id));
          return;
        }
        const before = text.slice(0, area.selectionStart);
        const after = text.slice(area.selectionEnd);
        if (after || before !== text) typed(block, before);
        const target: Place = children(blocks, block.id).length
          ? { under: block.id }
          : { under: block.parent, after: block.id };
        edit(insert(target, after), 0);
        return;
      }
      case 'toggle':
        check(block, !block.checked);
        return;
      case 'indent': {
        const target = indentPlace(blocks, block.id);
        move(block.id, target);
        edit(block.id, area.selectionStart);
        return;
      }
      case 'outdent': {
        const target = outdentPlace(blocks, block.id);
        move(block.id, target);
        edit(block.id, area.selectionStart);
        return;
      }
      case 'remove': {
        if (children(blocks, block.id).length) return;
        const previous = outline[index - 1]?.block;
        setBlocks((blocks) => blocks.filter((item) => item.id !== block.id));
        send({ op: 'delete', block: block.id });
        if (previous) edit(previous.id, 'end');
        else setEditing(undefined);
        return;
      }
      case 'previous': {
        const previous = outline[index - 1]?.block;
        if (previous) edit(previous.id, 'end');
        return;
      }
      case 'next': {
        const next = outline[index + 1]?.block;
        if (next) edit(next.id, 0);
        return;
      }
      case 'leave':
        setEditing(undefined);
        area.blur();
        return;
    }
  };
  const remove = (block: DailyBlock) => {
    const doomed = new Set([block.id]);
    for (const row of outline)
      if (row.block.parent && doomed.has(row.block.parent)) doomed.add(row.block.id);
    setBlocks((blocks) => blocks.filter((item) => !doomed.has(item.id)));
    send({ op: 'delete', block: block.id });
  };
  const addPage = (block: DailyBlock) =>
    void act<{ id: string }>({
      action: 'daily',
      op: { op: 'create_page', block: block.id, title: block.text.trim() || 'Untitled' },
    }).then((created) => setPage(created.id), fail);
  const firstUnread =
    shown?.unreadDates.find((item) => item !== shown.date) ?? shown?.unreadDates[0];

  return {
    /** The day asked for; `undefined` is today. */
    date,
    setDate,
    /** The day on screen, once read. */
    shown,
    blocks,
    error,
    editing,
    setEditing,
    highlight,
    setHighlight,
    /** Reads the day again, as after a failed read. */
    reload: () => load(target.date),
    /** The subpage open, if one is. */
    page,
    setPage,
    unsaved,
    writer,
    outline,
    unread,
    firstUnread,
    go,
    edit,
    seen,
    seenDay,
    insert,
    move,
    check,
    typed,
    keyed,
    remove,
    addPage,
  };
}
