import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { below } from '../../ActionMenu';
import { workflow } from '../../api';
import { findAnchor, selectionAnchor, type ArtifactComment } from '../../commentStore';
import { CommentsPanel, CommentsTrigger, type CommentDraft } from '../../ArtifactComments';
import {
  VersionBanner,
  VersionChanges,
  VersionFailed,
  VersionLoading,
  VersionsTrigger,
  type VersionMode,
} from '../../ArtifactVersions';
import { useVersion } from '../../versionStore';
import {
  briefHtmlSource,
  briefMarkdownFallback,
  readableLines,
  RICH_HTML_BRIEFS_CAPABILITY,
  supportsRichHtmlPreview,
} from '../../briefHtml';
import { noteOpened } from '../../artifactOpened';
import { downloadBrief, openBriefInBrowser } from '../../briefDownload';
import { artifactFolder, artifactFolders, useArtifactPlaces } from '../../artifactPlaces';
import { briefUnread, setBriefState } from '../../briefState';
import { copyText } from '../../clipboard';
import { useLaunchCommitted } from '../../compose';
import { isMac } from '../../keys';
import { getFrameFind, visibleFrameIn } from '../../frameFind';
import { claimEscape, FileHost, FileThread } from '../../hooks';
import { useOwnerSupports } from '../../HostChip';
import { fileHost } from '../../hosts';
import { Markdown } from '../../Markdown';
import { useSubmitting } from '../../outbox';
import { rememberSavedPlan, useBriefSummaries, usePlans } from '../../planStore';
import { ReadAloudButton } from '../../ReadAloud';
import { report, reportUnscoped } from '../../report';
import { markdownToRichHtml } from '../../richCopy';
import { RichHtmlBrief } from '../../RichHtmlBrief';
import type { Artifact, PlanSummary, Thread } from '../../types';
import { titleOf } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { whenOf } from '../ui/time';
import { elementTarget } from '../../elementAnchor';
import { ElementPicker, type ElementLocation } from './ElementPicker';
import { PlanBuild } from './PlanBuild';
import { ArtifactMenu } from './ArtifactMenu';
import { openOwnWindow } from './ownWindow';
import { MIN_WIDTH, setBesideWidth, useBesideWidth } from './beside';
import { setFolded, toggleFolded, useFolded } from '../data/panels';

type View = 'preview' | 'code';

/**
 * An artifact, read: its page (or its Markdown), its source, its kept versions, its comments,
 * read aloud, copied or saved. `side` sits beside the conversation that opened it; `page` fills
 * the Artifacts library. The page's own requests (to reply, to ask the model, to read
 * connectors) ask the user here first, and their toggles sit in the pane's bar.
 */
export function ArtifactPane({
  id,
  threadHint,
  layout,
  beside,
  onClose,
}: {
  id: string;
  /** The thread that made it, when known before its summary is: where its body is read from. */
  threadHint?: string;
  layout: 'side' | 'page';
  /** The conversation the pane sits beside, which a quote from the page goes to. */
  beside?: Thread;
  /** Closes the side pane, or goes back to the library from a page. */
  onClose(): void;
}) {
  const hints = useMemo(
    () => (threadHint ? new Map([[id, threadHint]]) : undefined),
    [id, threadHint],
  );
  const plans = usePlans([id], hints);
  const entry = plans.plan(id);
  const summary: PlanSummary | Artifact | undefined = entry.plan ?? entry.summary;
  const ownerId = entry.plan?.threadId ?? entry.summary?.threadId ?? threadHint ?? '';
  const owner = useApp((state) => state.threads.find((thread) => thread.id === ownerId));

  // Opening an artifact reads it.
  const unread = summary ? briefUnread(summary) : false;
  useEffect(() => {
    if (!unread || !summary || summary.kind !== 'brief') return;
    const host = summary.host ?? owner?.host;
    void setBriefState(host ? { ...summary, host } : summary, { unread: false }).catch(
      reportUnscoped,
    );
  }, [unread, summary, owner?.host]);

  // A read that fails, with nothing to show in its place, goes to the debug log; the pane offers
  // to try again.
  const failed = entry.error && !entry.plan ? entry.error : '';
  useEffect(() => {
    if (failed) console.debug('reading artifact', id, failed);
  }, [failed, id]);

  useArtifactPlaces();
  const folder = entry.summary ? artifactFolder(entry.summary) : '';
  const title = summary?.title ?? 'Artifact';
  const by = owner ? titleOf(owner) : '';
  const meta = [
    summary?.kind === 'plan' ? 'Plan' : 'Artifact',
    by,
    summary?.revision && summary.revision > 1 ? `version ${summary.revision}` : '',
    summary?.at ? whenOf(summary.at) : '',
  ].filter(Boolean);

  const body =
    entry.plan === null ? (
      <Gone onClose={onClose} layout={layout} />
    ) : entry.plan ? (
      <Reader
        // A new artifact is a new reader: no version, comment or selection carries over.
        key={entry.plan.id}
        artifact={entry.plan}
        owner={owner}
        beside={beside}
        layout={layout}
        onClose={onClose}
      />
    ) : failed ? (
      <div className="art-note" role="status">
        <p>This artifact didn’t open.</p>
        <button className="btn sm ring" type="button" onClick={() => plans.retry(id)}>
          <Icon name="refresh" size={14} />
          Try again
        </button>
      </div>
    ) : (
      <div className="art-note is-wait" role="status" aria-label="Opening the artifact">
        <span />
        <span />
        <span />
      </div>
    );

  const content = (
    <FileHost value={fileHost(owner ?? { host: summary?.host }) ?? null}>
      <FileThread value={ownerId}>{body}</FileThread>
    </FileHost>
  );

  if (layout === 'page')
    return (
      <div className="art-page-view">
        <header className="art-page-h">
          <button className="btn sm ghost" type="button" onClick={onClose}>
            <Icon name="left" size={14} stroke={2} />
            Artifacts
          </button>
          <div>
            <h2>{title}</h2>
            <p>{meta.join(' · ')}</p>
          </div>
          <span className="art-page-acts">
            {owner && (
              <button
                className="btn sm ring"
                type="button"
                onClick={() => go({ page: 'thread', id: owner.id })}
              >
                <Icon name="message" size={14} />
                Open its thread
              </button>
            )}
            {summary && <PlanBuild plan={summary} owner={owner} />}
          </span>
        </header>
        {content}
      </div>
    );

  return (
    <SideFrame label={title} onClose={onClose}>
      <header className="rec-h">
        <div>
          <small>{meta.join(' · ')}</small>
          <b>{title}</b>
        </div>
        <span className="rec-acts">
          {summary && <PlanBuild plan={summary} owner={owner} />}
          <button
            className="sq-btn"
            type="button"
            aria-label="Fold the artifact away"
            title={`Fold away (${isMac() ? '⌘⌥B' : 'Ctrl Alt B'})`}
            data-fold
            onClick={() => setFolded('artifact', true)}
          >
            <Icon name="panelRightClose" size={16} />
          </button>
          <button
            className="sq-btn"
            type="button"
            aria-label="Close the artifact"
            title="Close"
            onClick={onClose}
          >
            <Icon name="x" size={16} stroke={2} />
          </button>
        </span>
      </header>
      {content}
      <footer className="art-f">
        <button
          className="link"
          type="button"
          onClick={() => go({ page: 'chief', tab: 'artifacts', artifact: id })}
        >
          Open in Artifacts
        </button>
        {folder && (
          <span className="art-fold">
            <Icon name="folder" size={13} />
            {folder}
          </span>
        )}
        {owner && beside && owner.id !== beside.id && (
          <>
            <span className="grow" />
            <button
              className="link"
              type="button"
              onClick={() => go({ page: 'thread', id: owner.id })}
            >
              Made in {titleOf(owner)}
            </button>
          </>
        )}
      </footer>
    </SideFrame>
  );
}

/**
 * The side pane's frame, as wide as the user last dragged it. Its left edge drags, and takes
 * the arrow keys when focused; the width shows on the next frame and is kept once the drag ends.
 */
function SideFrame({
  label,
  onClose,
  children,
}: {
  label: string;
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
      className={`rec art-side${folded ? ' is-folded' : ''}`}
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
            title={`Show the artifact (${isMac() ? '⌘⌥B' : 'Ctrl Alt B'})`}
            onClick={() => setFolded('artifact', false)}
          >
            <Icon name="panelRightOpen" size={16} />
            <span className="art-strip-t">{label}</span>
          </button>
          <button
            className="sq-btn"
            type="button"
            aria-label="Close the artifact"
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
        aria-label="Resize the artifact"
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

/** An artifact whose owner says it is gone: deleted, or never saved. */
function Gone({ onClose, layout }: { onClose(): void; layout: 'side' | 'page' }) {
  return (
    <div className="art-note" role="status">
      <p>This artifact is no longer there. Its thread may have deleted it.</p>
      <button className="btn sm ring" type="button" onClick={onClose}>
        {layout === 'page' ? 'Back to Artifacts' : 'Close'}
      </button>
    </div>
  );
}

/** The artifact's body, with the bar of what can be done with it. */
function Reader({
  artifact,
  owner,
  beside,
  layout,
  onClose,
}: {
  artifact: Artifact;
  owner: Thread | undefined;
  beside: Thread | undefined;
  layout: 'side' | 'page';
  onClose(): void;
}) {
  const config = useApp((state) => state.config);
  const ownerId = artifact.threadId;
  const html = briefHtmlSource(artifact);
  const page = Boolean(html) && supportsRichHtmlPreview();
  const [view, setView] = useState<View>('preview');
  const [copied, setCopied] = useState(false);
  const [toBrowser, setToBrowser] = useState(false);
  const [perms, setPerms] = useState<HTMLSpanElement | null>(null);
  const download = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const doc = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  // The library lists artifacts by when they were last opened, as claude.ai lists its own.
  useEffect(() => noteOpened(artifact.id), [artifact.id]);

  // Replies from the page go to the thread that made it, once its message box takes them.
  const submitting = useSubmitting(ownerId);
  const committed = useLaunchCommitted();
  const replyTarget = { threadId: ownerId, locked: submitting || !committed };
  const quoteTarget = beside ? { threadId: beside.id, locked: false } : undefined;

  // An earlier version shown in place of the current one.
  const [viewed, setViewed] = useState<number>();
  const viewing = viewed !== undefined && viewed < artifact.revision ? viewed : undefined;
  const [versionMode, setVersionMode] = useState<VersionMode>('page');
  const shown = useVersion(ownerId, artifact.id, viewing);
  const version = viewing !== undefined && shown.state === 'ready' ? shown.value : undefined;
  const versionPage = briefHtmlSource(version);
  const [restoring, setRestoring] = useState(false);
  const versionsButton = useRef<HTMLButtonElement>(null);
  const ownerSupportsPages = useOwnerSupports(owner?.host, RICH_HTML_BRIEFS_CAPABILITY);
  const isPlan = artifact.kind === 'plan';
  const restoreBlocked = !version
    ? 'Wait for this version to open'
    : isPlan && artifact.state === 'completed'
      ? 'Reopen this plan before restoring a version'
      : !isPlan && versionPage && !ownerSupportsPages
        ? "This thread's computer can't save pages yet"
        : undefined;
  const viewVersion = (revision: number | undefined) => {
    setPickRevision(undefined);
    setViewed(revision);
    if (revision === undefined) versionsButton.current?.focus({ preventScroll: true });
  };
  // A version just restored: which it was, what it became, and the one it replaced, for Undo.
  const [restored, setRestored] = useState<{ from: number; as: number; before: Artifact }>();
  /** Saves `body` as the newest version of the artifact; the versions between stay kept. */
  const saveAsNewest = async (body: Artifact, over: Artifact) => {
    const page = briefHtmlSource(body);
    const saved = await workflow<Artifact>(ownerId, isPlan ? 'update_plan' : 'update_note', {
      id: over.id,
      revision: over.revision,
      name: body.title,
      overview: body.summary || body.title,
      plan: page ?? body.text,
      // A page going back to Markdown says so, as a save from the editor does.
      ...(!isPlan && briefHtmlSource(over) && !page ? { format: 'markdown' } : {}),
    });
    rememberSavedPlan(saved);
    return saved;
  };
  const restore = async () => {
    if (!version || viewing === undefined || restoring || restoreBlocked) return;
    setRestoring(true);
    try {
      const saved = await saveAsNewest(version, artifact);
      setRestored({ from: viewing, as: saved.revision, before: artifact });
      viewVersion(undefined);
    } catch (error) {
      report(error, ownerId);
    } finally {
      setRestoring(false);
    }
  };
  /** Puts back the version a restore replaced, as the newest again. */
  const undoRestore = async () => {
    if (!restored || restoring) return;
    setRestoring(true);
    try {
      await saveAsNewest(restored.before, artifact);
      setRestored(undefined);
    } catch (error) {
      report(error, ownerId);
    } finally {
      setRestoring(false);
    }
  };
  // Once the artifact moves on past the restore (its thread wrote again), Undo no longer applies.
  const showRestored = restored && artifact.revision === restored.as ? restored : undefined;
  const [menu, setMenu] = useState<ReturnType<typeof below>>();
  const summaries = useBriefSummaries(menu !== undefined);
  const folders = useMemo(() => artifactFolders(summaries).map((each) => each.name), [summaries]);

  // Comments: the drawer over the page, a comment being written, and the one shown.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState<CommentDraft>();
  // Keep typing local to the composer. Snapshot it only when the drawer closes.
  const draftText = useRef<string | undefined>(undefined);
  const [pageSelection, setPageSelection] = useState('');
  const [activeComment, setActiveComment] = useState<string>();
  const commentsButton = useRef<HTMLButtonElement>(null);
  const pickButton = useRef<HTMLButtonElement>(null);
  const [pickRevision, setPickRevision] = useState<number>();
  const picking =
    page &&
    view === 'preview' &&
    viewing === undefined &&
    pickRevision === artifact.revision &&
    !commentDraft;
  const [location, setLocation] = useState<ElementLocation>();
  const [missingElement, setMissingElement] = useState<string>();
  const cancelPick = () => {
    setPickRevision(undefined);
    pickButton.current?.focus({ preventScroll: true });
  };
  const stopPageFind = useRef<(() => void) | undefined>(undefined);
  const clearPageFind = () => {
    stopPageFind.current?.();
    stopPageFind.current = undefined;
    const frame = reader.current && visibleFrameIn(reader.current);
    if (frame) getFrameFind(frame)?.clear();
  };
  const openComments = () => {
    // Text selected in a Markdown artifact is what a new comment is on.
    const root = doc.current;
    const anchor = root && !page ? selectionAnchor(root) : undefined;
    if (anchor && !commentDraft) setCommentDraft({ anchor });
    setPickRevision(undefined);
    setCommentsOpen(true);
  };
  const closeComments = () => {
    if (commentDraft && draftText.current !== undefined) {
      setCommentDraft({ ...commentDraft, text: draftText.current });
    }
    setPickRevision(undefined);
    setCommentsOpen(false);
    if (location?.id !== 'draft') setLocation(undefined);
    setActiveComment(undefined);
    clearPageFind();
    commentsButton.current?.focus({ preventScroll: true });
  };
  /** Shows the passage `comment` is on; false when it is gone, undefined when unknown. */
  const locate = (comment: ArtifactComment): boolean | undefined => {
    setPickRevision(undefined);
    setActiveComment(comment.id);
    setLocation(undefined);
    setMissingElement(undefined);
    if (!comment.anchor) return true;
    const target = elementTarget(comment.anchor);
    if (target) {
      clearPageFind();
      if (!page || target.revision !== artifact.revision) return false;
      setView('preview');
      setLocation({ id: comment.id, anchor: comment.anchor });
      return undefined;
    }
    const root = doc.current;
    if (root && !page) {
      const range = findAnchor(root, comment.anchor);
      if (!range) return false;
      const scroller = root.parentElement;
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        const at = range.getBoundingClientRect();
        scroller.scrollTo({
          top: scroller.scrollTop + at.top - box.top - box.height / 3,
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        });
      }
      return true;
    }
    // A page shows it as its find would: the page is another document, reached through its bridge.
    const frame = reader.current && visibleFrameIn(reader.current);
    const find = frame ? getFrameFind(frame) : undefined;
    if (!find) return undefined;
    stopPageFind.current?.();
    stopPageFind.current = find.search(
      comment.anchor.exact,
      { regex: false, matchCase: true },
      /(?:)/,
      { cover: 0 },
      () => {},
    );
    return undefined;
  };

  const source = html ?? artifact.text;
  const markdown = useMemo(
    () => (html ? briefMarkdownFallback(artifact) : artifact.text),
    [html, artifact],
  );
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Escape from inside the pane, not from a menu opened out of it (a portal, whose keys still
    // reach here), leaves an earlier version, then closes the side pane.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (picking && claimEscape(event.nativeEvent)) {
      event.stopPropagation();
      cancelPick();
    } else if (viewing !== undefined && claimEscape(event.nativeEvent)) {
      event.stopPropagation();
      viewVersion(undefined);
    } else if (layout === 'side' && !commentsOpen && claimEscape(event.nativeEvent)) {
      event.stopPropagation();
      onClose();
    }
  };

  let content: ReactNode;
  if (viewing !== undefined) {
    content =
      shown.state === 'failed' ? (
        <VersionFailed revision={viewing} retry={shown.retry} />
      ) : !version ? (
        <VersionLoading revision={viewing} />
      ) : versionMode === 'changes' ? (
        <VersionChanges before={versionPage ?? version.text} after={source} revision={viewing} />
      ) : versionPage && supportsRichHtmlPreview() ? (
        <div className="art-frame">
          {/* No artifact id: an earlier version keeps no page state and sends no replies. */}
          <RichHtmlBrief
            html={versionPage}
            title={version.title}
            host={fileHost(owner) ?? null}
            quoteTarget={quoteTarget}
          />
        </div>
      ) : (
        <div className="art-doc">
          <article className="doc md-body">
            <Markdown text={versionPage ? briefMarkdownFallback(version) : version.text} />
          </article>
        </div>
      );
  } else if (view === 'code') {
    content = <Source text={source} />;
  } else if (page) {
    content = (
      <ElementPicker
        key={artifact.revision}
        html={html!}
        revision={artifact.revision}
        picking={picking}
        location={commentsOpen ? location : undefined}
        onLocated={(found) => setMissingElement(found ? undefined : location?.id)}
        onPick={(anchor) => {
          setPickRevision(undefined);
          setCommentDraft({ anchor });
          setLocation({ id: 'draft', anchor });
          setActiveComment(undefined);
          setCommentsOpen(true);
        }}
      >
        <RichHtmlBrief
          elementComments
          briefId={artifact.kind === 'brief' ? artifact.id : undefined}
          html={html!}
          title={artifact.title}
          host={fileHost(owner) ?? null}
          quoteTarget={quoteTarget}
          replyTarget={replyTarget}
          pageReplies={config.pageReplies}
          toolbar={perms}
          onSelection={setPageSelection}
        />
      </ElementPicker>
    );
  } else {
    content = (
      <div className="art-doc">
        <article className="doc md-body" ref={doc}>
          {artifact.summary && artifact.summary !== artifact.title && (
            <p className="doc-lead">{artifact.summary}</p>
          )}
          <Markdown text={markdown} />
        </article>
      </div>
    );
  }

  return (
    <div className="art-reader" ref={reader} onKeyDown={onKeyDown}>
      <div className="art-bar">
        <div className="seg" role="tablist" aria-label="Show">
          <button
            className={view === 'preview' ? 'is-on' : ''}
            type="button"
            role="tab"
            aria-selected={view === 'preview'}
            onClick={() => setView('preview')}
          >
            {page ? 'Page' : 'Preview'}
          </button>
          <button
            className={view === 'code' ? 'is-on' : ''}
            type="button"
            role="tab"
            aria-selected={view === 'code'}
            onClick={() => {
              setPickRevision(undefined);
              setView('code');
            }}
          >
            {html ? 'HTML' : 'Markdown'}
          </button>
        </div>
        <span className="art-tools">
          {artifact.revision > 1 && (
            <VersionsTrigger
              buttonRef={versionsButton}
              threadId={ownerId}
              id={artifact.id}
              revision={artifact.revision}
              viewing={viewing}
              onView={viewVersion}
              position
            />
          )}
          {viewing === undefined && (
            <CommentsTrigger
              buttonRef={commentsButton}
              threadId={ownerId}
              id={artifact.id}
              open={commentsOpen}
              onToggle={() => (commentsOpen ? closeComments() : openComments())}
              tool={
                page &&
                view === 'preview' && (
                  <button
                    type="button"
                    className="sq-btn sm art-pick"
                    ref={pickButton}
                    aria-label="Comment on element"
                    aria-pressed={picking}
                    disabled={!!commentDraft && commentsOpen}
                    title={
                      commentDraft
                        ? commentsOpen
                          ? 'Finish or cancel the current comment first'
                          : 'Resume comment'
                        : picking
                          ? 'Cancel picking (Esc)'
                          : 'Comment on element'
                    }
                    onClick={() => {
                      if (commentDraft) return openComments();
                      if (picking) return cancelPick();
                      clearPageFind();
                      setPickRevision(artifact.revision);
                    }}
                  >
                    <Icon name="scan" size={16} />
                  </button>
                )
              }
            />
          )}
          {/* The page's permissions (replies, the model, connectors) show here once asked. */}
          <span className="art-perms" ref={setPerms} />
          {viewing === undefined && (
            <ReadAloudButton
              owner={artifact.id}
              lines={() => {
                const words = html ?? markdownToRichHtml(artifact.text);
                return words ? readableLines(words) : [];
              }}
              selection={page && view === 'preview' ? pageSelection : undefined}
            />
          )}
        </span>
        <span className="grow" />
        <button
          className="sq-btn sm"
          type="button"
          aria-label={copied ? 'Copied' : html ? 'Copy the HTML' : 'Copy the Markdown'}
          title={copied ? 'Copied' : 'Copy'}
          onClick={() => void copyText(source).then(() => setCopied(true), reportUnscoped)}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
        </button>
        <button
          ref={download}
          className="sq-btn sm"
          type="button"
          aria-label="Download"
          title="Download"
          onClick={() =>
            void downloadBrief(artifact, download.current, (error) => report(error, ownerId))
          }
        >
          <Icon name="download" size={14} />
        </button>
        {html && (
          <button
            className="sq-btn sm"
            type="button"
            aria-label="Open in your browser"
            title="Open in your browser"
            aria-busy={toBrowser}
            disabled={toBrowser}
            onClick={() => {
              setToBrowser(true);
              void openBriefInBrowser(artifact)
                .catch(reportUnscoped)
                .finally(() => setToBrowser(false));
            }}
          >
            {toBrowser ? (
              <span className="spin" aria-hidden="true" />
            ) : (
              <Icon name="globe" size={14} />
            )}
          </button>
        )}
        {artifact.kind === 'brief' && (
          <button
            className="sq-btn sm"
            type="button"
            aria-label="Open in its own window"
            title="Open in its own window"
            onClick={() => openOwnWindow(artifact, owner)}
          >
            <Icon name="window" size={14} />
          </button>
        )}
        {artifact.kind === 'brief' && (
          <button
            className="sq-btn sm"
            type="button"
            aria-label="More"
            title="More"
            aria-haspopup="menu"
            aria-expanded={menu !== undefined}
            onClick={(event) => setMenu(menu ? undefined : below(event.currentTarget))}
          >
            <Icon name="more" size={15} />
          </button>
        )}
        {menu && (
          <ArtifactMenu
            at={{ ...menu, x: menu.from.getBoundingClientRect().right, end: true }}
            brief={artifact}
            folders={folders}
            close={() => setMenu(undefined)}
          />
        )}
      </div>
      {showRestored && (
        <div className="art-ban" role="status">
          <Icon name="check" size={15} stroke={2.2} />
          <span>
            Version {showRestored.from} is the newest again, as version {showRestored.as}. Version{' '}
            {showRestored.before.revision} stays in the list.
          </span>
          <button
            className="btn sm ghost"
            type="button"
            disabled={restoring}
            onClick={() => void undoRestore()}
          >
            Undo
          </button>
        </div>
      )}
      {viewing !== undefined && (
        <VersionBanner
          threadId={ownerId}
          id={artifact.id}
          revision={artifact.revision}
          viewing={viewing}
          mode={versionMode}
          onMode={setVersionMode}
          onView={viewVersion}
          onRestore={() => void restore()}
          restoreBlocked={restoreBlocked}
          restoring={restoring}
        />
      )}
      <div className="art-cols">
        <div className="art-body">{content}</div>
        {commentsOpen && viewing === undefined && (
          <CommentsPanel
            threadId={ownerId}
            document={{ id: artifact.id, title: artifact.title, revision: artifact.revision }}
            draft={commentDraft}
            onDraftText={(text) => {
              draftText.current = text;
            }}
            onDraft={(draft) => {
              draftText.current = undefined;
              setPickRevision(undefined);
              if (!draft && location?.id === 'draft') setLocation(undefined);
              setCommentDraft(draft);
            }}
            missingElement={missingElement}
            pageSelection={page && view === 'preview' ? pageSelection : undefined}
            active={activeComment}
            sendBlocked={owner?.deleted ? 'This thread was deleted' : undefined}
            onLocate={locate}
            onClose={closeComments}
          />
        )}
      </div>
    </div>
  );
}

/** The artifact's source, numbered, as it was saved. */
function Source({ text }: { text: string }) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text]);
  return (
    <div className="art-doc is-code">
      <pre className="art-code">
        <code>
          {/* Line numbers are drawn by the stylesheet, so a copy takes the source alone. */}
          {lines.map((line, index) => (
            <span className="cl" key={index}>
              {line || '\u200b'}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}
