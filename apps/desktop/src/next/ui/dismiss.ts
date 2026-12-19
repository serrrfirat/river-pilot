import { useEffect, type RefObject } from 'react';

/**
 * Closes a menu or a card when the user presses outside `inside`, or
 * Escape anywhere. Escape stops there, so it does not also close what is
 * under the menu.
 */
export function useDismiss(
  inside: RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (inside.current && !inside.current.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [inside, open, close]);
}
