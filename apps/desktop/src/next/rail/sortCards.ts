import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';

/*
 * Moving the sidebar's project cards. A card lifts once its header is dragged a few pixels, follows
 * the pointer while the others make room, and lands where it is let go; Escape puts it back. The
 * list scrolls when the pointer nears its top or bottom. From the keyboard, ⌥↑ and ⌥↓ on a
 * card's name move it a place. The cards are moved by their styles while dragged, so a move
 * renders nothing until the drop.
 */

/** How far a press moves before it is a drag rather than a click. */
const LIFT_PX = 4;
/** How near the list's edge the pointer is when the list starts to scroll, and how fast at most. */
const EDGE_PX = 40;
const SCROLL_PX = 14;

interface Drag {
  key: string;
  pointer: number;
  startY: number;
  y: number;
  list: HTMLElement;
  lifted: boolean;
  /** Escape put it back; the release still must not open the project. */
  cancelled: boolean;
  cards: HTMLElement[];
  keys: string[];
  tops: number[];
  heights: number[];
  gap: number;
  scroll0: number;
  from: number;
  to: number;
  frame: number;
}

const reduced = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The cards of `list`, each marked with its project's key. */
const cardsOf = (list: HTMLElement) =>
  [...list.children].filter(
    (each): each is HTMLElement => each instanceof HTMLElement && !!each.dataset.project,
  );

/** The click that ends a drag opens nothing. */
function swallowClick() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
}

/** Draws a frame of the drag: the card at the pointer, the others aside, the list scrolled. */
function paint(state: Drag) {
  if (!state.lifted || state.cancelled) return;
  state.frame = 0;
  const { list, cards, tops, heights, from, gap } = state;
  // Near an edge, the list scrolls, and keeps scrolling while the pointer stays there.
  const box = list.getBoundingClientRect();
  const near =
    state.y < box.top + EDGE_PX
      ? -(box.top + EDGE_PX - state.y)
      : state.y > box.bottom - EDGE_PX
        ? state.y - (box.bottom - EDGE_PX)
        : 0;
  if (near) {
    const before = list.scrollTop;
    list.scrollTop += Math.sign(near) * Math.min(SCROLL_PX, Math.ceil(Math.abs(near) / 3));
    if (list.scrollTop !== before) state.frame = requestAnimationFrame(() => paint(state));
  }
  const dy = state.y - state.startY + (list.scrollTop - state.scroll0);
  const center = tops[from] + heights[from] / 2 + dy;
  let to = from;
  for (let index = 0; index < cards.length; index += 1) {
    const middle = tops[index] + heights[index] / 2;
    if (index < from && center < middle) to = Math.min(to, index);
    if (index > from && center > middle) to = Math.max(to, index);
  }
  state.to = to;
  const room = heights[from] + gap;
  cards.forEach((card, index) => {
    if (index === from) {
      card.style.transform = `translateY(${dy}px)`;
      return;
    }
    const shift = index < from && index >= to ? room : index > from && index <= to ? -room : 0;
    card.style.transform = shift ? `translateY(${shift}px)` : '';
  });
}

/** Every card back to its place in the list, unlifted. */
function settle(state: Drag) {
  if (state.frame) cancelAnimationFrame(state.frame);
  state.list.classList.remove('is-sorting');
  for (const card of state.cards) {
    card.classList.remove('is-lifted');
    card.style.transform = '';
  }
}

/** Lifts the card in hand, measuring the list as it stands. */
function lift(state: Drag) {
  const cards = cardsOf(state.list);
  const from = cards.findIndex((card) => card.dataset.project === state.key);
  if (from < 0) return false;
  const rects = cards.map((card) => card.getBoundingClientRect());
  state.cards = cards;
  state.keys = cards.map((card) => card.dataset.project!);
  state.tops = rects.map((rect) => rect.top);
  state.heights = rects.map((rect) => rect.height);
  state.gap = rects.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 0;
  state.scroll0 = state.list.scrollTop;
  state.from = from;
  state.to = from;
  state.lifted = true;
  state.list.classList.add('is-sorting');
  cards[from].classList.add('is-lifted');
  window.getSelection()?.removeAllRanges();
  return true;
}

export function useCardSort(
  list: RefObject<HTMLElement | null>,
  keys: readonly string[],
  names: ReadonlyMap<string, string>,
  move: (shown: readonly string[], key: string, to: number) => void,
) {
  const drag = useRef<Drag | null>(null);
  const detach = useRef<() => void>(() => {});
  // Said aloud after each move: where the card went.
  const [said, setSaid] = useState('');
  const announce = useCallback(
    (key: string, to: number, of: number) =>
      setSaid(`${names.get(key) ?? 'Project'} moved to ${to + 1} of ${of}.`),
    [names],
  );

  const end = useCallback(() => {
    detach.current();
    detach.current = () => {};
    drag.current = null;
  }, []);

  /** The card lands at its new place: it slides there from where it was let go. */
  const land = useCallback(
    (state: Drag) => {
      const card = state.cards[state.from];
      const top = card.getBoundingClientRect().top;
      settle(state);
      if (state.to !== state.from) {
        move(state.keys, state.key, state.to);
        announce(state.key, state.to, state.keys.length);
      }
      if (reduced()) return;
      requestAnimationFrame(() => {
        const moved = cardsOf(state.list).find((each) => each.dataset.project === state.key);
        if (!moved) return;
        const offset = top - moved.getBoundingClientRect().top;
        if (Math.abs(offset) < 1) return;
        moved.style.transition = 'none';
        moved.style.transform = `translateY(${offset}px)`;
        void moved.offsetHeight;
        moved.style.transition = '';
        moved.classList.add('is-landing');
        moved.style.transform = '';
        moved.addEventListener('transitionend', () => moved.classList.remove('is-landing'), {
          once: true,
        });
      });
    },
    [announce, move],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>, key: string) => {
      const host = list.current;
      if (!host || event.button !== 0 || !event.isPrimary || event.pointerType === 'touch') return;
      // Folding and a new thread are the header's own buttons, not handles.
      if ((event.target as HTMLElement).closest('.tg-c, .tg-add')) return;
      detach.current();
      const state: Drag = {
        key,
        pointer: event.pointerId,
        startY: event.clientY,
        y: event.clientY,
        list: host,
        lifted: false,
        cancelled: false,
        cards: [],
        keys: [],
        tops: [],
        heights: [],
        gap: 0,
        scroll0: 0,
        from: 0,
        to: 0,
        frame: 0,
      };
      drag.current = state;
      const onMove = (moved: globalThis.PointerEvent) => {
        if (moved.pointerId !== state.pointer || state.cancelled) return;
        state.y = moved.clientY;
        if (!state.lifted) {
          if (Math.abs(state.y - state.startY) < LIFT_PX) return;
          if (!lift(state)) return end();
        }
        moved.preventDefault();
        if (!state.frame) state.frame = requestAnimationFrame(() => paint(state));
      };
      const onUp = (up: globalThis.PointerEvent) => {
        if (up.pointerId !== state.pointer) return;
        if (state.lifted) {
          swallowClick();
          if (!state.cancelled) land(state);
        }
        end();
      };
      // The browser took the gesture, or the window lost the pointer: the card goes back.
      const onCancel = () => {
        if (state.lifted) settle(state);
        end();
      };
      const onKey = (pressed: globalThis.KeyboardEvent) => {
        if (pressed.key !== 'Escape' || !state.lifted || state.cancelled) return;
        pressed.preventDefault();
        pressed.stopPropagation();
        state.cancelled = true;
        settle(state);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKey, true);
      detach.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKey, true);
      };
    },
    [end, land, list],
  );

  /** ⌥↑ and ⌥↓ move the card a place; focus stays on its name. */
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, key: string) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const from = keys.indexOf(key);
      const to = from + (event.key === 'ArrowUp' ? -1 : 1);
      if (from < 0 || to < 0 || to >= keys.length) return;
      move(keys, key, to);
      announce(key, to, keys.length);
      requestAnimationFrame(() => {
        const host = list.current;
        const card = host && cardsOf(host).find((each) => each.dataset.project === key);
        card?.querySelector<HTMLElement>('.tg-n')?.focus();
      });
    },
    [announce, keys, list, move],
  );

  // A drag under way when the sidebar goes ends with it.
  useEffect(
    () => () => {
      if (drag.current?.lifted) settle(drag.current);
      detach.current();
    },
    [],
  );

  return { onPointerDown, onKeyDown, said };
}
