import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type { CommentAnchor } from '../../commentStore';
import { elementAnchor, elementTarget } from '../../elementAnchor';

export type ElementLocation = { id: string; anchor: CommentAnchor };

/** The preview stays mounted. Only this overlay can initiate a pick; iframe
 * messages can answer one request, never create a comment or send a reply. */
export function ElementPicker({
  revision,
  html,
  picking,
  location,
  onPick,
  onLocated,
  children,
}: {
  revision: number;
  html: string;
  picking: boolean;
  location?: ElementLocation;
  onPick(anchor: CommentAnchor): void;
  onLocated(found: boolean): void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const shield = useRef<HTMLButtonElement>(null);
  const pending = useRef<{ id: string; action: string; timer: number } | null>(null);
  const [hint, setHint] = useState('');
  const frame = () => root.current?.querySelector<HTMLIFrameElement>('iframe.html-preview');
  const cancel = () => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = null;
  };
  const send = (action: string, fields: object = {}) => {
    const target = frame()?.contentWindow;
    if (pending.current?.action === 'pick' && action !== 'clear') return;
    cancel();
    if (action !== 'hover' && action !== 'scroll' && action !== 'clear') {
      const id = crypto.randomUUID();
      const timer = window.setTimeout(() => {
        pending.current = null;
        if (action === 'locate') onLocated(false);
        else setHint('Try again once the page opens.');
      }, 2000);
      pending.current = { id, action, timer };
    }
    target?.postMessage(
      { type: 'river-pilot.element', action, id: pending.current?.id, ...fields },
      '*',
    );
  };
  const receive = useEffectEvent((event: MessageEvent) => {
    const request = pending.current;
    if (
      !request ||
      !event.source ||
      event.source !== frame()?.contentWindow ||
      event.origin !== 'null'
    )
      return;
    const data = event.data;
    if (data?.type !== 'river-pilot.elementResult' || data.id !== request.id) return;
    cancel();
    const anchor = elementAnchor(
      data.path,
      data.counts,
      revision,
      data.identity,
      request.action === 'pick' ? html : undefined,
      data.checksum,
    );
    if (request.action === 'locate') {
      onLocated(
        !!anchor &&
          anchor.exact === location?.anchor.exact &&
          anchor.suffix === location.anchor.suffix &&
          data.identity === elementTarget(location.anchor)?.identity,
      );
    } else if (picking) {
      if (!anchor) setHint('Choose an element inside the page.');
      else if (request.action === 'pick') {
        setHint('');
        onPick(anchor);
      } else setHint(elementTarget(anchor)?.label ?? '');
    }
  });
  const sync = useEffectEvent(() => {
    cancel();
    const target = elementTarget(location?.anchor);
    if (!picking && target?.revision === revision)
      send('locate', { path: target.path, counts: target.counts, identity: target.identity });
    else send('clear');
  });
  useLayoutEffect(() => {
    const container = root.current!;
    const loaded = (event: Event) => {
      if (event.target === frame()) sync();
    };
    const message = (event: MessageEvent) => receive(event);
    container.addEventListener('load', loaded, true);
    window.addEventListener('message', message);
    sync();
    if (picking) shield.current?.focus({ preventScroll: true });
    return () => {
      cancel();
      container.removeEventListener('load', loaded, true);
      window.removeEventListener('message', message);
    };
  }, [location, picking, revision]);

  const point = (event: MouseEvent) => {
    const box = frame()?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };
  return (
    <>
      {picking && (
        <div className="art-pick-hint" role="status">
          {hint || 'Click an element or press Tab. Up selects its container. Esc cancels.'}
        </div>
      )}
      <div className="art-frame" ref={root}>
        {children}
        {picking && (
          <button
            type="button"
            className="art-pick-shield"
            ref={shield}
            onFocus={() => setHint('')}
            aria-label="Pick an element. Tab to move, Up for its container, Enter to comment, Escape to cancel."
            onMouseMove={(event) => {
              setHint('');
              send('hover', point(event));
            }}
            onMouseLeave={() => {
              if (!pending.current && !hint) send('clear');
            }}
            onWheel={(event) =>
              send('scroll', { ...point(event), dx: event.deltaX, dy: event.deltaY })
            }
            onClick={(event) => send('pick', event.detail ? point(event) : {})}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setHint('');
              if (event.key === 'Tab' || event.key === 'ArrowUp') {
                event.preventDefault();
                send(event.key === 'Tab' ? 'step' : 'parent', { reverse: event.shiftKey });
              }
            }}
          />
        )}
      </div>
    </>
  );
}
