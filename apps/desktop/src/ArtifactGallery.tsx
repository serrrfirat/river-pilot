import { invoke } from '@tauri-apps/api/core';
import { atPointer, type MenuPlace } from './ActionMenu';
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { artifactView } from './artifactView';
import { briefHtmlSource, prepareBriefHtml } from './briefHtml';
import { loadedPlan, readPlan } from './planStore';
import { useDocumentTheme } from './RichHtmlBrief';
import { Timestamp } from './Timestamp';
import type { Artifact, PlanSummary } from './types';
import './artifactGallery.css';

/** The width a thumbnail lays its page out at, before it is scaled down to the tile. */
export const PAGE_WIDTH = 720;

/** What a tile shows: the page's HTML, or the opening of a Markdown artifact's text. */
export type Face = { html: string } | { text: string };

/** Faces already read, by id and revision, so scrolling back or reopening the library is instant. */
const faces = new Map<string, Face>();
const faceKey = (brief: Pick<PlanSummary, 'id' | 'revision'>) => `${brief.id}:${brief.revision}`;

function faceOf(artifact: Artifact): Face {
  const html = briefHtmlSource(artifact);
  if (html) return { html };
  // Markdown: its opening, without the marks that only mean something rendered.
  const text = artifact.text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/[*_`|]/g, '')
    .slice(0, 900);
  return { text };
}

function cachedFace(brief: PlanSummary): Face | undefined {
  const known = faces.get(faceKey(brief));
  if (known) return known;
  const loaded = loadedPlan(brief);
  if (!loaded) return undefined;
  const face = faceOf(loaded);
  faces.set(faceKey(brief), face);
  return face;
}

/** Whether `element` is on screen or near it; tiles far below the fold read and render nothing. */
export function useNearScreen(element: HTMLElement | null): boolean {
  // With no observer to ask (an old engine), every tile counts as near.
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!element || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => setNear(entries.some((entry) => entry.isIntersecting)),
      { rootMargin: '240px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return near;
}

/**
 * Preview sessions thumbnails may hold at once. The host keeps a fixed number of sessions for
 * every page preview in the app and drops the oldest past it, which would be an open artifact's.
 */
const THUMBNAIL_SESSIONS = 24;
let liveThumbnails = 0;
const waitingThumbnails: (() => void)[] = [];

/**
 * Runs `start` once a thumbnail session is free, now or when another tile lets go of one.
 * The returned function gives the slot back, or leaves the queue if it never started.
 */
function thumbnailSlot(start: () => void): () => void {
  let state: 'waiting' | 'live' | 'done' = 'waiting';
  const begin = () => {
    state = 'live';
    liveThumbnails++;
    start();
  };
  if (liveThumbnails < THUMBNAIL_SESSIONS) begin();
  else waitingThumbnails.push(begin);
  return () => {
    if (state === 'waiting') waitingThumbnails.splice(waitingThumbnails.indexOf(begin), 1);
    if (state === 'live') {
      liveThumbnails--;
      // After the rest of this commit: tiles leaving with this one take themselves off the queue.
      queueMicrotask(() => {
        if (liveThumbnails < THUMBNAIL_SESSIONS) waitingThumbnails.shift()?.();
      });
    }
    state = 'done';
  };
}

/**
 * A page drawn small: its HTML in a scriptless, offline `river-pilot-page:` frame laid out at
 * `PAGE_WIDTH` and scaled to the tile. The preview session closes when the tile leaves the screen.
 */
export function PageThumbnail({
  html,
  title,
  onDrawn,
}: {
  html: string;
  title: string;
  /** Whether the frame has drawn its page: until then the tile keeps its skeleton. */
  onDrawn(drawn: boolean): void;
}) {
  const theme = useDocumentTheme();
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let closed = false;
    let session: string | undefined;
    const release = thumbnailSlot(() => {
      void invoke<{ session: string; url: string }>('page_preview_open', {
        html: prepareBriefHtml(html, theme),
        cwd: null,
        host: null,
        allowScripts: false,
        allowImages: false,
      }).then(
        (opened) => {
          session = opened.session;
          if (closed) void invoke('page_preview_close', { session }).catch(() => undefined);
          else setUrl(opened.url);
        },
        // No preview is not this artifact's thread's error: the tile keeps its plain face.
        (error: unknown) => console.debug('artifact thumbnail preview failed', error),
      );
    });
    return () => {
      closed = true;
      release();
      setUrl(undefined);
      onDrawn(false);
      if (session)
        void invoke('page_preview_close', { session }).catch((error: unknown) =>
          console.debug('closing artifact thumbnail preview', session, error),
        );
    };
    // `onDrawn` is the tile's state setter, the same function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, theme]);
  return url ? (
    <iframe
      className="artifact-tile-frame"
      src={url}
      title={`Preview of ${title}`}
      sandbox=""
      referrerPolicy="no-referrer"
      tabIndex={-1}
      aria-hidden="true"
      onLoad={() => onDrawn(true)}
    />
  ) : null;
}

/**
 * What `brief` looks like drawn small, read once it is `near` the screen: its page's HTML or its
 * text's opening, and whether the read found nothing to draw.
 */
export function useArtifactFace(
  brief: PlanSummary,
  near: boolean,
): { face: Face | undefined; missing: boolean } {
  // The last read made, for the revision it was made for.
  const [read, setRead] = useState<{ key: string; face?: Face }>();
  const key = faceKey(brief);
  const face = (read?.key === key ? read.face : undefined) ?? cachedFace(brief);
  const missing = !face && read?.key === key;
  useEffect(() => {
    if (!near || cachedFace(brief)) return;
    let current = true;
    readPlan(brief).then(
      (artifact) => {
        if (!current) return;
        const read = artifact ? faceOf(artifact) : undefined;
        if (read) faces.set(key, read);
        setRead({ key, face: read });
      },
      (error: unknown) => {
        // The tile still opens the artifact, whose own pane reports a failed read.
        console.debug('reading artifact for its thumbnail', brief.id, error);
        if (current) setRead({ key });
      },
    );
    return () => {
      current = false;
    };
    // `brief` is read through `key`: a new revision is a new face.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, near]);
  return { face, missing };
}

const ArtifactTile = memo(function ArtifactTile({
  brief,
  unread,
  pinned,
  owner,
  open,
  menu,
}: {
  brief: PlanSummary;
  unread: boolean;
  pinned: boolean;
  owner: string;
  open(options?: { newTab?: boolean }): void;
  menu?(at: MenuPlace): void;
}) {
  const [element, setElement] = useState<HTMLButtonElement | null>(null);
  const near = useNearScreen(element);
  const [drawn, setDrawn] = useState(false);
  const { face, missing } = useArtifactFace(brief, near);
  const label = [brief.title, unread && '(unread)', pinned && '(pinned)'].filter(Boolean).join(' ');
  return (
    <li className="artifact-tile">
      <button
        ref={setElement}
        type="button"
        className="artifact-tile-open"
        aria-label={label}
        title={brief.summary || brief.title}
        onClick={(event) => open(event.metaKey || event.ctrlKey ? { newTab: true } : undefined)}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          open({ newTab: true });
        }}
        onContextMenu={
          menu
            ? (event) => {
                event.preventDefault();
                menu(atPointer(event, event.currentTarget));
              }
            : undefined
        }
      >
        <span
          className="artifact-tile-page"
          data-state={
            face && !('html' in face && !drawn) ? 'ready' : missing ? 'missing' : 'loading'
          }
        >
          {face && 'html' in face && near && (
            <PageThumbnail html={face.html} title={brief.title} onDrawn={setDrawn} />
          )}
          {((face && 'text' in face) || (!face && missing)) && (
            <span className="artifact-tile-text" aria-hidden="true">
              <strong>{brief.title}</strong>
              {face && 'text' in face ? face.text : brief.summary}
            </span>
          )}
        </span>
        <span className="artifact-tile-caption">
          <span className="artifact-tile-title">
            {unread && <span className="artifact-tile-unread" aria-hidden="true" />}
            {pinned && (
              <svg className="artifact-tile-pin" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6.3 2.5h3.4v3.3l2 2.7H4.3l2-2.7V2.5Z M8 8.5v5" />
              </svg>
            )}
            <span>{brief.title}</span>
          </span>
          <span className="artifact-tile-meta">
            <Timestamp at={brief.at} format="datetime" />
            {owner && <span className="artifact-tile-owner">{owner}</span>}
          </span>
        </span>
      </button>
    </li>
  );
});

/**
 * The Artifacts library as tiles: each artifact's page drawn small above its title, its thread
 * and when it last changed. Only tiles on screen or near it read their page and draw it.
 */
export function ArtifactGallery<T>({
  rows,
  label,
  brief,
  unread,
  pinned,
  owner,
  open,
  menu,
}: {
  rows: readonly T[];
  label: string;
  brief(row: T): PlanSummary;
  unread(row: T): boolean;
  /** Whether a row is pinned; its tile shows a pin. */
  pinned?(row: T): boolean;
  owner(row: T): string;
  open(row: T, ordered: readonly T[], options?: { newTab?: boolean }): void;
  /** Opens a menu of what can be done with a row, at a right-click on its tile. */
  menu?(row: T, at: MenuPlace): void;
}) {
  const grid = useRef<HTMLUListElement>(null);
  const [scale, setScale] = useState(0.2);
  // Every tile is as wide as the others, so one measurement scales every page.
  useLayoutEffect(() => {
    const list = grid.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const page = list.querySelector<HTMLElement>('.artifact-tile-page');
      const width = page?.clientWidth;
      if (width) setScale(width / PAGE_WIDTH);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [rows.length]);
  return (
    <ul
      ref={grid}
      className="artifact-gallery"
      aria-label={label}
      style={{ '--artifact-scale': scale, '--artifact-page': `${PAGE_WIDTH}px` } as CSSProperties}
    >
      {rows.map((row) => {
        const summary = brief(row);
        return (
          <ArtifactTile
            key={summary.id}
            brief={summary}
            unread={unread(row)}
            pinned={pinned?.(row) ?? false}
            owner={owner(row)}
            open={(options) => open(row, rows, options)}
            menu={menu && ((at) => menu(row, at))}
          />
        );
      })}
    </ul>
  );
}

/** List and gallery icons, for the switch between the two views. */
export function ArtifactViewSwitch() {
  const view = artifactView.use();
  return (
    <div className="artifact-view-switch" role="group" aria-label="Artifacts view">
      <button
        type="button"
        className={view === 'gallery' ? 'active' : undefined}
        aria-pressed={view === 'gallery'}
        aria-label="Gallery"
        title="Gallery"
        onClick={() => artifactView.set('gallery')}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
        </svg>
      </button>
      <button
        type="button"
        className={view === 'list' ? 'active' : undefined}
        aria-pressed={view === 'list'}
        aria-label="List"
        title="List"
        onClick={() => artifactView.set('list')}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
        </svg>
      </button>
    </div>
  );
}
