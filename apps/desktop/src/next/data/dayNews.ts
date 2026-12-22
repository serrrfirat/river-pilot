import { useEffect, useEffectEvent, useLayoutEffect, useState } from 'react';
import type { useDaily } from '../../useDaily';

/** Whether the window is in view, and how many times it has come into view. */
function useLook(): { visible: boolean; count: number } {
  const [look, setLook] = useState(() => ({
    visible: document.visibilityState === 'visible',
    count: 0,
  }));
  useEffect(() => {
    const change = () => {
      const visible = document.visibilityState === 'visible';
      setLook((last) =>
        last.visible === visible ? last : { visible, count: last.count + (visible ? 1 : 0) },
      );
    };
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  return look;
}

/**
 * What is new on the day in view. Having the day in front of you is what reads it, so its count
 * clears in the frame the day shows. The items that were new keep their dots until you look away:
 * open another day, leave Daily, or put the window out of view.
 */
export function useDayNews(daily: ReturnType<typeof useDaily>) {
  const { shown, page } = daily;
  const { visible, count } = useLook();
  const look = `${shown?.date} ${count}`;
  const [news, setNews] = useState<{ look: string; ids: ReadonlySet<string> }>({
    look,
    ids: new Set(),
  });
  const unread =
    shown && visible && !page
      ? [...shown.blocks, ...shown.pages].flatMap((each) => (each.unread ? [each.id] : []))
      : [];
  // A new look starts with nothing, also when it comes back to the same day.
  const kept = news.look === look ? news.ids : new Set<string>();
  if (news.look !== look || unread.some((id) => !kept.has(id)))
    setNews({ look, ids: new Set([...kept, ...unread]) });
  // Before paint, so the count never flashes for a day that is already open.
  const seenDay = useEffectEvent(() => {
    if (unread.length) daily.seenDay();
  });
  useLayoutEffect(() => seenDay(), [shown, visible, page]);
  return {
    has: (id: string) => news.ids.has(id),
    /** You opened, edited, or ticked it. */
    drop: (id: string) =>
      setNews((last) =>
        last.ids.has(id)
          ? { ...last, ids: new Set([...last.ids].filter((each) => each !== id)) }
          : last,
      ),
  };
}
