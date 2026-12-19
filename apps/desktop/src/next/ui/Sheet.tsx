import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons';

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A sheet over the main panel, as the board draws them: a scrim, then a card
 * in the middle that keeps focus while it is open. `close` is left out while
 * the sheet is held (a deletion under way), so neither Escape nor the scrim
 * closes it. Focus goes to the element marked `data-first`, else the first
 * control, and back where it was when the sheet goes.
 */
export function Sheet({
  title,
  about,
  role = 'dialog',
  className = '',
  close,
  closeButton = true,
  children,
}: {
  title: ReactNode;
  about?: ReactNode;
  /** `alertdialog` for a sheet that asks before something can't be undone. */
  role?: 'dialog' | 'alertdialog';
  className?: string;
  close?: () => void;
  /** The × at the top right; an alertdialog answers with its own buttons. */
  closeButton?: boolean;
  children: ReactNode;
}) {
  const card = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const aboutId = useId();
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useLayoutEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = card.current!;
    const first =
      element.querySelector<HTMLElement>('[data-first]:not(:disabled)') ??
      element.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? element).focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        latest.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const element = card.current;
      if (!element) return;
      const stops = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!stops.length) return;
      const [head, tail] = [stops[0], stops[stops.length - 1]];
      const at = document.activeElement;
      if (!element.contains(at)) {
        event.preventDefault();
        head.focus();
      } else if (event.shiftKey && at === head) {
        event.preventDefault();
        tail.focus();
      } else if (!event.shiftKey && at === tail) {
        event.preventDefault();
        head.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const sheet = (
    <>
      <div className="scrim" onPointerDown={() => latest.current?.()} />
      <div
        ref={card}
        className={`sheet${className ? ` ${className}` : ''}`}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={about ? aboutId : undefined}
        tabIndex={-1}
      >
        <header className="sh-h">
          <div>
            <h2 id={titleId}>{title}</h2>
            {about && <p id={aboutId}>{about}</p>}
          </div>
          {closeButton && (
            <button
              className="sq-btn"
              type="button"
              aria-label="Close"
              disabled={!close}
              onClick={() => close?.()}
            >
              <Icon name="x" size={16} stroke={2} />
            </button>
          )}
        </header>
        {children}
      </div>
    </>
  );
  // Over the main panel, as the board places them; the page itself in a test.
  const host = document.querySelector('.rp .panel') ?? document.body;
  return createPortal(sheet, host);
}
