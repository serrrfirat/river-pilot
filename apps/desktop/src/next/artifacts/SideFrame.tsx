import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { isMac } from '../../keys';
import { setFolded, toggleFolded, useFolded } from '../data/panels';
import { Icon } from '../ui/icons';
import { MIN_WIDTH, setBesideWidth, useBesideWidth } from './beside';

/**
 * The side pane's frame, as wide as the user last dragged it. Its left edge drags, and takes
 * the arrow keys when focused; the width shows on the next frame and is kept once the drag ends.
 */
export function SideFrame({
  label,
  noun,
  onClose,
  children,
}: {
  label: string;
  /** What the pane holds, as its controls name it. */
  noun: 'artifact' | 'browser';
  onClose(): void;
  children: ReactNode;
}) {
  const width = useBesideWidth();
  const folded = useFolded('artifact');
  const frame = useRef<HTMLElement>(null);
  const most = () => Math.max(MIN_WIDTH, (frame.current?.parentElement?.clientWidth ?? 1200) - 360);
  const clamp = (value: number) => Math.min(most(), Math.max(MIN_WIDTH, value));
  // ⌘⌥B folds it away and back, as it does the classic app's record pane.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) return;
      if (event.code !== 'KeyB') return;
      event.preventDefault();
      toggleFolded('artifact');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Focus on the button that folded it, or on the strip that brought it back, follows to the
  // other: the one it was on is no longer there.
  const wasFolded = useRef(folded);
  useEffect(() => {
    if (wasFolded.current === folded) return;
    wasFolded.current = folded;
    const active = document.activeElement;
    const lost = !active || active === document.body || !!frame.current?.contains(active);
    if (lost)
      frame.current
        ?.querySelector<HTMLButtonElement>(folded ? '.art-unfold' : '[data-fold]')
        ?.focus({ preventScroll: true });
  }, [folded]);
  return (
    <aside
      ref={frame}
      className={`rec art-side${noun === 'browser' ? ' is-web' : ''}${folded ? ' is-folded' : ''}`}
      aria-label={label}
      style={{ '--art-w': `${width}px` } as CSSProperties}
    >
      {folded && (
        <div className="art-strip">
          <button
            className="art-unfold"
            type="button"
            aria-label={`Show ${label}`}
            aria-expanded={false}
            title={`Show the ${noun} (${isMac() ? '⌘⌥B' : 'Ctrl Alt B'})`}
            onClick={() => setFolded('artifact', false)}
          >
            <Icon name="panelRightOpen" size={16} />
            <span className="art-strip-t">{label}</span>
          </button>
          <button
            className="sq-btn"
            type="button"
            aria-label={`Close the ${noun}`}
            title="Close"
            onClick={onClose}
          >
            <Icon name="x" size={15} stroke={2} />
          </button>
        </div>
      )}
      <div
        className="art-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize the ${noun}`}
        aria-valuemin={MIN_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          const handle = event.currentTarget;
          handle.setPointerCapture(event.pointerId);
          const startX = event.clientX;
          const startWidth = frame.current?.getBoundingClientRect().width ?? width;
          const move = (next: PointerEvent) =>
            setBesideWidth(clamp(startWidth + startX - next.clientX));
          const end = (last: PointerEvent) => {
            setBesideWidth(clamp(startWidth + startX - last.clientX), true);
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
          };
          handle.addEventListener('pointermove', move);
          handle.addEventListener('pointerup', end);
          handle.addEventListener('pointercancel', end);
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 80 : 24;
          if (event.key === 'ArrowLeft') setBesideWidth(clamp(width + step), true);
          else if (event.key === 'ArrowRight') setBesideWidth(clamp(width - step), true);
          else return;
          event.preventDefault();
        }}
      />
      {children}
    </aside>
  );
}
