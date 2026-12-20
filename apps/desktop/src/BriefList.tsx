import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  briefArchived,
  briefUnread,
  setBriefState,
  setBriefStates,
  useBriefState,
  type BriefTarget,
} from './briefState';
import { ActionMenu, below, belowEnd, type MenuPlace } from './ActionMenu';
import { FolderMenu, FolderPrompt } from './ArtifactFolders';
import { ArtifactGallery, ArtifactViewSwitch } from './ArtifactGallery';
import { ClaudeImportDialog } from './ClaudeImport';
import { importing, useClaudeImport } from './claudeImport';
import {
  artifactFolder,
  artifactFolders,
  artifactPinned,
  placeArtifacts,
  useArtifactPlaces,
  type ArtifactPlace,
} from './artifactPlaces';
import { artifactView } from './artifactView';
import { downloadBrief } from './briefDownload';
import { SaveIcon } from './contentActions';
import { FileList, type FileColumn } from './FileList';
import {
  cancelPrefetchSource,
  prefetchBriefs,
  useBriefSearchBodies,
  type PlanIndex,
  type PrefetchCandidate,
} from './planStore';
import { Timestamp } from './Timestamp';
import type { PlanSummary } from './types';
import { warpAccent } from './warpStyle';

export type BriefFilter = 'all' | 'unread' | 'archived';

/** Which folder the library shows: every folder (`null`), none (''), or one by name. */
type FolderFilter = string | null;
const folderValue = (filter: FolderFilter) =>
  filter === null ? 'all' : filter === '' ? 'none' : `folder:${filter}`;
const folderFromValue = (value: string): FolderFilter =>
  value === 'all' ? null : value === 'none' ? '' : value.slice('folder:'.length);

const EMPTY_SELECTED_KEYS: ReadonlySet<string> = new Set();

/**
 * Gmail-style list of briefs in `index`: clicking a row opens the brief in-place
 * inside the Briefs tab, checkboxes support bulk Archive/Unarchive, Mark
 * read/unread, Pin/Unpin and Move to folder, and inline row icons support Pin,
 * Move to folder, Archive, Download, Link to chat, and Open in new tab. Pinned
 * artifacts lead the list; a folder filter shows one folder at a time.
 */
export function BriefList({
  index,
  error,
  retry,
  threadId,
  hidden,
  open,
  openInNewTab,
  referenceBrief,
  fail,
}: {
  index?: PlanIndex;
  error: string;
  retry(): void;
  threadId: string;
  /** Hides the list while an in-place brief is open so filter, search, sort, and scroll survive Back. */
  hidden?: boolean;
  open(brief: PlanSummary, orderedIds: readonly string[]): void;
  openInNewTab?(brief: PlanSummary, orderedIds: readonly string[]): void;
  referenceBrief?(brief: PlanSummary): void;
  fail?(error: unknown): void;
}) {
  const briefStateVersion = useBriefState();
  const placesVersion = useArtifactPlaces();
  const view = artifactView.use();
  const searchSource = useId();
  const [all, setAll] = useState(true);
  const [filter, setFilter] = useState<BriefFilter>('all');
  const [folderFilter, setFolderFilter] = useState<FolderFilter>(null);
  const [lastActiveFilter, setLastActiveFilter] = useState<'all' | 'unread'>('all');
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const { run: importRun } = useClaudeImport();
  const listRef = useRef<HTMLElement>(null);
  const restoreFocus = () => {
    const root = listRef.current;
    if (!root) return;
    const focusTarget = () => {
      const selectAll = root.querySelector<HTMLInputElement>(
        'input[aria-label="Select all"]:not(:disabled)',
      );
      if (selectAll) {
        selectAll.focus();
        return;
      }
      const activeControl =
        root.querySelector<HTMLElement>(
          '.brief-filters button[aria-pressed="true"], button.brief-archive-toggle[aria-pressed="true"]',
        ) ?? root.querySelector<HTMLElement>('input[type="search"]');
      activeControl?.focus();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusTarget);
    else focusTarget();
  };
  const threads = new Map(index?.threads.map((thread) => [thread.id, thread]));
  const warps = new Map(index?.warps.map((warp) => [warp.id, warp]));
  const warpOf = (brief: PlanSummary) => warps.get(threads.get(brief.threadId)?.warp ?? '');
  const owner = (brief: PlanSummary) => threads.get(brief.threadId)?.title ?? '';
  const targetOf = (brief: PlanSummary): PlanSummary & BriefTarget => {
    const host = brief.host ?? threads.get(brief.threadId)?.host;
    return host ? { ...brief, host } : brief;
  };
  const updateState = (brief: PlanSummary, patch: { unread?: boolean; archived?: boolean }) => {
    void setBriefState(targetOf(brief), patch).catch((err) => fail?.(err));
  };
  const scopedBriefs = useMemo(
    () =>
      index?.plans.filter((plan) => plan.kind === 'brief' && (all || plan.threadId === threadId)) ??
      [],
    [index?.plans, all, threadId],
  );
  const scoped = useMemo(() => {
    void briefStateVersion;
    void placesVersion;
    return scopedBriefs.map((brief) => ({
      brief,
      unread: briefUnread(brief),
      archived: briefArchived(brief),
      pinned: artifactPinned(brief),
      folder: artifactFolder(brief),
    }));
  }, [scopedBriefs, briefStateVersion, placesVersion]);
  const folders = useMemo(() => artifactFolders(scoped.map((item) => item.brief)), [scoped]);
  // A folder that emptied out, or that only other threads use, shows every folder again.
  const shownFolder =
    folderFilter && !folders.some((folder) => folder.name === folderFilter) ? null : folderFilter;
  let activeCount = 0;
  let unreadCount = 0;
  let archivedCount = 0;
  for (const item of scoped) {
    if (shownFolder !== null && item.folder !== shownFolder) continue;
    if (item.archived) archivedCount++;
    else {
      activeCount++;
      if (item.unread) unreadCount++;
    }
  }
  const rows = useMemo(
    () =>
      scoped.filter((item) => {
        if (shownFolder !== null && item.folder !== shownFolder) return false;
        if (filter === 'archived') return item.archived;
        if (item.archived) return false;
        return filter === 'unread' ? item.unread : true;
      }),
    [scoped, filter, shownFolder],
  );
  const searchActive = !hidden && Boolean(searchQuery);
  const { bodies: bodyTextById, recovery: bodyRecovery } = useBriefSearchBodies(
    scopedBriefs,
    searchActive,
  );
  const enqueuedRevisionsRef = useRef<Map<string, string>>(new Map());
  const searchPrefetchActiveRef = useRef(false);
  const lastRecoveryRef = useRef(bodyRecovery);
  const lastScopeRef = useRef('');
  const queueMissingBodies = useEffectEvent((reprioritize: boolean) => {
    const targets: PrefetchCandidate[] = [];
    const enqueued = enqueuedRevisionsRef.current;
    const currentIds = new Set<string>();
    for (const { brief } of rows) {
      currentIds.add(brief.id);
      const indexed = bodyTextById.get(brief.id);
      if (indexed && indexed.revision >= brief.revision) continue;
      const token = `${brief.revision}:${brief.threadId}`;
      if (!reprioritize && enqueued.get(brief.id) === token) continue;
      enqueued.set(brief.id, token);
      targets.push({
        id: brief.id,
        revision: brief.revision,
        threadId: brief.threadId,
        allowLegacyFallback: true,
      });
    }
    for (const id of enqueued.keys()) {
      if (!currentIds.has(id)) enqueued.delete(id);
    }
    if (targets.length > 0) {
      searchPrefetchActiveRef.current = true;
      prefetchBriefs(targets, searchSource);
    }
  });
  useEffect(() => {
    if (!searchActive) {
      enqueuedRevisionsRef.current.clear();
      lastScopeRef.current = '';
      if (searchPrefetchActiveRef.current) {
        searchPrefetchActiveRef.current = false;
        cancelPrefetchSource(searchSource);
      }
      return;
    }
    const scope = `${filter}:${all ? 1 : 0}:${threadId}`;
    const reprioritize = lastScopeRef.current !== '' && lastScopeRef.current !== scope;
    const recovered = lastRecoveryRef.current !== bodyRecovery;
    lastScopeRef.current = scope;
    lastRecoveryRef.current = bodyRecovery;
    if (recovered) enqueuedRevisionsRef.current.clear();
    queueMissingBodies(reprioritize);
  }, [searchActive, rows, bodyRecovery, filter, all, threadId, searchSource]);
  useEffect(
    () => () => {
      enqueuedRevisionsRef.current.clear();
      if (searchPrefetchActiveRef.current) {
        searchPrefetchActiveRef.current = false;
        cancelPrefetchSource(searchSource);
      }
    },
    [searchSource],
  );
  type BriefRow = (typeof scoped)[number];
  // The folder menu, the new-folder prompt and the tile menu, with the rows they act on.
  const [folderMenu, setFolderMenu] = useState<{ at: MenuPlace; rows: readonly BriefRow[] }>();
  const [folderPrompt, setFolderPrompt] = useState<{ at: MenuPlace; rows: readonly BriefRow[] }>();
  const [tileMenu, setTileMenu] = useState<{ at: MenuPlace; row: BriefRow }>();
  const place = (targets: readonly BriefRow[], change: ArtifactPlace) => {
    void placeArtifacts(
      targets.map(({ brief }) => targetOf(brief)),
      change,
    ).catch((err) => fail?.(err));
  };
  const sharedFolder = (targets: readonly BriefRow[]) =>
    targets.every((item) => item.folder === targets[0]?.folder) ? targets[0]?.folder : undefined;
  // Intersect selection with currently visible rows so switching filters or thread scope
  // can never bulk-mutate hidden briefs.
  const selectedVisibleKeys = useMemo(() => {
    if (selectedIds.size === 0) return EMPTY_SELECTED_KEYS;
    const visible = new Set<string>();
    for (const item of rows) {
      if (selectedIds.has(item.brief.id)) visible.add(item.brief.id);
    }
    return visible;
  }, [rows, selectedIds]);
  const selectFilter = (next: BriefFilter) => {
    if (next !== 'archived') setLastActiveFilter(next);
    setFilter(next);
    setSelectedIds(new Set());
  };
  const toggleRowSelection = ({ brief }: BriefRow) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(brief.id)) next.delete(brief.id);
      else next.add(brief.id);
      return next;
    });
  };
  const toggleAllVisible = (visibleRows: readonly BriefRow[], checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const { brief } of visibleRows) {
        if (checked) next.add(brief.id);
        else next.delete(brief.id);
      }
      return next;
    });
  };
  const bulkPlace = (targets: readonly BriefRow[], change: ArtifactPlace) => {
    place(targets, change);
    setSelectedIds(new Set());
    restoreFocus();
  };
  const bulkUpdate = (
    targets: readonly BriefRow[],
    patch: { unread?: boolean; archived?: boolean },
  ) => {
    const toUpdate: BriefTarget[] = [];
    for (const item of targets) {
      const needsUnread = patch.unread !== undefined && item.unread !== patch.unread;
      const needsArchived = patch.archived !== undefined && item.archived !== patch.archived;
      if (needsUnread || needsArchived) toUpdate.push(targetOf(item.brief));
    }
    if (toUpdate.length > 0) {
      void setBriefStates(toUpdate, patch).catch((err) => fail?.(err));
    }
    setSelectedIds(new Set());
    restoreFocus();
  };
  const columns: FileColumn<BriefRow>[] = [
    {
      id: 'warp',
      label: 'Warp',
      width: '104px',
      value: ({ brief }) => warpOf(brief)?.name,
      cell: ({ brief }) => {
        const warp = warpOf(brief);
        return warp ? (
          <span
            className="warp-tag"
            title={warp.name}
            style={{ '--warp': warpAccent(warp) } as CSSProperties}
          >
            {warp.name}
          </span>
        ) : (
          <span className="muted" title="No warp">
            —
          </span>
        );
      },
    },
    {
      id: 'thread',
      label: 'Thread',
      width: '116px',
      value: ({ brief }) => owner(brief) || undefined,
      cell: ({ brief, unread }) => {
        const name = owner(brief);
        return name ? (
          <span className={`brief-thread${unread ? ' is-unread' : ''}`} title={name}>
            {name}
          </span>
        ) : (
          <span className="muted" title="Unknown thread">
            —
          </span>
        );
      },
    },
    {
      id: 'title',
      label: 'Title',
      value: ({ brief }) => brief.title,
      cell: ({ brief, unread }) => {
        const subtitle = [brief.summary, owner(brief)].filter(Boolean).join('\n');
        return (
          <span className="brief-title-cell" title={subtitle || brief.title}>
            {unread && <span className="brief-unread-dot" aria-hidden="true" />}
            <span className={`brief-title${unread ? ' is-unread' : ''}`}>{brief.title}</span>
          </span>
        );
      },
    },
    ...(folders.length > 0
      ? [
          {
            id: 'folder',
            label: 'Folder',
            width: '116px',
            value: ({ folder }: BriefRow) => folder || undefined,
            cell: ({ folder }: BriefRow) =>
              folder ? (
                <span className="brief-folder" title={folder}>
                  {folder}
                </span>
              ) : (
                <span className="muted" title="Not in a folder">
                  —
                </span>
              ),
          },
        ]
      : []),
    {
      id: 'at',
      label: 'Time',
      width: '124px',
      descending: true,
      value: ({ brief }) => {
        const parsed = Date.parse(brief.at);
        return Number.isFinite(parsed) ? parsed : brief.at;
      },
      cell: ({ brief }) => <Timestamp at={brief.at} format="datetime" />,
    },
  ];
  const activeFilters: Array<{ id: 'all' | 'unread'; label: string; count: number }> = [
    { id: 'all', label: 'All', count: activeCount },
    { id: 'unread', label: 'Unread', count: unreadCount },
  ];
  const actionCount = 4 + (referenceBrief ? 1 : 0) + (openInNewTab ? 1 : 0);
  return (
    <section
      ref={listRef}
      className={`document-body brief-list${folders.length > 0 ? ' has-folders' : ''}`}
      aria-label="Artifacts list"
      hidden={hidden}
    >
      <header className="index-heading">
        <div>
          <h1>
            <svg className="brief-index-icon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 2h7l3 3v13H5z M8 8h4 M8 11h4 M8 14h2" />
            </svg>
            Artifacts
          </h1>
        </div>
        <div className="brief-heading-tools">
          <button
            type="button"
            className="claude-import-open"
            aria-haspopup="dialog"
            aria-busy={importing(importRun)}
            onClick={() => setImportOpen(true)}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M8 2.5v7.5M4.8 7 8 10.2 11.2 7M3 12.5h10" />
            </svg>
            {importing(importRun) ? 'Importing from claude.ai…' : 'Import from claude.ai'}
          </button>
          {index && <ArtifactViewSwitch />}
        </div>
      </header>
      {error && (
        <div className="plan-load-error" role="alert">
          <p>Couldn't load the artifacts list: {error}</p>
          <button type="button" onClick={retry}>
            Retry
          </button>
        </div>
      )}
      {!!index?.unreachable?.length && (
        <p className="muted" role="status">
          {index.unreachable.map((host) => (
            <span key={host.name} title={host.error}>
              {host.name} unreachable; its artifacts are not listed.{' '}
            </span>
          ))}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </p>
      )}
      {!index && !error && <p role="status">Loading artifacts…</p>}
      {index && (
        <FileList
          label="Artifacts"
          hidden={hidden}
          rows={rows}
          columns={columns}
          preferenceKey="river-pilot-brief-hidden-columns"
          defaultSort="at"
          rowKey={({ brief }) => brief.id}
          rowLabel={({ brief, unread }) => (unread ? `${brief.title} (unread)` : brief.title)}
          rowClassName={({ brief, unread }) => {
            const classes: string[] = [];
            if (unread) classes.push('brief-unread');
            if (selectedVisibleKeys.has(brief.id)) classes.push('brief-selected');
            return classes.length ? classes.join(' ') : undefined;
          }}
          searchText={({ brief, folder }) =>
            [brief.title, brief.summary, owner(brief), warpOf(brief)?.name, folder].join(' ')
          }
          pinned={(row) => row.pinned}
          bodySearchLower={({ brief }) => {
            const indexed = bodyTextById.get(brief.id);
            return indexed && indexed.revision >= brief.revision ? indexed.lower : undefined;
          }}
          onQueryChange={setSearchQuery}
          grid={
            view === 'gallery'
              ? (matching) => (
                  <ArtifactGallery
                    rows={matching}
                    label="Artifacts"
                    brief={(row) => row.brief}
                    unread={(row) => row.unread}
                    pinned={(row) => row.pinned}
                    owner={(row) => owner(row.brief)}
                    menu={(row, at) => setTileMenu({ at, row })}
                    open={({ brief }, ordered, options) => {
                      const ids = ordered.map((entry) => entry.brief.id);
                      if (options?.newTab && openInNewTab) openInNewTab(brief, ids);
                      else open(brief, ids);
                    }}
                  />
                )
              : undefined
          }
          open={({ brief }, ordered, options) => {
            const ids = ordered.map((entry) => entry.brief.id);
            if (options?.newTab && openInNewTab) {
              openInNewTab(brief, ids);
              return;
            }
            open(brief, ids);
          }}
          selection={{
            selectedKeys: selectedVisibleKeys,
            onToggle: toggleRowSelection,
            onToggleAll: toggleAllVisible,
            bar: (visibleSelected) => {
              const hasUnread = visibleSelected.some((item) => item.unread);
              const hasRead = visibleSelected.some((item) => !item.unread);
              const hasUnpinned = visibleSelected.some((item) => !item.pinned);
              const hasPinned = visibleSelected.some((item) => item.pinned);
              return (
                <div
                  className="brief-bulk-actions"
                  role="group"
                  aria-label="Selected artifact actions"
                >
                  <span className="brief-bulk-count">{visibleSelected.length} selected</span>
                  <button
                    type="button"
                    className="brief-bulk-button"
                    onClick={() => bulkUpdate(visibleSelected, { archived: filter !== 'archived' })}
                  >
                    {filter === 'archived' ? 'Unarchive' : 'Archive'}
                  </button>
                  {hasUnread && (
                    <button
                      type="button"
                      className="brief-bulk-button"
                      onClick={() => bulkUpdate(visibleSelected, { unread: false })}
                    >
                      Mark read
                    </button>
                  )}
                  {hasRead && (
                    <button
                      type="button"
                      className="brief-bulk-button"
                      onClick={() => bulkUpdate(visibleSelected, { unread: true })}
                    >
                      Mark unread
                    </button>
                  )}
                  {hasUnpinned && (
                    <button
                      type="button"
                      className="brief-bulk-button"
                      onClick={() => bulkPlace(visibleSelected, { pinned: true })}
                    >
                      Pin
                    </button>
                  )}
                  {hasPinned && (
                    <button
                      type="button"
                      className="brief-bulk-button"
                      onClick={() => bulkPlace(visibleSelected, { pinned: false })}
                    >
                      Unpin
                    </button>
                  )}
                  <button
                    type="button"
                    className="brief-bulk-button"
                    aria-haspopup="menu"
                    aria-expanded={!!folderMenu && folderMenu.rows === visibleSelected}
                    onClick={(event) =>
                      setFolderMenu({ at: below(event.currentTarget), rows: visibleSelected })
                    }
                  >
                    Move to folder
                  </button>
                  <button
                    type="button"
                    className="brief-bulk-clear"
                    aria-label="Clear selection"
                    title="Clear selection"
                    onClick={() => {
                      setSelectedIds(new Set());
                      restoreFocus();
                    }}
                  >
                    Clear
                  </button>
                </div>
              );
            },
          }}
          actionsWidth={`${actionCount * 26 + 8}px`}
          actions={(row, ordered) => {
            const { brief, archived, pinned, folder } = row;
            return (
              <div className="brief-row-actions">
                <button
                  type="button"
                  className={`brief-row-icon${pinned ? ' active' : ''}`}
                  aria-label={pinned ? `Unpin ${brief.title}` : `Pin ${brief.title}`}
                  title={pinned ? 'Unpin' : 'Pin to top'}
                  onClick={() => place([row], { pinned: !pinned })}
                >
                  <PinIcon pinned={pinned} />
                </button>
                <button
                  type="button"
                  className="brief-row-icon"
                  aria-label={`Move ${brief.title} to a folder`}
                  title={folder ? `In ${folder}: move to another folder` : 'Move to folder'}
                  aria-haspopup="menu"
                  aria-expanded={folderMenu?.rows[0] === row && folderMenu.rows.length === 1}
                  onClick={(event) =>
                    setFolderMenu({ at: belowEnd(event.currentTarget), rows: [row] })
                  }
                >
                  <FolderIcon />
                </button>
                <button
                  type="button"
                  className={`brief-row-icon${archived ? ' active' : ''}`}
                  aria-label={archived ? `Unarchive ${brief.title}` : `Archive ${brief.title}`}
                  title={archived ? 'Unarchive' : 'Archive'}
                  onClick={() => updateState(brief, { archived: !archived })}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path
                      d="M2.5 3.5h11v2.4h-11V3.5Zm1 2.4h9v6.6a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1V5.9Z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinejoin="round"
                    />
                    <path
                      d={archived ? 'M8 11.4V7.8m0 0-1.6 1.6M8 7.8l1.6 1.6' : 'M6.3 8.8h3.4'}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  className="brief-row-icon"
                  aria-label={`Download ${brief.title}`}
                  title="Download"
                  onClick={(event) => void downloadBrief(brief, event.currentTarget, fail)}
                >
                  <SaveIcon />
                </button>
                {referenceBrief && (
                  <button
                    type="button"
                    className="brief-row-icon"
                    aria-label={`Link ${brief.title} to chat`}
                    title="Link to chat"
                    onClick={() => referenceBrief(brief)}
                  >
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                      <path
                        d="M6.6 9.4 9.4 6.6m-4.2.5-1.3 1.3a2.2 2.2 0 1 0 3.1 3.1l1.3-1.3m-.6-5.3L9 3.6a2.2 2.2 0 1 1 3.1 3.1l-1.3 1.3"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
                {openInNewTab && (
                  <button
                    type="button"
                    className="brief-row-icon"
                    aria-label={`Open ${brief.title} in new tab`}
                    title="Open in new tab"
                    onClick={() =>
                      openInNewTab(
                        brief,
                        ordered.map((entry) => entry.brief.id),
                      )
                    }
                  >
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                      <path
                        d="M9.5 2.5h4v4M13.3 2.7 7.8 8.2M12.5 8.8v3.7a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.7"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            );
          }}
          toolbar={
            <>
              <div className="brief-filters" role="group" aria-label="Artifact filter">
                {activeFilters.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={filter === item.id ? 'active' : undefined}
                    aria-pressed={filter === item.id}
                    onClick={() => selectFilter(item.id)}
                  >
                    {item.label}
                    {item.count > 0 && <span className="brief-filter-count">{item.count}</span>}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`brief-archive-toggle${filter === 'archived' ? ' active' : ''}`}
                aria-pressed={filter === 'archived'}
                onClick={() => selectFilter(filter === 'archived' ? lastActiveFilter : 'archived')}
              >
                Archived
                {archivedCount > 0 && <span className="brief-filter-count">{archivedCount}</span>}
              </button>
              {folders.length > 0 && (
                <label
                  className="brief-folder-filter"
                  data-active={shownFolder !== null || undefined}
                >
                  <FolderIcon />
                  <select
                    aria-label="Folder"
                    value={folderValue(shownFolder)}
                    onChange={(event) => {
                      setFolderFilter(folderFromValue(event.target.value));
                      setSelectedIds(new Set());
                    }}
                  >
                    <option value="all">All folders</option>
                    {folders.map((folder) => (
                      <option key={folder.name} value={folderValue(folder.name)}>
                        {folder.name}
                      </option>
                    ))}
                    <option value="none">Not in a folder</option>
                  </select>
                  <svg className="brief-folder-chevron" viewBox="0 0 12 12" aria-hidden="true">
                    <path
                      d="M3 4.5 6 7.5l3-3"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </label>
              )}
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={all}
                  onChange={() => {
                    setAll(!all);
                    setSelectedIds(new Set());
                  }}
                />
                All threads
              </label>
            </>
          }
          empty={
            filter === 'unread' ? (
              shownFolder ? (
                `No unread artifacts in ${shownFolder}.`
              ) : (
                'No unread artifacts.'
              )
            ) : filter === 'archived' ? (
              shownFolder ? (
                `No archived artifacts in ${shownFolder}.`
              ) : (
                'No archived artifacts.'
              )
            ) : shownFolder === '' ? (
              'Every artifact here is in a folder.'
            ) : shownFolder ? (
              `${shownFolder} has no artifacts here.`
            ) : all ? (
              <>
                No artifacts yet.{' '}
                <button
                  type="button"
                  className="claude-import-link"
                  onClick={() => setImportOpen(true)}
                >
                  Import yours from claude.ai
                </button>
              </>
            ) : (
              'This thread has no artifacts.'
            )
          }
        />
      )}
      {folderMenu && (
        <FolderMenu
          at={folderMenu.at}
          folders={folders.map((folder) => folder.name)}
          current={sharedFolder(folderMenu.rows)}
          close={() => setFolderMenu(undefined)}
          choose={(folder) => {
            const { rows: targets } = folderMenu;
            if (targets.length > 1) bulkPlace(targets, { folder });
            else place(targets, { folder });
          }}
          create={() => setFolderPrompt(folderMenu)}
        />
      )}
      {folderPrompt && (
        <FolderPrompt
          at={folderPrompt.at}
          count={folderPrompt.rows.length}
          close={() => setFolderPrompt(undefined)}
          submit={(folder) => {
            const { rows: targets } = folderPrompt;
            if (targets.length > 1) bulkPlace(targets, { folder });
            else place(targets, { folder });
          }}
        />
      )}
      {importOpen && <ClaudeImportDialog threadId={threadId} close={() => setImportOpen(false)} />}
      {tileMenu && (
        <ActionMenu
          at={tileMenu.at}
          label={tileMenu.row.brief.title}
          close={() => setTileMenu(undefined)}
          actions={[
            {
              label: tileMenu.row.pinned ? 'Unpin' : 'Pin to top',
              run: () => place([tileMenu.row], { pinned: !tileMenu.row.pinned }),
            },
            {
              label: 'Move to folder…',
              run: () => setFolderMenu({ at: tileMenu.at, rows: [tileMenu.row] }),
            },
            {
              label: tileMenu.row.archived ? 'Unarchive' : 'Archive',
              separator: true,
              run: () => updateState(tileMenu.row.brief, { archived: !tileMenu.row.archived }),
            },
          ]}
        />
      )}
    </section>
  );
}

/** A pushpin; filled while pinned. */
function PinIcon({ pinned }: { pinned: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M6.3 2.5h3.4v3.3l2 2.7H4.3l2-2.7V2.5Z"
        fill={pinned ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M8 8.5v5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** A folder, as the library's folder controls show it. */
function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M2.5 4.6v7.4a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V6.6a1 1 0 0 0-1-1H8.1L6.7 3.6H3.5a1 1 0 0 0-1 1Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}
