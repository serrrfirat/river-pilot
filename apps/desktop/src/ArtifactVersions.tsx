import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useVersions, type ArtifactVersion, type Load } from './artifactVersions';
import { useDismiss } from './hooks';
import { InlineDiff } from './InlineDiff';
import { Timestamp } from './Timestamp';
import './artifactVersions.css';

/** Gap kept between a popover and the window's edge. */
const EDGE = 8;

/** `bytes` as a short size: "940 B", "4.2 KB", "1.3 MB". */
export function formatBytes(bytes: number): string {
  const size = Math.abs(bytes);
  if (size < 1000) return `${size} B`;
  if (size < 1_000_000) return `${(size / 1000).toFixed(size < 10_000 ? 1 : 0)} KB`;
  return `${(size / 1_000_000).toFixed(1)} MB`;
}

/** How much a version grew or shrank against the one before it. */
function sizeChange(version: ArtifactVersion, older: ArtifactVersion | undefined): string {
  if (!older) return 'First version';
  const delta = version.bytes - older.bytes;
  if (delta === 0) return 'Same size';
  return `${delta > 0 ? '+' : '−'}${formatBytes(delta)}`;
}

function HistoryIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M2.8 8a5.2 5.2 0 1 0 1.5-3.7M2.6 2.6v2.2h2.2M8 5.2V8l1.9 1.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The Versions button of an open plan or artifact, and the list of its kept
 * versions it opens. Choosing one shows it in place of the current version.
 */
export function VersionsTrigger({
  buttonRef,
  threadId,
  id,
  revision,
  viewing,
  onView,
  position = false,
}: {
  /** Receives the button, for focus to return to once a version closes. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
  threadId: string;
  id: string;
  /** The current revision. */
  revision: number;
  /** The revision shown in place of the current one, if any. */
  viewing?: number;
  onView(revision: number | undefined): void;
  /** Writes which version shows, of how many, beside the icon ("2 / 3"). */
  position?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const own = useRef<HTMLButtonElement>(null);
  const trigger = buttonRef ?? own;
  const close = useCallback(
    (restoreFocus = true) => {
      setOpen(false);
      if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    },
    [trigger],
  );
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`brief-bar-icon versions-trigger${open || viewing !== undefined ? ' active' : ''}`}
        aria-label="Versions"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Versions (${revision})`}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <HistoryIcon />
        {position && (
          <span className="versions-position">
            {viewing ?? revision} / {revision}
          </span>
        )}
      </button>
      {open &&
        createPortal(
          <VersionsPopover
            anchor={trigger}
            threadId={threadId}
            id={id}
            revision={revision}
            viewing={viewing}
            onView={(chosen) => {
              onView(chosen === revision ? undefined : chosen);
              close(false);
            }}
            onClose={close}
          />,
          document.body,
        )}
    </>
  );
}

function VersionsPopover({
  anchor,
  threadId,
  id,
  revision,
  viewing,
  onView,
  onClose,
}: {
  anchor: RefObject<HTMLElement | null>;
  threadId: string;
  id: string;
  revision: number;
  viewing?: number;
  onView(revision: number): void;
  onClose(restoreFocus?: boolean): void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const load = useVersions(threadId, id, revision, true);
  const versions = load.value;
  const inside = useMemo(() => [anchor, popover], [anchor]);
  const dismiss = useCallback(() => onClose(true), [onClose]);
  useDismiss(true, inside, dismiss);

  useLayoutEffect(() => {
    const element = popover.current;
    const button = anchor.current;
    if (!element || !button) return;
    const place = () => {
      const box = button.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
      element.style.left = `${Math.max(EDGE, Math.min(box.right - width, window.innerWidth - width - EDGE))}px`;
      const below = box.bottom + 6;
      element.style.top = `${below + height <= window.innerHeight - EDGE ? below : Math.max(EDGE, box.top - height - 6)}px`;
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor]);

  // Focus lands on the version being viewed, else the current one, once the list is there.
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || !versions?.length) return;
    focused.current = true;
    const shown = viewing ?? revision;
    const row =
      popover.current?.querySelector<HTMLButtonElement>(`[data-revision="${shown}"]`) ??
      popover.current?.querySelector<HTMLButtonElement>('.versions-row');
    row?.focus({ preventScroll: false });
  }, [versions, viewing, revision]);
  useEffect(() => {
    if (!focused.current && !versions?.length) popover.current?.focus({ preventScroll: true });
  }, [versions]);

  const step = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    const rows = [...(popover.current?.querySelectorAll<HTMLButtonElement>('.versions-row') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to =
      event.key === 'ArrowDown'
        ? at + 1
        : event.key === 'ArrowUp'
          ? at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? rows.length - 1
              : undefined;
    if (to === undefined || !rows.length) return;
    event.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, to))].focus();
  };

  return (
    <div
      ref={popover}
      className="versions-popover"
      role="dialog"
      aria-label="Versions"
      tabIndex={-1}
    >
      <div className="versions-header">
        <h2>Versions</h2>
        {versions && <span className="versions-count">{versions.length}</span>}
      </div>
      {versions?.length ? (
        <ul className="versions-list" onKeyDown={step}>
          {versions.map((version, index) => {
            const current = version.revision === revision;
            const shown = version.revision === (viewing ?? revision);
            const newer = versions[index - 1];
            const renamed = newer && newer.title !== version.title;
            return (
              <li key={version.revision}>
                <button
                  type="button"
                  className="versions-row"
                  data-revision={version.revision}
                  aria-current={shown ? 'true' : undefined}
                  onClick={() => onView(version.revision)}
                >
                  <span className="versions-row-head">
                    <Timestamp at={version.at} format="datetime" />
                    {current && <span className="versions-current">Current</span>}
                  </span>
                  <span className="versions-row-meta">
                    <span>Version {version.revision}</span>
                    <span>{sizeChange(version, versions[index + 1])}</span>
                    {version.html !== versions[index + 1]?.html && versions[index + 1] && (
                      <span>{version.html ? 'Became a page' : 'Became Markdown'}</span>
                    )}
                  </span>
                  {renamed && (
                    <span className="versions-row-title" title={version.title}>
                      Titled “{version.title}”
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      ) : load.state === 'failed' ? (
        <div className="versions-failed" role="alert">
          <span>Couldn’t load the versions.</span>
          <button type="button" onClick={load.retry}>
            Retry
          </button>
        </div>
      ) : load.state === 'ready' ? (
        <p className="versions-empty">Only this version is kept.</p>
      ) : (
        <ul className="versions-list" aria-busy="true" aria-label="Loading versions">
          {[0, 1, 2].map((row) => (
            <li key={row} className="versions-skeleton" aria-hidden="true">
              <span />
              <span />
            </li>
          ))}
        </ul>
      )}
      {versions?.length && load.state === 'failed' ? (
        <p className="versions-stale" role="status">
          Showing the versions read earlier.{' '}
          <button type="button" className="versions-stale-retry" onClick={load.retry}>
            Retry
          </button>
        </p>
      ) : null}
    </div>
  );
}

export type VersionMode = 'page' | 'changes';

/**
 * The strip above an earlier version shown in place of the current one:
 * which version it is, stepping to the one before or after, seeing what
 * changed since, restoring it, and going back to the current version.
 */
export function VersionBanner({
  threadId,
  id,
  revision,
  viewing,
  mode,
  onMode,
  onView,
  onRestore,
  restoreBlocked,
  restoring,
}: {
  threadId: string;
  id: string;
  /** The current revision. */
  revision: number;
  /** The revision shown. */
  viewing: number;
  mode: VersionMode;
  onMode(mode: VersionMode): void;
  onView(revision: number | undefined): void;
  onRestore(): void;
  /** Why Restore is unavailable now, if it is. */
  restoreBlocked?: string;
  restoring: boolean;
}) {
  const load: Load<ArtifactVersion[]> = useVersions(threadId, id, revision, true);
  const versions = load.value ?? [];
  const index = versions.findIndex((version) => version.revision === viewing);
  const version = versions[index];
  const older = index >= 0 ? versions[index + 1] : undefined;
  const newer = index > 0 ? versions[index - 1] : undefined;
  // Opened from the list, which closes as it opens: focus would fall to the page, so it lands here.
  const banner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body) banner.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={banner}
      className="version-banner"
      role="region"
      aria-label={`Version ${viewing}`}
      tabIndex={-1}
    >
      <div className="version-banner-what" aria-live="polite">
        <HistoryIcon />
        <strong>
          Version {viewing}
          {versions.length > 0 && <span className="version-banner-of"> of {revision}</span>}
        </strong>
        {version?.at && (
          <span className="version-banner-time">
            <Timestamp at={version.at} format="datetime" />
          </span>
        )}
      </div>
      <div className="version-banner-actions">
        <div className="version-banner-modes" role="group" aria-label="Show">
          <button
            type="button"
            className={mode === 'page' ? 'active' : undefined}
            aria-pressed={mode === 'page'}
            onClick={() => onMode('page')}
          >
            Version
          </button>
          <button
            type="button"
            className={mode === 'changes' ? 'active' : undefined}
            aria-pressed={mode === 'changes'}
            title="What changed from this version to the current one"
            onClick={() => onMode('changes')}
          >
            Changes
          </button>
        </div>
        <div className="version-banner-step" role="group" aria-label="Step through versions">
          <button
            type="button"
            className="brief-bar-icon"
            aria-label="Older version"
            title={older ? `Version ${older.revision}` : 'No older version'}
            disabled={!older}
            onClick={() => older && onView(older.revision)}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M10 3 5 8l5 5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="brief-bar-icon"
            aria-label="Newer version"
            title={
              newer
                ? newer.revision === revision
                  ? 'Current version'
                  : `Version ${newer.revision}`
                : 'No newer version'
            }
            disabled={!newer}
            onClick={() =>
              newer && onView(newer.revision === revision ? undefined : newer.revision)
            }
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="m6 3 5 5-5 5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
        <button
          type="button"
          className="version-banner-restore"
          disabled={restoring || !!restoreBlocked}
          title={restoreBlocked ?? `Save version ${viewing} again as the current version`}
          onClick={onRestore}
        >
          {restoring ? 'Restoring…' : 'Restore'}
        </button>
        <button
          type="button"
          className="brief-bar-icon"
          aria-label="Back to the current version"
          title="Back to the current version (Esc)"
          onClick={() => onView(undefined)}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path
              d="m4 4 8 8m0-8-8 8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

/** What changed from an earlier version's source to the current one's, line by line. */
export function VersionChanges({
  before,
  after,
  revision,
}: {
  before: string;
  after: string;
  revision: number;
}) {
  return (
    <div className="document-body version-changes">
      {before === after ? (
        <p className="versions-empty">Version {revision} matches the current version.</p>
      ) : (
        <InlineDiff
          before={before}
          after={after}
          label={<span>Version {revision} → current</span>}
          limit={400}
        />
      )}
    </div>
  );
}

/** Stand-in for an earlier version while it is read: the outline of a page. */
export function VersionLoading({ revision }: { revision: number }) {
  return (
    <div
      className="document-body version-loading"
      role="status"
      aria-label={`Opening version ${revision}`}
    >
      <span />
      <span />
      <span />
    </div>
  );
}

/** An earlier version that could not be read, with a way to try again. */
export function VersionFailed({ revision, retry }: { revision: number; retry(): void }) {
  return (
    <div className="document-body versions-failed" role="alert">
      <span>Couldn’t open version {revision}.</span>
      <button type="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}
