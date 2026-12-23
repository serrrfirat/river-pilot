import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ExternalBrowserIcon } from '../../LinkHoverBar';
import { copyLinkPath, copyLinkUrl, openLinkDefaultBrowser } from '../../linkActions';
import { formatWebDestination } from '../../linkClassifier';
import { placeAbove } from '../../placement';
import { pullRequestUrl } from '../../prPreviews';
import { report } from '../../report';
import { THREAD_TOOLTIP_DELAY_MS } from '../../ThreadTooltip';
import type { Item, Thread } from '../../types';
import { useTranscript } from '../../useTranscript';
import { readLinksAhead, useLinkPreview, type LinkPreview } from '../data/linkPreviews';
import { markdownPath, openingOf, useMarkdownFile } from '../data/markdownFiles';
import { isWorking, projectOfThread, shapeOf, titleOf, type Project } from '../data/model';
import { leadOf } from '../data/prRundown';
import { openSettings } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { liveWords, saidOf } from '../pages/ProjectUpdates';
import { Icon } from './icons';
import { Shape } from './Shape';
import { ago, whenOf } from './time';

const NO_ITEMS: Item[] = [];
const CARD = 'link-card';
/** What gets a card. A pull request has its own (`PrLink`), which `PrSummary` adds to. */
const LINKS =
  'a[data-link-external-url], button.message-reference[data-link-kind="thread"], a.file-reference';

/** The link at `target` that has a card: of the files, only Markdown ones do. */
function linkAt(target: Element): HTMLElement | null {
  const link = target.closest<HTMLElement>(LINKS);
  if (link?.matches('.file-reference') && !markdownPath(link.getAttribute('href'))) return null;
  return link;
}

interface Pointed {
  anchor: HTMLElement;
  /** Which of the lines a wrapped link runs over the pointer is on. */
  line: number;
}

function lineAt(anchor: HTMLElement, y?: number): number {
  if (y === undefined) return 0;
  const rects = [...anchor.getClientRects()];
  return Math.max(
    0,
    rects.findIndex((rect) => y >= rect.top - 2 && y <= rect.bottom + 2),
  );
}

/**
 * The card of the link the pointer rests on, anywhere in the app: what a Basecamp card, an issue,
 * a page or a thread is, without opening it. One for the window, listening on the document, so
 * an answer's links cost nothing until one is pointed at.
 */
export function LinkCards({ projects }: { projects: readonly Project[] }) {
  const card = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Pointed>();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The link pointed at, whose card is on its way or shown. */
    let over: HTMLElement | undefined;
    let open = false;
    let answer: Element | null = null;
    /** The link's own tooltip, held back while its card says more. */
    let title: string | null = null;

    const release = () => {
      if (over && title !== null && !over.hasAttribute('title')) over.title = title;
      title = null;
      over = undefined;
    };
    const hide = () => {
      clearTimeout(timer);
      timer = undefined;
      release();
      if (open) setShown(undefined);
      open = false;
    };
    const show = (anchor: HTMLElement, y?: number) => {
      clearTimeout(timer);
      timer = undefined;
      if (anchor === over && open) return;
      release();
      over = anchor;
      title = anchor.getAttribute('title');
      anchor.removeAttribute('title');
      const place = () => {
        timer = undefined;
        if (!anchor.isConnected) return hide();
        open = true;
        setShown({ anchor, line: lineAt(anchor, y) });
      };
      // From one link to the next, the card moves at once.
      if (open) place();
      else timer = setTimeout(place, THREAD_TOOLTIP_DELAY_MS);
    };
    // The card outlasts the pointer briefly, so the pointer can cross onto it.
    const leave = () => {
      if (!over) return;
      if (!open) return hide();
      timer ??= setTimeout(hide, THREAD_TOOLTIP_DELAY_MS);
    };

    const onOver = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(`.${CARD}`)) {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      const body = target.closest('.md-body, .me-t');
      if (body && body !== answer) {
        const urls = [...body.querySelectorAll<HTMLAnchorElement>('a[href]')].flatMap((link) => {
          const url = link.dataset.linkExternalUrl ?? pullRequestUrl(link.getAttribute('href')!);
          return url ? [url] : [];
        });
        if (urls.length) readLinksAhead(urls);
      }
      answer = body;
      const link = linkAt(target);
      if (link) show(link, event.clientY);
      else leave();
    };
    const onOut = (event: MouseEvent) => {
      if (!event.relatedTarget) leave();
    };
    const onFocus = (event: FocusEvent) => {
      const link = event.target instanceof Element ? linkAt(event.target) : null;
      if (link?.matches(':focus-visible')) show(link);
    };
    const onBlur = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Element && next.closest(`.${CARD}`)) return;
      if (event.target === over || card.current?.contains(event.target as Node)) leave();
    };
    const onPress = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(`.${CARD}`)) return;
      hide();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !over) return;
      // Only the card closes, not what is under it.
      if (open) event.stopPropagation();
      hide();
    };
    document.addEventListener('mouseover', onOver);
    document.addEventListener('mouseout', onOut);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    window.addEventListener('pointerdown', onPress, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hide);
    window.addEventListener(CLOSE, hide);
    return () => {
      hide();
      document.removeEventListener('mouseover', onOver);
      document.removeEventListener('mouseout', onOut);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      window.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', hide);
      window.removeEventListener(CLOSE, hide);
    };
  }, []);

  if (!shown) return null;
  const { linkExternalUrl: url, linkId: thread, linkThread: threadId } = shown.anchor.dataset;
  const href = shown.anchor.getAttribute('href');
  const file = url ? undefined : markdownPath(href);
  return (
    <Card key={url ?? thread ?? href} card={card} pointed={shown}>
      {file ? (
        <FileBody path={file} threadId={threadId} />
      ) : url ? (
        <LinkBody url={url} words={shown.anchor.textContent ?? ''} threadId={threadId} />
      ) : (
        <ThreadBody id={thread!} projects={projects} />
      )}
    </Card>
  );
}

const CLOSE = 'river-pilot-link-card-close';
const close = () => window.dispatchEvent(new Event(CLOSE));

function Card({
  card,
  pointed,
  children,
}: {
  card: RefObject<HTMLDivElement | null>;
  pointed: Pointed;
  children: React.ReactNode;
}) {
  useLayoutEffect(() => {
    const element = card.current!;
    element.showPopover?.();
    const place = () => {
      const { anchor, line } = pointed;
      // The link went with its answer: so does its card.
      if (!anchor.isConnected) return close();
      placeAbove(element, anchor.getClientRects()[line] ?? anchor.getBoundingClientRect());
    };
    place();
    // It grows as what it tells arrives, and follows its link as the chat scrolls.
    const grown = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    grown?.observe(element);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      grown?.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [card, pointed]);
  return (
    <div ref={card} className={`thread-tooltip ${CARD}`} popover="manual" role="tooltip">
      {children}
    </div>
  );
}

function LinkBody({ url, words, threadId }: { url: string; words: string; threadId?: string }) {
  const preview = useLinkPreview(url);
  const site = new URL(url).hostname.replace(/^www\./, '');
  const ready = preview?.state === 'ready';
  const lead = useMemo(() => leadOf(preview?.body ?? ''), [preview?.body]);
  const place = ready ? [preview.source ?? site, preview.place] : [preview?.source ?? site];
  return (
    <>
      <div className="lc-head">
        {preview?.icon ? (
          <svg className="lc-logo" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d={preview.icon} />
          </svg>
        ) : (
          <Icon name="globe" size={13} />
        )}
        <span className="lc-place">{place.filter(Boolean).join(' · ')}</span>
        <span className="pr-preview-actions">
          <CopyAction copy={() => copyLinkUrl(url, null)} what="link" threadId={threadId} />
          <button
            type="button"
            className="link-hover-action"
            aria-label="Open in default browser"
            title="Open in default browser"
            onClick={() => {
              close();
              void openLinkDefaultBrowser(url).catch((error) => void report(error, threadId));
            }}
          >
            <ExternalBrowserIcon />
          </button>
        </span>
      </div>
      {!preview ? (
        <>
          <strong>{words.trim() || formatWebDestination(url)}</strong>
          <Waiting />
        </>
      ) : ready ? (
        preview.document ? (
          <Opening text={preview.body ?? ''} name={nameOf(url)} />
        ) : (
          <>
            <strong>{preview.title}</strong>
            <Standing preview={preview} />
            {lead && <p className="lc-lead">{lead}</p>}
            <Foot preview={preview} />
          </>
        )
      ) : (
        <>
          <span className="lc-address">{formatWebDestination(url, 200)}</span>
          <Unread preview={preview} />
        </>
      )}
    </>
  );
}

/** Where it stands and whose it is, in one line. */
function Standing({ preview }: { preview: LinkPreview }) {
  const { status, kind, label, people = [], by } = preview;
  const whose = people.length
    ? `${people.slice(0, 2).join(', ')}${people.length > 2 ? ` +${people.length - 2}` : ''}`
    : by && `by ${by}`;
  const what = [label, kind].filter(Boolean).join(' ');
  if (!status && !what && !whose) return null;
  return (
    <div className="lc-standing">
      {status && <span className="lc-status">{status}</span>}
      {what && <span>{what}</span>}
      {whose && <span>{whose}</span>}
    </div>
  );
}

function Foot({ preview }: { preview: LinkPreview }) {
  const { cards, comments, due, updatedAt } = preview;
  const parts = [
    cards !== undefined && count(cards, 'card'),
    due && `Due ${dayOf(due)}`,
    comments && count(comments, 'comment'),
    updatedAt && `Updated ${lately(updatedAt)}`,
  ].filter(Boolean);
  return parts.length ? <div className="lc-foot">{parts.join(' · ')}</div> : null;
}

/** Why a card has only its link's address, when the user can do something about it. */
function Unread({ preview }: { preview: LinkPreview }) {
  const { state, source } = preview;
  if (state === 'none')
    return source ? <div className="lc-foot">{source} didn’t show what’s here.</div> : null;
  return (
    <div className="lc-foot">
      <button
        type="button"
        className="lc-fix"
        onClick={() => {
          close();
          openSettings('connectors');
        }}
      >
        {state === 'connect' ? `Connect ${source}` : `Sign in to ${source} again`}
      </button>{' '}
      to see what’s here.
    </div>
  );
}

function CopyAction({
  copy,
  what,
  threadId,
}: {
  copy(): Promise<void>;
  what: string;
  threadId?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? 'Copied' : `Copy ${what}`;
  return (
    <button
      type="button"
      className="link-hover-action"
      aria-label={label}
      title={label}
      onClick={() =>
        void copy().then(
          () => setCopied(true),
          (error) => void report(error, threadId),
        )
      }
    >
      <Icon name={copied ? 'check' : 'copy'} size={13} />
    </button>
  );
}

const nameOf = (path: string) =>
  decodeURIComponent(path.replace(/[?#].*$/, ''))
    .split('/')
    .at(-1)!;

/** A Markdown file on this computer, or on the one its thread runs on. */
function FileBody({ path, threadId }: { path: string; threadId?: string }) {
  const thread = useApp((state) => state.threads.find((each) => each.id === threadId));
  const text = useMarkdownFile(path, thread);
  return (
    <>
      <div className="lc-head">
        <Icon name="file" size={13} />
        <span className="lc-place" title={path}>
          {path.split('/').slice(-2).join('/')}
        </span>
        <span className="pr-preview-actions">
          <CopyAction copy={() => copyLinkPath(path, null)} what="path" threadId={threadId} />
        </span>
      </div>
      {text === undefined ? (
        <>
          <strong>{nameOf(path)}</strong>
          <Waiting />
        </>
      ) : text === null ? (
        <>
          <strong>{nameOf(path)}</strong>
          <div className="lc-foot">Couldn’t read this file.</div>
        </>
      ) : (
        <Opening text={text} name={nameOf(path)} />
      )}
    </>
  );
}

/** A document's title and opening, which scrolls when there is more than fits. */
function Opening({ text, name }: { text: string; name: string }) {
  const { title, blocks } = useMemo(() => openingOf(text), [text]);
  return (
    <>
      <strong>{title ?? name}</strong>
      {blocks.length ? (
        <div className="lc-doc">
          {blocks.map(({ kind, text, done }, at) => (
            <p key={at} data-kind={kind} data-done={done}>
              {done !== undefined && (
                <span className="lc-tick" role="img" aria-label={done ? 'Done' : 'To do'}>
                  {done && <Icon name="check" size={9} stroke={3} />}
                </span>
              )}
              {text}
            </p>
          ))}
        </div>
      ) : (
        <div className="lc-foot">
          {text.trim() ? 'No text to show here.' : 'This file is empty.'}
        </div>
      )}
    </>
  );
}

function Waiting() {
  return (
    <span className="lc-wait" role="status" aria-label="Reading what this leads to">
      <i />
      <i />
    </span>
  );
}

function ThreadBody({ id, projects }: { id: string; projects: readonly Project[] }) {
  const thread = useApp((state) => state.threads.find((each) => each.id === id));
  if (!thread) return <strong>This thread is no longer here</strong>;
  return <ThreadFacts thread={thread} project={projectOfThread(projects, id)?.name} />;
}

/** A thread in a card: how it stands, and what it is doing or last said. */
function ThreadFacts({ thread, project }: { thread: Thread; project?: string }) {
  const alerts = useApp((state) => state.alerts[thread.id] ?? 0);
  const history = useTranscript(transcripts, thread.id, NO_ITEMS);
  const working = isWorking(thread);
  const words = useMemo(
    () => (working ? liveWords(history.items, {}) : saidOf(history.items)),
    [history.items, working],
  );
  const shape = shapeOf(thread, alerts);
  return (
    <>
      <div className="lc-head">
        <Icon name="message" size={13} />
        <span className="lc-place">{project ? `Thread · ${project}` : 'Thread'}</span>
      </div>
      <strong>{titleOf(thread)}</strong>
      <div className="lc-standing">
        <span className="lc-status">
          <Shape {...shape} />
          {shape.words.split(' · ')[0]}
        </span>
        {thread.lastUsedAt && <span>{lately(thread.lastUsedAt)}</span>}
      </div>
      {words ? <p className="lc-lead">{words}</p> : history.loaded ? null : <Waiting />}
    </>
  );
}

/** A pull request's own first sentences, for the card its link already has (`PrLink`). */
export function PrSummary({ url }: { url: string }) {
  const preview = useLinkPreview(url);
  const lead = useMemo(() => leadOf(preview?.body ?? ''), [preview?.body]);
  return lead ? <p className="lc-lead">{lead}</p> : null;
}

const count = (many: number, what: string) => `${many} ${what}${many === 1 ? '' : 's'}`;

/** "2h ago" this week, "Dec 14" before it. */
function lately(at: string): string {
  return Date.now() - Date.parse(at) < 6 * 86_400_000 ? ago(at) : whenOf(at);
}

function dayOf(due: string): string {
  // A date with no time is that day here, not midnight in Greenwich.
  const date = new Date(/^\d{4}-\d\d-\d\d$/.test(due) ? `${due}T00:00` : due);
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
  });
}
