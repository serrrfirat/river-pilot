import { Fzf, extendedMatch } from 'fzf';
import {
  Fragment,
  memo,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useDismiss } from './hooks';
import { imeKey } from './keys';
import './fileList.css';

/** `id` is a stable preference key. `value` sorts independently of the cell's display. */
export interface FileColumn<T> {
  id: string;
  label: string;
  value(row: T): string | number | undefined;
  cell(row: T): ReactNode;
  width?: string;
  descending?: boolean;
}

/** A searchable document index. Search covers `searchText`, even for hidden columns.
 * `section` moves a row to a collapsed secondary list, e.g. Trash. `detail` spans the row.
 * Give each view its own `preferenceKey`; `defaultSort` names one of its columns.
 */
export interface FileListProps<T> {
  label: string;
  rows: readonly T[];
  columns: FileColumn<T>[];
  preferenceKey: string;
  defaultSort: string;
  rowKey(row: T): string;
  rowLabel(row: T): string;
  searchText(row: T): string;
  /** Optional pre-lowercased long-form body text (`undefined` while still unloaded)
   * matched by exact case-insensitive tokens (avoiding fuzzy subsequence false positives). */
  bodySearchLower?(row: T): string | undefined;
  /** Notified whenever the trimmed search query changes. */
  onQueryChange?(query: string): void;
  open(row: T, orderedRows: readonly T[], options?: { newTab?: boolean }): void;
  toolbar?: ReactNode;
  summary?(matches: T[]): ReactNode;
  actions?(row: T, orderedRows: readonly T[]): ReactNode;
  actionsWidth?: string;
  selection?: {
    selectedKeys: ReadonlySet<string>;
    onToggle(row: T): void;
    onToggleAll(visibleRows: readonly T[], checked: boolean): void;
    /** Rendered in each table's header row with that table's selected rows. */
    bar?(selectedRowsInTable: readonly T[]): ReactNode;
  };
  detail?(row: T): ReactNode;
  section?(row: T): string | undefined;
  rowClassName?(row: T): string | undefined;
  /** Lays the matching rows out some other way than the table, such as tiles; the search,
   * sort and toolbar stay. Rows in a `section` keep their table. */
  grid?(rows: T[]): ReactNode;
  /** Rows it marks stay above the rest whatever the sort; a search by relevance keeps its own
   * order. A rule under the last marked row sets them apart. */
  pinned?(row: T): boolean;
  /** While hidden, skips row sorting, filtering, and cell formatting while preserving list state. */
  hidden?: boolean;
  empty: ReactNode;
}

const MIN_COLUMN_WIDTH = 64;
const MAX_COLUMN_WIDTH = 600;

function readWidths(key: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(`${key}-widths`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const result: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) result[id] = value;
    }
    return result;
  } catch {
    return {};
  }
}

const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const FileCell = memo(function FileCell<T>({ column, row }: { column: FileColumn<T>; row: T }) {
  return column.cell(row);
}) as <T>(props: { column: FileColumn<T>; row: T }) => ReactNode;

function FileListContent<T>(p: FileListProps<T>) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState(p.defaultSort);
  // A column can leave the list (an optional one whose data is gone); its sort falls back.
  const column =
    p.columns.find((c) => c.id === sort) ?? p.columns.find((c) => c.id === p.defaultSort)!;
  const [desc, setDesc] = useState(!!column.descending);
  const [byScore, setByScore] = useState(true);
  const [hiddenColumns, setHiddenColumns] = useState(() =>
    (localStorage.getItem(p.preferenceKey) ?? '').split(','),
  );
  const [widths, setWidths] = useState<Record<string, number>>(() => readWidths(p.preferenceKey));
  const stopDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopDrag.current?.(), []);
  const saveWidths = (next: Record<string, number>) => {
    setWidths(next);
    try {
      if (Object.keys(next).length)
        localStorage.setItem(`${p.preferenceKey}-widths`, JSON.stringify(next));
      else localStorage.removeItem(`${p.preferenceKey}-widths`);
    } catch {
      // Ignore storage quota errors during resize.
    }
  };
  const startResize = (columnId: string, event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    stopDrag.current?.();
    const handle = event.currentTarget;
    const header = handle.closest('th');
    if (!header) return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = header.getBoundingClientRect().width || widths[columnId] || 120;
    let latest = widths;
    let frame = 0;
    try {
      handle.setPointerCapture?.(pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointer id.
    }
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    const flush = () => {
      frame = 0;
      setWidths(latest);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const clamped = Math.round(
        Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, startWidth + (e.clientX - startX))),
      );
      latest = { ...latest, [columnId]: clamped };
      if (!frame) frame = window.requestAnimationFrame(flush);
    };
    let active = true;
    const stop = (persist: boolean) => {
      if (!active) return;
      active = false;
      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      document.body.style.userSelect = previousSelect;
      try {
        if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {
        // Ignore release errors if element detached.
      }
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
      handle.removeEventListener('lostpointercapture', onLostCapture);
      stopDrag.current = undefined;
      if (persist) saveWidths(latest);
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId === pointerId) stop(true);
    };
    const onCancel = (e: PointerEvent) => {
      if (e.pointerId === pointerId) stop(true);
    };
    const onBlur = () => stop(true);
    const onLostCapture = () => stop(true);
    stopDrag.current = () => stop(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    handle.addEventListener('lostpointercapture', onLostCapture);
  };
  const visible = useMemo(
    () => p.columns.filter((c) => !hiddenColumns.includes(c.id)),
    [p.columns, hiddenColumns],
  );
  // Only fixed-width columns to the left of the flexible column resize intuitively
  // from their right edge; columns to the right (like Time) would grow leftward.
  const flexIndex = visible.findIndex((c) => c.width === undefined);
  const canResize = (c: FileColumn<T>, index: number) =>
    c.width !== undefined && (flexIndex < 0 ? index < visible.length - 1 : index < flexIndex);
  const [choosing, setChoosing] = useState(false);
  // Keep the controlled input responsive while the deferred search catches up.
  // Non-search actions always use current rows, so their feedback is never deferred.
  const deferredQuery = useDeferredValue(query);
  const deferredByScore = useDeferredValue(byScore);
  const picker = useRef<HTMLDivElement>(null);
  useDismiss(choosing, picker, () => setChoosing(false));
  const term = deferredQuery.trim();
  const notifyQueryChange = useEffectEvent((next: string) => p.onQueryChange?.(next));
  useEffect(() => {
    notifyQueryChange(term);
  }, [term]);
  const sorted = useMemo(
    () =>
      [...p.rows].sort((a, b) => {
        const x = column.value(a);
        const y = column.value(b);
        if (x === undefined || y === undefined)
          return Number(x === undefined) - Number(y === undefined);
        return (
          (desc ? -1 : 1) *
          (typeof x === 'number' && typeof y === 'number'
            ? x - y
            : collate.compare(String(x), String(y)))
        );
      }),
    [p.rows, column, desc],
  );
  const pinned = p.pinned;
  const matches = useMemo(
    () =>
      pinned
        ? [...sorted.filter((row) => pinned(row)), ...sorted.filter((row) => !pinned(row))]
        : sorted,
    [sorted, pinned],
  );
  const hasSearch = query.trim().length > 0;
  const searchText = p.searchText;
  const bodySearchLower = p.bodySearchLower;
  const ranked = useMemo(() => {
    if (!term) return matches;
    const metaHits = new Fzf(
      matches.map((row) => ({ row, text: searchText(row) })),
      {
        selector: (entry) => entry.text,
        match: extendedMatch,
        casing: 'case-insensitive',
        sort: deferredByScore,
      },
    )
      .find(term)
      .map(({ item }) => item.row);
    if (!bodySearchLower) return metaHits;
    type TermBranch = {
      negated: boolean;
      prefix: boolean;
      suffix: boolean;
      token: string;
      rawPositive: string;
    };
    const groups: TermBranch[][] = [];
    let expectOr = false;
    for (const raw of term.toLowerCase().split(/\s+/)) {
      if (!raw) continue;
      if (raw === '|') {
        if (groups.length > 0) expectOr = true;
        continue;
      }
      const negated = raw.startsWith('!');
      let body = negated ? raw.slice(1) : raw;
      const rawPositive = body;
      if (body.startsWith("'")) body = body.slice(1);
      const prefix = body.startsWith('^');
      if (prefix) body = body.slice(1);
      const suffix = body.endsWith('$');
      if (suffix) body = body.slice(0, -1);
      if (!body) continue;
      const branch: TermBranch = { negated, prefix, suffix, token: body, rawPositive };
      if (expectOr && groups.length > 0) {
        groups[groups.length - 1].push(branch);
        expectOr = false;
      } else {
        groups.push([branch]);
      }
    }
    const matchesExact = (text: string, { prefix, suffix, token }: TermBranch): boolean =>
      prefix && suffix
        ? text === token
        : prefix
          ? text.startsWith(token)
          : suffix
            ? text.endsWith(token)
            : text.includes(token);
    const hasNegation = groups.some((group) => group.some((branch) => branch.negated));
    const groupMatchesExact = (
      group: readonly TermBranch[],
      metaLower: string,
      bodyLower: string | undefined,
    ) =>
      group.some((branch) =>
        branch.negated
          ? bodyLower !== undefined &&
            !matchesExact(metaLower, branch) &&
            !matchesExact(bodyLower, branch)
          : matchesExact(metaLower, branch) ||
            (bodyLower !== undefined && matchesExact(bodyLower, branch)),
      );
    const metaHitSet = new Set(metaHits);
    const branchMatchesForMetaHit = (
      branch: TermBranch,
      metaLower: string,
      bodyLower: string | undefined,
    ): boolean => {
      if (branch.negated) {
        // Fail closed while the body is unloaded so excluded briefs cannot slip in before loading finishes.
        return (
          bodyLower !== undefined &&
          !matchesExact(metaLower, branch) &&
          !matchesExact(bodyLower, branch)
        );
      }
      if (
        matchesExact(metaLower, branch) ||
        (bodyLower !== undefined && matchesExact(bodyLower, branch))
      )
        return true;
      // Preserve fuzzy metadata matches for positive branches inside OR groups.
      return (
        new Fzf([metaLower], {
          match: extendedMatch,
          casing: 'case-insensitive',
          sort: false,
        }).find(branch.rawPositive).length > 0
      );
    };
    const filteredMetaHits = hasNegation
      ? metaHits.filter((row) => {
          const metaLower = searchText(row).toLowerCase();
          const bodyLower = bodySearchLower!(row);
          return groups.every((group) =>
            group.some((branch) => branchMatchesForMetaHit(branch, metaLower, bodyLower)),
          );
        })
      : metaHits;
    const matched = new Set(filteredMetaHits);
    const bodyHits: T[] = [];
    if (groups.length > 0) {
      for (const row of matches) {
        if (matched.has(row) || (hasNegation && metaHitSet.has(row))) continue;
        const bodyLower = bodySearchLower(row);
        if (bodyLower === undefined) continue;
        const metaLower = searchText(row).toLowerCase();
        if (groups.every((group) => groupMatchesExact(group, metaLower, bodyLower))) {
          matched.add(row);
          bodyHits.push(row);
        }
      }
    }
    if (deferredByScore) return [...filteredMetaHits, ...bodyHits];
    return matches.filter((row) => matched.has(row));
  }, [matches, term, deferredByScore, searchText, bodySearchLower]);
  const searching = query.trim() !== term || (!!term && byScore !== deferredByScore);
  const displayedRows = searching ? [] : ranked;
  const groups = new Map<string, T[]>([['', []]]);
  for (const row of displayedRows) {
    const group = p.section?.(row) ?? '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(row);
  }
  const direction = hasSearch && deferredByScore ? undefined : desc ? 'descending' : 'ascending';
  // Relevance decides the order of a search, so pinned rows lead only otherwise.
  const pinsLead = !!pinned && !(hasSearch && deferredByScore);
  const columnWidth = (c: FileColumn<T>, index: number) =>
    canResize(c, index) && widths[c.id] !== undefined ? `${widths[c.id]}px` : c.width;
  const table = (rows: T[], label: string) => {
    const selectedRows = p.selection
      ? rows.filter((row) => p.selection!.selectedKeys.has(p.rowKey(row)))
      : [];
    const selectedInTable = selectedRows.length;
    const allSelected = rows.length > 0 && selectedInTable === rows.length;
    const someSelected = selectedInTable > 0 && selectedInTable < rows.length;
    const showBulkBar = Boolean(p.selection?.bar && selectedInTable > 0);
    return (
      <div className="file-list-scroll">
        <table className="file-list-table" aria-label={label}>
          <colgroup>
            {p.selection && <col style={{ width: 32 }} />}
            {visible.map((c, index) => (
              <col key={c.id} style={{ width: columnWidth(c, index) }} />
            ))}
            {p.actions && <col style={{ width: p.actionsWidth ?? 30 }} />}
          </colgroup>
          <thead>
            <tr className={showBulkBar ? 'file-list-bulk-active' : undefined}>
              {p.selection && (
                <th scope="col" className="file-list-select-column" style={{ width: 32 }}>
                  <input
                    ref={(node) => {
                      if (node) node.indeterminate = someSelected;
                    }}
                    type="checkbox"
                    aria-label="Select all"
                    title={allSelected ? 'Deselect all' : 'Select all'}
                    checked={allSelected}
                    disabled={rows.length === 0}
                    onChange={(event) => p.selection!.onToggleAll(rows, event.target.checked)}
                  />
                </th>
              )}
              {showBulkBar ? (
                <td
                  colSpan={visible.length + (p.actions ? 1 : 0)}
                  className="file-list-bulk-header"
                >
                  {p.selection!.bar!(selectedRows)}
                </td>
              ) : (
                <>
                  {visible.map((c, index) => (
                    <th
                      key={c.id}
                      scope="col"
                      style={{ width: columnWidth(c, index) }}
                      aria-sort={column.id === c.id ? direction : undefined}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSort(c.id);
                          setDesc(c.id === column.id ? !desc : !!c.descending);
                          setByScore(false);
                        }}
                      >
                        <span>{c.label}</span>
                        {column.id === c.id && direction && (
                          <svg
                            className="file-list-sort-icon"
                            viewBox="0 0 12 12"
                            width="10"
                            height="10"
                            aria-hidden="true"
                          >
                            <path
                              d={desc ? 'M2.5 4.5 6 8l3.5-3.5' : 'M2.5 7.5 6 4l3.5 3.5'}
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </button>
                      {canResize(c, index) && (
                        <span
                          className="file-list-resize"
                          role="separator"
                          tabIndex={0}
                          aria-orientation="vertical"
                          aria-label={`Resize ${c.label} column`}
                          aria-valuemin={MIN_COLUMN_WIDTH}
                          aria-valuemax={MAX_COLUMN_WIDTH}
                          aria-valuenow={widths[c.id] ?? (parseInt(c.width!, 10) || undefined)}
                          title="Drag to resize column (double-click to reset)"
                          onPointerDown={(event) => startResize(c.id, event)}
                          onClick={(event) => event.stopPropagation()}
                          onDoubleClick={(event) => {
                            event.stopPropagation();
                            const next = { ...widths };
                            delete next[c.id];
                            saveWidths(next);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                              event.preventDefault();
                              event.stopPropagation();
                              const current =
                                widths[c.id] ??
                                (event.currentTarget.closest('th')?.getBoundingClientRect().width ||
                                  parseInt(c.width ?? '120', 10) ||
                                  120);
                              const delta = event.key === 'ArrowRight' ? 12 : -12;
                              const clamped = Math.round(
                                Math.max(
                                  MIN_COLUMN_WIDTH,
                                  Math.min(MAX_COLUMN_WIDTH, current + delta),
                                ),
                              );
                              saveWidths({ ...widths, [c.id]: clamped });
                            } else if (event.key === 'Home') {
                              event.preventDefault();
                              event.stopPropagation();
                              const next = { ...widths };
                              delete next[c.id];
                              saveWidths(next);
                            }
                          }}
                        />
                      )}
                    </th>
                  ))}
                  {p.actions && (
                    <th scope="col" aria-label="Actions" style={{ width: p.actionsWidth ?? 30 }} />
                  )}
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const detail = p.detail?.(row);
              const pinEnd =
                pinsLead && pinned?.(row) && index < rows.length - 1 && !pinned(rows[index + 1]);
              const className = [
                'file-list-entry',
                pinEnd && 'file-list-pin-end',
                p.rowClassName?.(row),
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <Fragment key={p.rowKey(row)}>
                  <tr
                    className={className}
                    tabIndex={0}
                    aria-label={p.rowLabel(row)}
                    onClick={(e) => {
                      if (searching) return;
                      p.open(row, rows, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        if (searching) return;
                        p.open(row, rows, { newTab: true });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (searching) return;
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        p.open(row, rows, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
                      }
                    }}
                  >
                    {p.selection && (
                      <td
                        className="file-list-select"
                        onClick={(e) => e.stopPropagation()}
                        onAuxClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.rowLabel(row)}`}
                          checked={p.selection.selectedKeys.has(p.rowKey(row))}
                          onChange={() => p.selection!.onToggle(row)}
                        />
                      </td>
                    )}
                    {visible.map((c) => (
                      <td key={c.id} data-column={c.id}>
                        <FileCell column={c} row={row} />
                      </td>
                    ))}
                    {p.actions && (
                      <td
                        className="file-list-actions"
                        onClick={(e) => e.stopPropagation()}
                        onAuxClick={(e) => e.stopPropagation()}
                      >
                        {p.actions(row, rows)}
                      </td>
                    )}
                  </tr>
                  {detail && (
                    <tr>
                      <td colSpan={visible.length + Number(!!p.selection) + Number(!!p.actions)}>
                        {detail}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };
  return (
    <>
      <div className="index-filters" aria-busy={searching || undefined}>
        <div className="file-list-search">
          <input
            aria-label={`Search ${p.label.toLowerCase()}`}
            type="search"
            placeholder={`Search ${p.label.toLowerCase()}…`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setByScore(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query && !imeKey(e.nativeEvent)) {
                e.preventDefault();
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
              }}
            >
              ×
            </button>
          )}
        </div>
        {p.toolbar}
        <div className="file-list-picker" ref={picker} hidden={!!p.grid || undefined}>
          <button
            type="button"
            aria-label="Choose columns"
            title="Choose columns"
            aria-expanded={choosing}
            onClick={() => {
              setChoosing(!choosing);
            }}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M2.5 6h8m4 0h3M2.5 14h3m4 0h8" />
              <circle cx="12.5" cy="6" r="2" />
              <circle cx="7.5" cy="14" r="2" />
            </svg>
          </button>
          {choosing && (
            <fieldset className="context-menu" aria-label="Columns">
              {p.columns.map((c) => (
                <label key={c.id}>
                  <input
                    type="checkbox"
                    checked={!hiddenColumns.includes(c.id)}
                    disabled={visible.length === 1 && visible[0] === c}
                    onChange={() => {
                      const next = hiddenColumns.includes(c.id)
                        ? hiddenColumns.filter((id) => id !== c.id)
                        : [...hiddenColumns, c.id];
                      localStorage.setItem(p.preferenceKey, next.join(','));
                      setHiddenColumns(next);
                    }}
                  />
                  {c.label}
                </label>
              ))}
            </fieldset>
          )}
        </div>
      </div>
      {p.summary?.(groups.get('')!)}
      {Array.from(groups, ([group, rows]) =>
        group ? (
          <details key={group} className="file-list-section">
            <summary>
              {group} ({rows.length})
            </summary>
            {table(rows, group)}
          </details>
        ) : (
          <Fragment key="">{p.grid && rows.length ? p.grid(rows) : table(rows, p.label)}</Fragment>
        ),
      )}
      {searching && (
        <p className="muted" role="status">
          Searching {p.label.toLowerCase()}…
        </p>
      )}
      {!searching && !displayedRows.length && (
        <p className="muted" role="status">
          {hasSearch ? `No ${p.label.toLowerCase()} match.` : p.empty}
        </p>
      )}
    </>
  );
}

const MemoFileListContent = memo(FileListContent, (_prev, next) =>
  Boolean(next.hidden),
) as typeof FileListContent;

export function FileList<T>(p: FileListProps<T>) {
  const [everVisible, setEverVisible] = useState(!p.hidden);
  if (!p.hidden && !everVisible) setEverVisible(true);
  return (
    <div className="file-list" hidden={p.hidden || undefined}>
      {everVisible && <MemoFileListContent {...p} />}
    </div>
  );
}
