import { useEffect, useMemo, useState } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AppliedThemeMode } from '../AppliedThemeMode';
import { showArtifactThread } from '../artifactWindow';
import {
  briefHtmlSource,
  briefMarkdownFallback,
  readableLines,
  supportsRichHtmlPreview,
} from '../briefHtml';
import { DocumentMarkdown } from '../DocumentMarkdown';
import { DaemonCapabilities, FileHost, FileThread } from '../hooks';
import { useAttachState, useDaemonCapabilities } from '../HostChip';
import { loadHosts } from '../hosts';
import { usePlans } from '../planStore';
import { ReadAloudButton } from '../ReadAloud';
import { RichHtmlBrief } from '../RichHtmlBrief';
import { copyRichSelection, markdownToRichHtml } from '../richCopy';
import { rowsStore, type Batch } from '../rows';
import type { Artifact } from '../types';
import './artifactWindow.css';

const debug = (what: string) => (error: unknown) => console.debug(`${what}:`, error);

/**
 * Tells the artifact store, which reads again what changed, when an artifact
 * row of this window's artifact or its thread changes: the main window's rows
 * do the same for it there.
 */
function followChanges(id: string, threadId: string): () => void {
  const listening: Promise<UnlistenFn>[] = [
    listen<Batch>('river-pilot-rows', ({ payload }) => {
      const ours = payload.entries.some(
        (entry) =>
          entry.tbl === 'artifacts' &&
          (!entry.thread || entry.thread === threadId || entry.key.includes(id)),
      );
      if (ours) rowsStore.invalidate();
    }),
    // A linked host's thread changed: its artifacts may have.
    listen<string>('river-pilot-changed', ({ payload }) => {
      if (payload === threadId) rowsStore.invalidate();
    }),
  ];
  return () => {
    for (const stop of listening) void stop.then((unlisten) => unlisten()).catch(() => {});
  };
}

/** Names the window, in the page and to the system, after its artifact. */
function titleWindow(title: string) {
  document.title = title;
  void getCurrentWindow().setTitle(title).catch(debug('Titling an artifact window'));
}

/** Marks the root while the window is full screen, where macOS hides the traffic lights. */
function useFullScreen() {
  useEffect(() => {
    const window = getCurrentWindow();
    const check = () =>
      void window
        .isFullscreen()
        .then((full) => {
          if (full) document.documentElement.dataset.fullScreen = '';
          else delete document.documentElement.dataset.fullScreen;
        })
        .catch(debug('Reading whether an artifact window is full screen'));
    check();
    const stop = window.onResized(check);
    return () => void stop.then((unlisten) => unlisten()).catch(() => {});
  }, []);
}

/**
 * One artifact in a window of its own (`artifact.html`): the page as its owner
 * keeps it, live, under a slim bar with its title, the page's own permission
 * toggles, Read aloud and the way back to its thread. Its pages work as in the
 * main window's pane: their data, files, model and connectors, through the
 * thread that keeps the artifact. Comments, versions and answers to the page's
 * questions stay in the main window.
 */
export function ArtifactWindow({
  id,
  threadId,
  host,
  threadTitle,
}: {
  id: string;
  threadId: string;
  /** The owning thread's host; `null` for this machine. */
  host: string | null;
  /** The owning thread's title as the main window knew it. */
  threadTitle?: string;
}) {
  const capabilities = useDaemonCapabilities(useAttachState());
  const hints = useMemo(() => new Map([[id, threadId]]), [id, threadId]);
  const plans = usePlans([id], hints);
  const entry = plans.plan(id);
  const artifact = entry.plan;
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState('');
  useEffect(() => followChanges(id, threadId), [id, threadId]);
  useEffect(() => void loadHosts().catch(debug('Loading the hosts for an artifact window')), []);
  useFullScreen();
  const title = artifact?.title?.trim() || 'Artifact';
  useEffect(() => titleWindow(title), [title]);
  // Ctrl+W closes the window where no menu bar does it (macOS's File menu closes it there).
  useEffect(() => {
    if (document.documentElement.dataset.mac !== undefined) return;
    const close = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'w') return;
      event.preventDefault();
      void getCurrentWindow().close().catch(debug('Closing an artifact window'));
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);
  const page = artifact && !artifact.trashed ? briefHtmlSource(artifact) : undefined;
  const live = Boolean(page && supportsRichHtmlPreview());

  return (
    <DaemonCapabilities value={capabilities}>
      <FileHost value={host}>
        <FileThread value={threadId}>
          <AppliedThemeMode fail={debug('Applying the theme in an artifact window')} />
          <div className="artifact-window">
            <header className="artifact-window-bar" data-tauri-drag-region>
              <h1 className="artifact-window-title" title={title} data-tauri-drag-region>
                {title}
              </h1>
              <button
                type="button"
                className="brief-bar-owner artifact-window-owner"
                title={
                  threadTitle
                    ? `Open thread in River Pilot: ${threadTitle}`
                    : 'Open its thread in River Pilot'
                }
                onClick={() => void showArtifactThread(artifact?.threadId ?? threadId)}
              >
                <span>{threadTitle ?? 'Its thread'}</span>
                <span aria-hidden="true">↗</span>
              </button>
              <div className="artifact-window-actions">
                <div className="artifact-window-page-controls" ref={setToolbar} />
                {artifact && !artifact.trashed && (
                  <ReadAloudButton
                    owner={artifact.id}
                    lines={() => {
                      const html = page ?? markdownToRichHtml(artifact.text ?? '');
                      return html ? readableLines(html) : [];
                    }}
                    selection={live ? selection : undefined}
                  />
                )}
              </div>
            </header>
            <main className="artifact-window-body">
              {artifact && !artifact.trashed ? (
                live ? (
                  <div className="document-body file-preview html-file-preview rich-html-brief">
                    <RichHtmlBrief
                      briefId={artifact.kind === 'brief' ? artifact.id : undefined}
                      html={page!}
                      title={artifact.title}
                      host={host}
                      toolbar={toolbar}
                      onSelection={setSelection}
                    />
                  </div>
                ) : (
                  <MarkdownArtifact artifact={artifact} page={page} host={host} />
                )
              ) : (
                <ArtifactStatus
                  trashed={artifact?.trashed === true}
                  gone={artifact === null}
                  failed={Boolean(entry.error)}
                  offline={entry.offline === true}
                  retry={() => plans.retry(id)}
                />
              )}
            </main>
          </div>
        </FileThread>
      </FileHost>
    </DaemonCapabilities>
  );
}

function MarkdownArtifact({
  artifact,
  page,
  host,
}: {
  artifact: Artifact;
  page?: string;
  host: string | null;
}) {
  return (
    <div className="document-body plan-preview" tabIndex={0} onCopy={copyRichSelection}>
      {artifact.summary && <p className="plan-overview">{artifact.summary}</p>}
      <div className="markdown">
        <DocumentMarkdown
          text={page ? briefMarkdownFallback(artifact) : (artifact.text ?? '')}
          host={host}
        />
      </div>
    </div>
  );
}

/** What the window says in the artifact's place while it has none to show. */
function ArtifactStatus({
  trashed,
  gone,
  failed,
  offline,
  retry,
}: {
  trashed: boolean;
  gone: boolean;
  failed: boolean;
  offline: boolean;
  retry(): void;
}) {
  const close = () => void getCurrentWindow().close().catch(debug('Closing an artifact window'));
  if (trashed || gone)
    return (
      <div className="artifact-window-status" role="status">
        <p>
          {trashed
            ? 'This artifact is in Trash. Restore it from Artifacts in River Pilot.'
            : 'This artifact is gone. It may have been deleted on its host.'}
        </p>
        <button type="button" onClick={close}>
          Close window
        </button>
      </div>
    );
  if (failed)
    return (
      <div className="artifact-window-status" role="alert">
        <p>
          {offline
            ? 'River Pilot can’t reach the computer that keeps this artifact.'
            : 'This artifact didn’t open.'}
        </p>
        <button type="button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  return (
    <p className="artifact-window-status muted" role="status">
      Opening the artifact…
    </p>
  );
}
