import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { EditorCommands } from './editorCommands';
import { workflow } from './api';
import { DocumentMarkdown } from './DocumentMarkdown';
import { DocumentReaderLayout } from './DocumentOutline';
import { PlanTasks } from './PlanTasks';
import {
  documentViewActions,
  DocumentViewToggle,
  useDocumentView,
  type DocumentMode,
} from './DocumentView';
import type { Artifact, NeedsHuman, PlanTask, Thread } from './types';
import {
  lastSaved,
  saveNow,
  saveReturned,
  savesRunning,
  savesWaiting,
  useDocumentSaves,
} from './documentSaves';
import { workspacePath } from './workspace';
import { fileHost } from './hosts';
import { claimEscape, FileHost, FileThread } from './hooks';
import { useOwnerSupports } from './HostChip';
import { useLaunchCommitted } from './compose';
import { useSubmitting } from './outbox';
import { registerPlanDraft } from './planDrafts';
import { rememberSavedPlan } from './planStore';
import { copyShownRichText } from './contentActions';
import { ContentContextMenu, type ContentContextMenuHandle } from './ContentContextMenu';
import { copyRichSelection, elementRichHtml, markdownToRichHtml } from './richCopy';
import { KeyConfig, pressed } from './keys';
import { DocumentQuote, quoteInMessage, type QuoteTarget } from './QuoteSelection';
import { buildPlanClicked, completePlanClicked, trashPlanClicked } from './planButtons';
import {
  briefHtmlSource,
  briefMarkdownFallback,
  isHtmlBrief,
  readableLines,
  RICH_HTML_BRIEFS_CAPABILITY,
  supportsRichHtmlPreview,
} from './briefHtml';
import { downloadBrief } from './briefDownload';
import { ReadAloudButton } from './ReadAloud';
import { RichHtmlBrief } from './RichHtmlBrief';
import { ShareTrigger } from './SharePopover';
import { useVersion } from './artifactVersions';
import { findAnchor, selectionAnchor, useComments, type ArtifactComment } from './artifactComments';
import { CommentsPanel, CommentsTrigger, type CommentDraft } from './ArtifactComments';
import { getFrameFind, visibleFrameIn } from './frameFind';
import {
  VersionBanner,
  VersionChanges,
  VersionFailed,
  VersionLoading,
  VersionsTrigger,
  type VersionMode,
} from './ArtifactVersions';

const PlanEditor = lazy(() => import('./PlanEditor'));

export function PlanPane(props: {
  thread: Thread;
  plan?: Artifact;
  view(path: string): void;
  /** Where text selected in the preview quotes to; absent with no chat to quote in. */
  quoteTarget?: QuoteTarget;
  /** Opt-in (`config.pageReplies`) enabling interactive Rich HTML brief replies. */
  pageReplies?: boolean;
  /** Needs-you decision cards for two-way linking with inline brief decision cards. */
  needsHuman?: NeedsHuman[];
  /** Whether this tab is currently visible; defaults to true. */
  active?: boolean;
  openPalette(): void;
  saved(plan: Artifact): void;
  trashed(plan: Artifact): void;
  commands: RefObject<EditorCommands | null>;
  viewActions: HTMLDivElement | null;
  /** Right side of the document action row where the brief reply-permission icon and Share trigger portal. */
  documentActions?: HTMLDivElement | null;
  /** Suppresses the Share trigger here when an enclosing `BriefBar` already renders it. */
  hideShare?: boolean;
  changed(dirty: boolean, name: string): void;
}) {
  return (
    <section className="plan-pane">
      {props.plan?.trashed ? (
        <div className="document-body">
          <p>This plan is in Trash. Restore it from the Plans list.</p>
        </div>
      ) : (
        // A plan or brief's links and interactive replies belong to its owning thread and host,
        // even when opened from the global Briefs tab beside another thread in the chat pane.
        <FileHost value={fileHost(props.thread) ?? null}>
          <FileThread value={props.thread.id}>
            <PlanSession {...props} />
          </FileThread>
        </FileHost>
      )}
    </section>
  );
}

type Draft = { revision: number; name: string; overview: string; plan: string; todos: PlanTask[] };
const draftOf = (plan?: Artifact): Draft => ({
  revision: plan?.revision ?? 0,
  name: plan?.title ?? 'Untitled plan',
  overview: plan?.summary ?? '',
  plan: briefHtmlSource(plan) ?? plan?.text ?? '# Plan\n\n',
  todos: plan?.todos ?? [],
});

function PlanSession({
  plan,
  thread,
  view,
  quoteTarget,
  pageReplies = false,
  needsHuman,
  active = true,
  openPalette,
  saved,
  trashed,
  commands,
  viewActions,
  documentActions = null,
  hideShare = false,
  changed,
}: {
  plan?: Artifact;
  thread: Thread;
  view(path: string): void;
  quoteTarget?: QuoteTarget;
  pageReplies?: boolean;
  needsHuman?: NeedsHuman[];
  active?: boolean;
  saved(plan: Artifact): void;
  trashed(plan: Artifact): void;
  commands: RefObject<EditorCommands | null>;
  viewActions: HTMLDivElement | null;
  documentActions?: HTMLDivElement | null;
  hideShare?: boolean;
  changed(dirty: boolean, name: string): void;
  openPalette(): void;
}) {
  const draftOwner = plan?.previousOwners?.[0] ?? thread.id;
  const storageKey = `river-pilot-plan-draft-${draftOwner}-${plan?.id ?? 'new'}`;
  const keys = useContext(KeyConfig);
  const [recovery] = useState(() => localStorage.getItem(storageKey));
  const [draft, setDraftState] = useState<Draft>(() =>
    recovery ? (JSON.parse(recovery) as Draft) : draftOf(plan),
  );
  const currentDraft = useRef(draft);
  const setDraft = (value: Draft) => {
    currentDraft.current = value;
    setDraftState(value);
  };
  const [editing, setEditing] = useState(!plan || !!recovery);
  const [storedMode, storeMode] = useDocumentView(
    `${storageKey}-view`,
    !plan || !!recovery || !['plan', 'brief'].includes(plan.kind) ? 'editor' : 'preview',
  );
  const [local, setLocal] = useState(plan);
  const latest =
    plan &&
    (!local ||
      plan.revision > local.revision ||
      (plan.revision === local.revision &&
        (plan.html !== local.html ||
          plan.recoveredHtml !== local.recoveredHtml ||
          plan.recoveredHtmlRevision !== local.recoveredHtmlRevision)))
      ? plan
      : local;
  const ownerHost = fileHost(thread) ?? null;
  const ownerSubmitting = useSubmitting(thread.id);
  const launchIsCommitted = useLaunchCommitted();
  const replyTarget: QuoteTarget = {
    threadId: thread.id,
    locked: ownerSubmitting || !launchIsCommitted,
  };
  const ownerSupportsRichHtml = useOwnerSupports(thread.host, RICH_HTML_BRIEFS_CAPABILITY);
  const briefArtifact =
    latest?.kind === 'brief' ? latest : plan?.kind === 'brief' ? plan : undefined;
  // Disable persisted brief identity while viewing unsaved/recovered edits so
  // draft scripts cannot overwrite/evict the saved brief's state or send replies
  // stamped with unpersisted bytes.
  const briefId = editing ? undefined : briefArtifact?.id;
  const savedHtmlBrief = briefHtmlSource(latest);
  // Classify editor chrome/mode from the saved artifact so typing or pasting
  // HTML tokens mid-edit never unmounts the active editor or flips its header.
  const isRichHtmlBrief = Boolean(savedHtmlBrief);
  const currentSource = editing ? draft.plan : (savedHtmlBrief ?? latest?.text ?? '');
  const renderHtmlInline = !editing ? isRichHtmlBrief : isHtmlBrief(draft.plan);
  const canRenderInlineHtml = renderHtmlInline && supportsRichHtmlPreview();
  // A plan not yet created opens on its source until the user picks a view.
  const [picked, setPicked] = useState(false);
  const mode = latest || picked ? storedMode : 'editor';
  const setMode = (next: DocumentMode) => {
    setPicked(true);
    storeMode(next);
  };
  const showEditor = mode === 'editor';
  const isPlan = !plan || plan.kind === 'plan';
  // An earlier version shown in place of the current one, kept with the document it is of.
  const [viewed, setViewed] = useState<{ id: string; revision: number }>();
  const viewing =
    viewed && latest && viewed.id === latest.id && viewed.revision < latest.revision
      ? viewed.revision
      : undefined;
  const [versionMode, setVersionMode] = useState<VersionMode>('page');
  const shownVersion = useVersion(thread.id, latest?.id, viewing);
  const version =
    viewing !== undefined && shownVersion.state === 'ready' ? shownVersion.value : undefined;
  const versionPage = briefHtmlSource(version);
  const versionScroller = useRef<HTMLDivElement>(null);
  const versionsButton = useRef<HTMLButtonElement>(null);
  const session = useRef<HTMLDivElement>(null);
  // Comments: the panel beside the document, a comment being written, and the one shown.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState<CommentDraft>();
  const [pageSelection, setPageSelection] = useState('');
  const [activeComment, setActiveComment] = useState<string>();
  const commentsButton = useRef<HTMLButtonElement>(null);
  const commentEntry = useComments(thread.id, latest?.id);
  const commentRanges = useRef(new Map<string, Range>());
  const stopPageFind = useRef<(() => void) | undefined>(undefined);
  const viewVersion = (revision: number | undefined) => {
    if (revision === undefined || !latest) {
      setViewed(undefined);
      // The button that opened the version keeps focus once it closes.
      versionsButton.current?.focus({ preventScroll: true });
    } else setViewed({ id: latest.id, revision });
  };
  const preview = useRef<HTMLDivElement>(null);
  const contentMenu = useRef<ContentContextMenuHandle>(null);
  const previewMarkdown = useMemo(() => {
    if (showEditor || canRenderInlineHtml) return '';
    return renderHtmlInline && latest
      ? briefMarkdownFallback(latest, editing ? draft.plan : undefined)
      : currentSource;
  }, [
    showEditor,
    canRenderInlineHtml,
    renderHtmlInline,
    latest,
    editing,
    draft.plan,
    currentSource,
  ]);
  const previewMarkdownRef = useRef(previewMarkdown);
  useLayoutEffect(() => {
    previewMarkdownRef.current = previewMarkdown;
  }, [previewMarkdown]);
  const [renderedText, setRenderedText] = useState<string>();
  const renderedTextRef = useRef<string | undefined>(undefined);
  const restorePreviewScroll = useCallback(() => {
    if (preview.current)
      preview.current.scrollTop = Number(localStorage.getItem(`${storageKey}-scroll`)) || 0;
  }, [storageKey]);
  useLayoutEffect(() => restorePreviewScroll(), [showEditor, restorePreviewScroll]);
  const [requesting, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const pending = useRef<{ key: string; draft: Draft } | undefined>(
    editing ? { key: storageKey, draft } : undefined,
  );
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancelDraftTimer = useCallback(() => {
    if (draftTimer.current !== undefined) {
      clearTimeout(draftTimer.current);
      draftTimer.current = undefined;
    }
  }, []);
  // The draft is stored a moment after the last edit, and at once whenever a
  // save may read it: while a save is pending, and before an explicit save. Closing stores it too (below).
  useEffect(() => {
    cancelDraftTimer();
    // Synchronous edits, flushes, discards, and saves update `pending.current`
    // and `currentDraft.current` before React flushes passive effects; skip
    // stale effect passes so an older render cannot overwrite a newer draft.
    if (draft !== currentDraft.current) return;
    const latestPending = pending.current;
    if (!editing) {
      if (!latestPending) localStorage.removeItem(storageKey);
      return;
    }
    if (!latestPending || latestPending.key !== storageKey) return;
    draftTimer.current = setTimeout(() => {
      draftTimer.current = undefined;
      const current = pending.current;
      if (current && current.key === storageKey && !savesRunning(storageKey))
        localStorage.setItem(current.key, JSON.stringify(current.draft));
    }, 250);
    return cancelDraftTimer;
  }, [draft, editing, storageKey, cancelDraftTimer]);
  const storeNow = () => {
    cancelDraftTimer();
    if (pending.current)
      localStorage.setItem(pending.current.key, JSON.stringify(pending.current.draft));
  };
  // Saves of this plan run one at a time, in order, and outlast this view:
  // each reads the stored draft when it starts and records its result there,
  // and every view of the plan reloads the draft when a save starts or ends.
  const queued = useDocumentSaves(storageKey, () => {
    cancelDraftTimer();
    const stored = localStorage.getItem(storageKey);
    const result = lastSaved<Artifact>(storageKey);
    if (result) setLocal((local) => (local && local.revision >= result.revision ? local : result));
    if (stored) {
      const next = JSON.parse(stored) as Draft;
      pending.current = { key: storageKey, draft: next };
      setDraft(next);
      setEditing(true);
    } else if (plan) {
      pending.current = undefined;
      if (result) setDraft(draftOf(result));
      setEditing(false);
    }
  });
  const busy = requesting || queued;
  useEffect(() => {
    const preserve = () => {
      cancelDraftTimer();
      if (pending.current)
        localStorage.setItem(pending.current.key, JSON.stringify(pending.current.draft));
    };
    const unregister = registerPlanDraft(storageKey, preserve);
    window.addEventListener('pagehide', preserve);
    return () => {
      unregister();
      window.removeEventListener('pagehide', preserve);
      preserve();
    };
  }, [storageKey, cancelDraftTimer]);
  const change = (patch: Partial<Draft>) => {
    cancelDraftTimer();
    const next = { ...currentDraft.current, ...patch };
    const changed = !latest || JSON.stringify(next) !== JSON.stringify(draftOf(latest));
    pending.current = changed || queued ? { key: storageKey, draft: next } : undefined;
    // While a save runs the draft stays even when it matches the saved plan,
    // so a revert outlasts it.
    if (changed || queued) {
      if (savesRunning(storageKey)) localStorage.setItem(storageKey, JSON.stringify(next));
    } else localStorage.removeItem(storageKey);
    setDraft(next);
    setEditing(changed || queued);
  };
  const discard = () => {
    cancelDraftTimer();
    pending.current = undefined;
    localStorage.removeItem(storageKey);
    setDraft(draftOf(latest));
    setEditing(false);
    setError('');
    setConfirmDiscard(false);
  };
  const dirty = !latest || (editing && JSON.stringify(draft) !== JSON.stringify(draftOf(latest)));
  const conflict = dirty && latest && draft.revision !== latest.revision;
  const working = ['running', 'waiting', 'delegating'].includes(thread.status);
  const completed = latest?.state === 'completed';
  const canBuild =
    isPlan &&
    !!latest &&
    !dirty &&
    !busy &&
    !working &&
    !completed &&
    (showEditor || renderedText === latest.text);
  const savedBrief = latest?.kind === 'brief' ? latest : undefined;
  const notifyChanged = useEffectEvent(changed);
  useEffect(
    () => notifyChanged(dirty, editing ? draft.name : (latest?.title ?? draft.name)),
    [dirty, editing, draft.name, latest?.title, busy, working, completed, canBuild, mode],
  );
  const setCompleted = async () => {
    if (!latest || busy || working || (dirty && !completed)) return;
    setBusy(true);
    setError('');
    try {
      const value = await workflow<Artifact>(thread.id, 'update_plan', {
        id: latest.id,
        revision: latest.revision,
        state: completed ? 'active' : 'completed',
      });
      setLocal(value);
      saved(value);
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };
  const trashPlan = async () => {
    if (!latest || busy || working || dirty) return;
    setBusy(true);
    setError('');
    try {
      const value = await workflow<Artifact>(thread.id, 'trash_plan', {
        id: latest.id,
        revision: latest.revision,
      });
      trashed(value);
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };
  const hasUnresolvedRecovery = Boolean(latest?.recoveredHtml && !latest.html);
  const commitRecovery = (planText: string, format?: 'markdown') => {
    if (!latest?.recoveredHtml || busy) return;
    if (format !== 'markdown' && !ownerSupportsRichHtml) {
      setError(
        "This thread's host does not support saving HTML briefs yet. Update that host before restoring HTML.",
      );
      return;
    }
    const base = editing ? currentDraft.current : draftOf(latest);
    const submitted: Draft = {
      ...base,
      revision: latest.revision,
      name: latest.title,
      overview: latest.summary || latest.title,
      plan: planText,
    };
    storeNow();
    const before = localStorage.getItem(storageKey);
    saveNow(storageKey, async () => {
      setError('');
      try {
        const value = await workflow<Artifact>(thread.id, 'update_note', {
          id: latest.id,
          revision: latest.revision,
          name: submitted.name,
          overview: submitted.overview,
          plan: submitted.plan,
          ...(format ? { format } : {}),
        });
        const after = localStorage.getItem(storageKey);
        const rest = after ? (JSON.parse(after) as Draft) : undefined;
        // Compare against the pre-action stored draft (not `submitted` HTML) so
        // Restore HTML clears the replaced Markdown draft when no intervening
        // edits occurred, while preserving any newer edits typed while saving.
        if (rest && (after !== before || savesWaiting(storageKey))) {
          localStorage.setItem(storageKey, JSON.stringify({ ...rest, revision: value.revision }));
        } else {
          localStorage.removeItem(storageKey);
        }
        saveReturned(storageKey, value);
        rememberSavedPlan(value);
        setLocal(value);
        saved(value);
      } catch (e) {
        setError(String(e));
      }
    });
  };
  const restoreRecoveredHtml = () => {
    if (!latest?.recoveredHtml) return;
    commitRecovery(latest.recoveredHtml);
  };
  const keepRecoveredMarkdown = () => {
    if (!latest?.recoveredHtml) return;
    commitRecovery(editing ? currentDraft.current.plan : latest.text, 'markdown');
  };
  /**
   * Saves the stored draft over the revision it names. The draft left over
   * takes the new revision.
   */
  const saveStored = () => async () => {
    const stored = localStorage.getItem(storageKey);
    if (!stored || !latest) return;
    const submitted = JSON.parse(stored) as Draft;
    // Never submit raw HTML to an owning daemon that lacks `rich_html_briefs`:
    // an older/rolled-back daemon writes `plan` straight into `text` and drops
    // `html`, overwriting the readable Markdown fallback for older readers.
    if (
      !isPlan &&
      latest.kind === 'brief' &&
      isHtmlBrief(submitted.plan) &&
      !ownerSupportsRichHtml
    ) {
      setError(
        "This thread's host does not support saving HTML briefs yet. Update that host before saving HTML edits.",
      );
      return;
    }
    // Require an explicit Restore HTML / Keep Markdown choice before ordinary
    // saves can dismiss an unresolved rollback recovery.
    if (
      !isPlan &&
      latest.kind === 'brief' &&
      hasUnresolvedRecovery &&
      !isHtmlBrief(submitted.plan)
    ) {
      setError('Choose Restore HTML or Keep Markdown before saving edits to this brief.');
      return;
    }
    const explicitMarkdownConversion =
      !isPlan && latest.kind === 'brief' && Boolean(savedHtmlBrief) && !isHtmlBrief(submitted.plan);
    // Saved even when it matches the version this view last knew: after a
    // failed save, the plan may hold another writer's revision, which refuses it.
    setError('');
    try {
      const value = await workflow<Artifact>(thread.id, isPlan ? 'update_plan' : 'update_note', {
        ...submitted,
        overview: submitted.overview || submitted.name,
        id: latest.id,
        ...(explicitMarkdownConversion ? { format: 'markdown' } : {}),
      });
      const after = localStorage.getItem(storageKey);
      const rest = after && (JSON.parse(after) as Draft);
      // The draft stays for a save still waiting, which needs the new revision.
      if (rest && (JSON.stringify(rest) !== JSON.stringify(submitted) || savesWaiting(storageKey)))
        localStorage.setItem(storageKey, JSON.stringify({ ...rest, revision: value.revision }));
      else localStorage.removeItem(storageKey);
      saveReturned(storageKey, value);
      rememberSavedPlan(value);
      setLocal(value);
      saved(value);
    } catch (e) {
      setError(String(e));
    }
  };
  const create = async () => {
    setBusy(true);
    setError('');
    const submitted = currentDraft.current;
    try {
      const value = await workflow<Artifact>(thread.id, 'create_plan', {
        ...submitted,
        overview: submitted.overview || submitted.name,
      });
      const current = currentDraft.current;
      setLocal(value);
      localStorage.setItem(`river-pilot-plan-draft-${draftOwner}-${value.id}-view`, mode);
      if (current && current !== submitted) {
        const next = { ...current, revision: value.revision };
        const key = `river-pilot-plan-draft-${draftOwner}-${value.id}`;
        cancelDraftTimer();
        pending.current = { key, draft: next };
        localStorage.setItem(key, JSON.stringify(next));
        localStorage.removeItem(storageKey);
        setDraft(next);
        setEditing(true);
      } else {
        cancelDraftTimer();
        pending.current = undefined;
        localStorage.removeItem(storageKey);
        setEditing(false);
      }
      saved(value);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  /** An explicit save writes the latest draft; whether a save ran. */
  const persist = () => {
    if (requesting || conflict || !dirty) return false;
    if (!latest) {
      void create();
      return true;
    }
    storeNow();
    saveNow(storageKey, saveStored());
    return true;
  };
  /** Build, on the view's own button or in the tab's menu. */
  const buildClicked = () => buildPlanClicked(() => void build());
  /**
   * Discard edits, in the tab's menu or on a conflict's note, where the
   * first click asks to confirm: every click is the same button's.
   */
  const discardEdits = (confirmed: boolean) => {
    if (confirmed) discard();
    else setConfirmDiscard(true);
  };
  const build = async () => {
    if (!canBuild || !latest) return;
    setBusy(true);
    setError('');
    try {
      await workflow(thread.id, 'build_plan', { id: latest.id, revision: latest.revision });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const toggleTask = async (task: PlanTask) => {
    if (!latest || busy) return;
    setBusy(true);
    setError('');
    try {
      setLocal(
        await workflow<Artifact>(thread.id, 'update_plan', {
          id: latest.id,
          revision: latest.revision,
          todos: (latest.todos ?? []).map((item) =>
            item.id === task.id
              ? { ...item, status: item.status === 'completed' ? 'pending' : 'completed' }
              : item,
          ),
        }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const rename = async (name: string) => {
    if (!name.trim()) throw new Error('Enter a name.');
    if (busy || conflict)
      throw new Error('Resolve the pending save or document conflict before renaming.');
    if (!latest) {
      change({ name: name.trim() });
      return;
    }
    if (!isPlan && latest.kind === 'brief' && Boolean(savedHtmlBrief) && !ownerSupportsRichHtml) {
      throw new Error(
        "This thread's host does not support updating HTML briefs yet. Update that host before renaming an HTML brief.",
      );
    }
    setBusy(true);
    try {
      const value = await workflow<Artifact>(thread.id, isPlan ? 'update_plan' : 'update_note', {
        id: latest.id,
        revision: latest.revision,
        name: name.trim(),
      });
      setLocal(value);
      if (editing) change({ name: value.title, revision: value.revision });
      else setDraft(draftOf(value));
      saved(value);
    } finally {
      setBusy(false);
    }
  };
  useImperativeHandle(commands, (): EditorCommands => ({
    name: editing ? draft.name : (latest?.title ?? draft.name),
    save: persist,
    flushDraft: storeNow,
    rename,
    actions: [
      ...documentViewActions(mode, setMode),
      {
        label: 'Discard changes',
        disabled: !dirty || busy,
        run: () => discardEdits(true),
      },
      ...(isPlan
        ? ([
            {
              label: 'Build plan',
              disabled: !canBuild,
              run: buildClicked,
            },
            {
              label: 'Choose build model…',
              run: () => {
                openPalette();
              },
            },
            {
              label: completed ? 'Reopen plan' : 'Mark plan completed',
              disabled: !latest || busy || working || dirty,
              run: () => completePlanClicked(() => void setCompleted()),
            },
            {
              label: 'Move plan to Trash',
              disabled: !latest || busy || working || dirty,
              run: () => trashPlanClicked(() => void trashPlan()),
            },
          ] satisfies EditorCommands['actions'])
        : []),
    ],
  }));
  const restoreBlocked = !latest
    ? 'This document is not saved yet'
    : dirty
      ? 'Save or discard your edits first'
      : completed
        ? 'Reopen this plan before restoring a version'
        : !isPlan && versionPage && !ownerSupportsRichHtml
          ? "This thread's host can't save HTML artifacts yet"
          : !version
            ? 'Wait for this version to open'
            : undefined;
  /** Saves the version shown as a new current version; the versions between stay kept. */
  const restoreVersion = async () => {
    if (!latest || !version || busy || restoreBlocked) return;
    setBusy(true);
    setError('');
    try {
      const value = await workflow<Artifact>(thread.id, isPlan ? 'update_plan' : 'update_note', {
        id: latest.id,
        revision: latest.revision,
        name: version.title,
        overview: version.summary || version.title,
        plan: versionPage ?? version.text,
        // A page going back to Markdown says so, as a save from the editor does.
        ...(!isPlan && savedHtmlBrief && !versionPage ? { format: 'markdown' } : {}),
      });
      rememberSavedPlan(value);
      setLocal(value);
      setDraft(draftOf(value));
      saved(value);
      viewVersion(undefined);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const openAnchored = useMemo(
    () =>
      'comments' in commentEntry
        ? (commentEntry.comments ?? []).filter(
            (comment) => !comment.replyTo && !comment.resolved && comment.anchor,
          )
        : [],
    [commentEntry],
  );
  const commentsShown = viewing === undefined && !showEditor && !canRenderInlineHtml;
  // Passages with open comments are marked in a rendered Markdown document.
  useEffect(() => {
    commentRanges.current = new Map();
    const root = preview.current?.querySelector<HTMLElement>('.markdown');
    if (!commentsShown || !root || typeof Highlight === 'undefined' || !CSS.highlights) return;
    const marks = (name: string) => {
      let highlight = CSS.highlights.get(name);
      if (!highlight) {
        highlight = new Highlight();
        CSS.highlights.set(name, highlight);
      }
      return highlight;
    };
    const all = marks('artifact-comment');
    const current = marks('artifact-comment-active');
    const added: [Highlight, Range][] = [];
    for (const comment of openAnchored) {
      const range = findAnchor(root, comment.anchor!);
      if (!range) continue;
      commentRanges.current.set(comment.id, range);
      const into = comment.id === activeComment ? current : all;
      into.add(range);
      added.push([into, range]);
    }
    return () => {
      for (const [highlight, range] of added) highlight.delete(range);
    };
  }, [openAnchored, activeComment, commentsShown, renderedText]);
  const commentOnSelection = () => {
    const root = preview.current?.querySelector<HTMLElement>('.markdown');
    const anchor = root ? selectionAnchor(root) : undefined;
    if (!anchor) return;
    setCommentDraft({ anchor });
    setCommentsOpen(true);
  };
  const clearPageFind = () => {
    stopPageFind.current?.();
    stopPageFind.current = undefined;
    const frame = session.current && visibleFrameIn(session.current);
    if (frame) getFrameFind(frame)?.clear();
  };
  /** Shows the passage `comment` is on; false when it is no longer there, undefined when unknown. */
  const locateComment = (comment: ArtifactComment): boolean | undefined => {
    setActiveComment(comment.id);
    if (!comment.anchor) return true;
    const scroller = preview.current;
    const root = scroller?.querySelector<HTMLElement>('.markdown');
    if (scroller && root) {
      const range = findAnchor(root, comment.anchor);
      if (!range) return false;
      const box = scroller.getBoundingClientRect();
      const at = range.getBoundingClientRect();
      scroller.scrollTo({
        top: scroller.scrollTop + at.top - box.top - box.height / 3,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      });
      return true;
    }
    // A page shows it as its find would: the page is another document, reached through its bridge.
    const frame = session.current && visibleFrameIn(session.current);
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
  const closeComments = () => {
    setCommentsOpen(false);
    setActiveComment(undefined);
    clearPageFind();
    commentsButton.current?.focus({ preventScroll: true });
  };
  const tasks = editing ? draft.todos : (latest?.todos ?? []);
  const summary = editing ? draft.overview : latest?.summary;
  const overview = summary && <p className="plan-overview">{summary}</p>;
  const taskList = isPlan && tasks.length > 0 && (
    <PlanTasks
      tasks={tasks}
      disabled={busy || dirty || completed}
      onToggle={(task) => void toggleTask(task)}
    />
  );
  return (
    <div
      ref={session}
      className="plan-session"
      onKeyDown={(event) => {
        // Escape from inside the pane, not from a menu portalled out of it, leaves an earlier version.
        if (
          viewing !== undefined &&
          event.currentTarget.contains(event.target as Node) &&
          claimEscape(event.nativeEvent)
        ) {
          event.stopPropagation();
          viewVersion(undefined);
          return;
        }
        if (pressed(keys, 'save', event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          persist();
        }
        if (pressed(keys, 'build_plan', event.nativeEvent) && canBuild) {
          event.preventDefault();
          event.stopPropagation();
          void build();
        }
      }}
    >
      {viewActions &&
        createPortal(
          <>
            {isPlan && latest && !completed && viewing === undefined && (
              <button
                type="button"
                className="primary plan-build"
                disabled={!canBuild}
                title={
                  dirty
                    ? 'Save changes before building'
                    : working
                      ? 'Wait for the current request to finish'
                      : !showEditor && renderedText !== latest.text
                        ? 'Wait for the latest plan preview to render'
                        : 'Build this saved plan'
                }
                onClick={buildClicked}
              >
                Build
              </button>
            )}
            {latest && latest.revision > 1 && (
              <VersionsTrigger
                buttonRef={versionsButton}
                threadId={thread.id}
                id={latest.id}
                revision={latest.revision}
                viewing={viewing}
                onView={viewVersion}
              />
            )}
            {latest && viewing === undefined && (
              <CommentsTrigger
                buttonRef={commentsButton}
                threadId={thread.id}
                id={latest.id}
                open={commentsOpen}
                onToggle={() => (commentsOpen ? closeComments() : setCommentsOpen(true))}
              />
            )}
            {latest && viewing === undefined && (
              <ReadAloudButton
                owner={latest.id}
                lines={() => {
                  const html = savedHtmlBrief ?? markdownToRichHtml(latest.text ?? '');
                  return html ? readableLines(html) : [];
                }}
                selection={canRenderInlineHtml && !showEditor ? pageSelection : undefined}
              />
            )}
            {viewing === undefined && <DocumentViewToggle mode={mode} onChange={setMode} />}
          </>,
          viewActions,
        )}
      {documentActions &&
        latest &&
        (latest.kind === 'plan' || latest.kind === 'brief') &&
        !hideShare &&
        createPortal(
          <ShareTrigger
            host={thread.host}
            threadId={thread.id}
            threadFlags={thread.flags}
            disabledReason={thread.deleted ? 'Deleted threads cannot be shared' : undefined}
            targetKind={latest.kind === 'brief' ? 'brief' : 'plan'}
            targetRef={latest.id}
            cwd={workspacePath(thread)}
            title={latest.title}
          />,
          documentActions,
        )}
      {latest?.recoveredHtml && !latest.html && (
        <div role="alert" className="plan-warning plan-conflict">
          <span>
            This brief’s Markdown fallback was edited while an older build was running. Its prior
            HTML version (r{latest.recoveredHtmlRevision ?? '?'}) is still available.
          </span>
          <div className="row">
            <button type="button" disabled={busy} onClick={restoreRecoveredHtml}>
              Restore HTML
            </button>
            <button type="button" disabled={busy} onClick={keepRecoveredMarkdown}>
              Keep Markdown
            </button>
          </div>
        </div>
      )}
      {conflict && (
        <div role="alert" className="plan-warning plan-conflict">
          <span>
            {confirmDiscard
              ? 'Discard your unsaved edits and reload the latest saved version?'
              : 'This document changed since you opened it. Copy any edits you want to keep before reloading.'}
          </span>
          <div className="row">
            <button disabled={busy} onClick={() => discardEdits(confirmDiscard)}>
              {confirmDiscard ? 'Confirm discard' : 'Discard edits and reload'}
            </button>
            {confirmDiscard && <button onClick={() => setConfirmDiscard(false)}>Cancel</button>}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="plan-warning">
          {error}
        </p>
      )}
      {viewing !== undefined && latest && (
        <VersionBanner
          threadId={thread.id}
          id={latest.id}
          revision={latest.revision}
          viewing={viewing}
          mode={versionMode}
          onMode={setVersionMode}
          onView={viewVersion}
          onRestore={() => void restoreVersion()}
          restoreBlocked={restoreBlocked}
          restoring={busy}
        />
      )}
      {viewing !== undefined && latest ? (
        shownVersion.state === 'failed' ? (
          <VersionFailed revision={viewing} retry={shownVersion.retry} />
        ) : !version ? (
          <VersionLoading revision={viewing} />
        ) : versionMode === 'changes' ? (
          <VersionChanges
            before={versionPage ?? version.text}
            after={savedHtmlBrief ?? latest.text}
            revision={viewing}
          />
        ) : versionPage && supportsRichHtmlPreview() ? (
          <div className="document-body file-preview html-file-preview rich-html-brief">
            {/* No brief id: an earlier version keeps no page state and sends no replies. */}
            {active && (
              <RichHtmlBrief
                html={versionPage}
                title={version.title}
                host={ownerHost}
                openDocument={view}
                quoteTarget={quoteTarget}
                needsHuman={needsHuman}
              />
            )}
          </div>
        ) : (
          <DocumentReaderLayout
            scroller={versionScroller}
            contentKey={`version:${version.id}:${version.revision}`}
          >
            <div
              className="document-body plan-preview"
              ref={versionScroller}
              tabIndex={0}
              onCopy={copyRichSelection}
            >
              {version.summary && <p className="plan-overview">{version.summary}</p>}
              <div className="markdown">
                <DocumentMarkdown
                  text={versionPage ? briefMarkdownFallback(version) : version.text}
                  cwd={workspacePath(thread)}
                  host={fileHost(thread) ?? null}
                  openDocument={view}
                />
              </div>
            </div>
          </DocumentReaderLayout>
        )
      ) : showEditor ? (
        <div className="plan-source">
          <Suspense fallback={<p role="status">Opening editor…</p>}>
            <PlanEditor
              initialValue={currentSource}
              onChange={(text) => {
                change({ ...(!editing ? draftOf(latest) : {}), plan: text });
              }}
              label={
                isPlan
                  ? 'Plan Markdown'
                  : plan?.kind === 'brief'
                    ? isRichHtmlBrief
                      ? 'Artifact HTML'
                      : 'Artifact Markdown'
                    : 'Note Markdown'
              }
            />
          </Suspense>
        </div>
      ) : canRenderInlineHtml ? (
        <div className="document-body file-preview html-file-preview rich-html-brief">
          {active && (
            <RichHtmlBrief
              briefId={briefId}
              html={currentSource}
              title={editing ? draft.name : (latest?.title ?? draft.name)}
              host={ownerHost}
              openDocument={view}
              quoteTarget={quoteTarget}
              replyTarget={replyTarget}
              pageReplies={pageReplies}
              needsHuman={needsHuman}
              toolbar={documentActions}
              onSelection={setPageSelection}
            />
          )}
        </div>
      ) : (
        <DocumentReaderLayout
          scroller={preview}
          contentKey={`${latest?.id ?? 'new'}:${latest?.revision ?? 0}:${currentSource.length}`}
        >
          <div
            className="document-body plan-preview"
            ref={preview}
            tabIndex={0}
            onCopy={copyRichSelection}
            onContextMenu={(event) => contentMenu.current?.handleContextMenu(event)}
            onScroll={(event) =>
              localStorage.setItem(`${storageKey}-scroll`, String(event.currentTarget.scrollTop))
            }
            onClick={(event) => {
              // A click on a commented passage opens its comment.
              if (!commentRanges.current.size || !document.getSelection()?.isCollapsed) return;
              const { clientX: x, clientY: y } = event;
              for (const [id, range] of commentRanges.current) {
                const hit = [...range.getClientRects()].some(
                  (box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
                );
                if (!hit) continue;
                setActiveComment(id);
                setCommentsOpen(true);
                return;
              }
            }}
          >
            {overview}
            <div className="markdown">
              <DocumentMarkdown
                text={previewMarkdown}
                cwd={workspacePath(thread)}
                host={fileHost(thread) ?? null}
                openDocument={view}
                onReady={(text) => {
                  renderedTextRef.current = text;
                  setRenderedText(text);
                  restorePreviewScroll();
                }}
              />
            </div>
            {taskList}
          </div>
        </DocumentReaderLayout>
      )}
      {viewing === undefined && !showEditor && !canRenderInlineHtml && (
        <>
          <DocumentQuote
            scroller={preview}
            target={quoteTarget}
            comment={latest ? commentOnSelection : undefined}
          />
          <ContentContextMenu
            ref={contentMenu}
            scroller={preview}
            quote={quoteTarget ? (text) => quoteInMessage(quoteTarget.threadId, text) : undefined}
            quoteDisabled={quoteTarget?.locked ?? true}
            documentCopy={
              previewMarkdown.trim()
                ? {
                    label: isPlan
                      ? 'Copy plan'
                      : plan?.kind === 'brief'
                        ? 'Copy artifact'
                        : 'Copy note',
                    copy: (anchor) => {
                      const text = previewMarkdownRef.current;
                      if (!text.trim()) return;
                      const body = preview.current?.querySelector('.markdown') ?? null;
                      const domCurrent =
                        body !== null &&
                        renderedTextRef.current === text &&
                        !body.querySelector('[aria-busy="true"], [role="alert"]');
                      const html = domCurrent ? elementRichHtml(body) : markdownToRichHtml(text);
                      copyShownRichText(text, html, anchor);
                    },
                  }
                : undefined
            }
            extraActions={
              savedBrief
                ? () => [
                    {
                      label: 'Download artifact',
                      run: () => void downloadBrief(savedBrief, preview.current),
                    },
                  ]
                : undefined
            }
            label="Document actions"
          />
        </>
      )}
      {commentsOpen && latest && viewing === undefined && (
        <CommentsPanel
          threadId={thread.id}
          document={{ id: latest.id, title: latest.title, revision: latest.revision }}
          draft={commentDraft}
          onDraft={setCommentDraft}
          pageSelection={canRenderInlineHtml && !showEditor ? pageSelection : undefined}
          active={activeComment}
          sendBlocked={thread.deleted ? 'This thread was deleted' : undefined}
          onLocate={locateComment}
          onClose={closeComments}
        />
      )}
    </div>
  );
}
