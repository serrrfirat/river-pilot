import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { ActionMenu, atPointer, belowEnd, type MenuPlace } from '../../ActionMenu';
import { FOLDER_ICON } from '../../ArtifactFolders';
import { useArtifactOpened } from '../../artifactOpened';
import { artifactFolders, useArtifactPlaces } from '../../artifactPlaces';
import { artifactView } from '../../artifactView';
import { useBriefState } from '../../briefState';
import { useClaudeAccount } from '../../ClaudeAccount';
import { listClaudeArtifactsIfStale, useClaudeArtifacts } from '../../claudeArtifacts';
import { useBriefSummaries } from '../../planStore';
import type { PlanSummary, Thread } from '../../types';
import { askChief } from '../data/actions';
import { projectOfThread, titleOf, type Project } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Icon, type IconName } from '../ui/icons';
import { whenOf } from '../ui/time';
import { ArtifactMenu } from './ArtifactMenu';
import { ArtifactPane } from './ArtifactPane';
import {
  ClaudeCopies,
  ClaudeRow,
  ClaudeShelf,
  ClaudeTile,
  claudeSignedIn,
  showClaudeArtifacts,
} from './ClaudeShelf';
import { openOwnWindow } from './ownWindow';
import { Likeness } from './ArtifactCard';
import {
  claudeItems,
  libraryCounts,
  libraryEntries,
  libraryItems,
  searchEntries,
  type LibraryFilter,
  type LibraryItem,
} from './library';

// The 20×20 icon `ActionMenu` draws beside every folder.
const ALL_ICON = 'M3.5 3.5h5v5h-5Z M11.5 3.5h5v5h-5Z M3.5 11.5h5v5h-5Z M11.5 11.5h5v5h-5Z';

/** A sentence to the Chief that starts one of each kind of page; the Chief writes it. */
const STARTERS: readonly (readonly [IconName, string, string])[] = [
  ['book', 'Doc', 'Make a doc about '],
  ['deck', 'Deck', 'Make a deck about '],
  ['sheet', 'Sheet', 'Make a sheet to track '],
  ['sticky', 'Whiteboard', 'Make a whiteboard for '],
];

const FILTERS: readonly Exclude<LibraryFilter, 'claude'>[] = ['unread', 'all', 'archived'];

/**
 * The Chief's Artifacts tab: every page a thread made, kept in one place. Unread ones first
 * catch the eye, pinned ones stay on top, folders file them, and Archive keeps the list short.
 * One opens here as a page; the same artifact opens beside the chat that wrote it. Signed in
 * with Claude, "On claude.ai" lists the ones made there, each opening on claude.ai.
 */
export function ArtifactsPage({
  chief,
  projects,
  artifact,
  claude = false,
}: {
  chief: Thread | undefined;
  projects: readonly Project[];
  /** The artifact open as a page, if one is. */
  artifact?: string;
  /** Show the user's claude.ai artifacts instead of the library. */
  claude?: boolean;
}) {
  if (artifact)
    return (
      <ArtifactPane
        id={artifact}
        layout="page"
        onClose={() => go({ page: 'chief', tab: 'artifacts' })}
      />
    );
  return <Library chief={chief} projects={projects} claude={claude} />;
}

/** How many artifacts no one has opened yet, for the tab that lists them. */
export function useUnreadArtifacts(): number {
  const summaries = useBriefSummaries(true);
  const state = useBriefState();
  const places = useArtifactPlaces();
  return useMemo(
    () => libraryCounts(libraryItems(summaries), null).unread,
    // The flags change under the same summaries; their versions say when.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summaries, state, places],
  );
}

function Library({
  chief,
  projects,
  claude,
}: {
  chief: Thread | undefined;
  projects: readonly Project[];
  claude: boolean;
}) {
  const summaries = useBriefSummaries(true);
  const state = useBriefState();
  const places = useArtifactPlaces();
  const view = artifactView.use();
  const items = useMemo(
    () => libraryItems(summaries),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [summaries, state, places],
  );
  // A folder changes under the same summaries; the places' version says when.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const folders = useMemo(() => artifactFolders(summaries), [summaries, places]);
  const [chosen, setChosen] = useState<LibraryFilter | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  // A folder that emptied is gone: the library shows every folder again.
  const inFolder = folder !== null && folders.some((each) => each.name === folder) ? folder : null;
  const opened = useArtifactOpened();
  const { status: account } = useClaudeAccount();
  const signedIn = claudeSignedIn(account);
  const shelf = useClaudeArtifacts();
  // The claude.ai ones show while signed in with Claude, or until the host says whether it is.
  const showClaude = !(account && !signedIn);
  const claudeList = useMemo(
    () => (showClaude ? claudeItems(shelf.artifacts, shelf.at) : []),
    // A time an artifact was opened changes under the same listing; `opened` says when.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showClaude, shelf.artifacts, shelf.at, opened],
  );
  useEffect(() => {
    if (signedIn) listClaudeArtifactsIfStale();
  }, [signedIn]);
  const counts = libraryCounts(items, inFolder, claudeList.length);
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '';
  // Unread first while there are unread ones; once all are read, the rest. A search looks
  // through every one, unless Unread or Archived was chosen.
  const filter: LibraryFilter = claude
    ? 'claude'
    : (chosen ?? (counts.unread && !searching ? 'unread' : 'all'));
  const entries = useMemo(
    () => searchEntries(libraryEntries(items, claudeList, filter, inFolder), query),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, claudeList, filter, inFolder, opened, query],
  );
  const [menu, setMenu] = useState<{ at: MenuPlace; brief: PlanSummary } | null>(null);
  const [folderMenu, setFolderMenu] = useState<MenuPlace | null>(null);
  const folderButton = useRef<HTMLButtonElement>(null);
  const loaded = useApp((app) => app.ready);
  const threads = useApp((app) => app.threads);
  // While claude.ai is shown, the library's own filters wait.
  const library = () => {
    if (claude) go({ page: 'chief', tab: 'artifacts' }, { replace: true });
  };

  const where = (brief: PlanSummary) => {
    const project = projectOfThread(projects, brief.threadId);
    if (project) return project.name;
    const owner = threads.find((thread) => thread.id === brief.threadId);
    return owner ? titleOf(owner) : '';
  };
  const by = (brief: PlanSummary) => {
    const owner = threads.find((thread) => thread.id === brief.threadId);
    return owner ? titleOf(owner) : '';
  };
  const open = (brief: PlanSummary) => go({ page: 'chief', tab: 'artifacts', artifact: brief.id });
  const more = (event: MouseEvent<HTMLElement>, brief: PlanSummary, pointer = false) => {
    event.preventDefault();
    setMenu({
      at: pointer ? atPointer(event, event.currentTarget) : belowEnd(event.currentTarget),
      brief,
    });
  };
  const start = (words: string) => {
    if (chief) askChief(chief, words);
  };

  const label: Record<LibraryFilter, string> = {
    unread: `Unread · ${counts.unread}`,
    all: `All · ${counts.all}`,
    claude: shelf.artifacts && showClaude ? `On claude.ai · ${counts.claude}` : 'On claude.ai',
    archived: counts.archived ? `Archived · ${counts.archived}` : 'Archived',
  };
  const quoted = `“${query.trim()}”`;
  const noMatch =
    inFolder !== null ? (
      <>
        Nothing in {inFolder} matches {quoted}.{' '}
        <button className="link" type="button" onClick={() => setFolder(null)}>
          Search every folder
        </button>
      </>
    ) : filter === 'unread' ? (
      <>
        No unread artifact matches {quoted}.{' '}
        <button className="link" type="button" onClick={() => setChosen('all')}>
          Search all of them
        </button>
      </>
    ) : (
      <>
        {filter === 'archived' ? 'Nothing archived' : 'No artifact'} matches {quoted}.{' '}
        <button className="link" type="button" onClick={() => setQuery('')}>
          Clear the search
        </button>
      </>
    );
  const search = (
    <label className={`set-q lib-q${searching ? ' is-on' : ''}`}>
      <Icon name="search" size={15} />
      <input
        type="search"
        value={query}
        placeholder="Search artifacts"
        aria-label="Search artifacts"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && query) {
            event.preventDefault();
            event.stopPropagation();
            setQuery('');
          }
        }}
      />
      {query && (
        <button
          className="rs-x"
          type="button"
          aria-label="Clear the search"
          onClick={() => setQuery('')}
        >
          <Icon name="x" size={13} stroke={2.2} />
        </button>
      )}
    </label>
  );
  const empty =
    inFolder !== null && filter !== 'archived' ? (
      <>
        Nothing in {inFolder} here.{' '}
        <button className="link" type="button" onClick={() => setFolder(null)}>
          Show every folder
        </button>
      </>
    ) : filter === 'archived' ? (
      'Nothing archived. Archive one to keep this list short.'
    ) : filter === 'unread' ? (
      'All read. New ones land here as threads write them.'
    ) : signedIn ? (
      <>
        No artifacts yet. When a thread makes a page worth keeping, it lands here.{' '}
        <button className="link" type="button" onClick={showClaudeArtifacts}>
          See the ones you made on claude.ai
        </button>
      </>
    ) : (
      'No artifacts yet. When a thread makes a page worth keeping, it lands here.'
    );

  return (
    <div className="th-body lib">
      <div className="th-col page-col">
        <header className="page-h has-seg">
          <div>
            <h2>Artifacts</h2>
            <p>
              {claude
                ? 'The ones you made on claude.ai stay there. Each opens on claude.ai, in your browser.'
                : 'Pages worth keeping: research, decisions, decks and every morning brief. A new one opens beside the chat that wrote it.'}
            </p>
          </div>
          <div className="page-tools">
            <div className="seg" role="group" aria-label="Show">
              {FILTERS.map((each) => (
                <button
                  key={each}
                  className={filter === each ? 'is-on' : ''}
                  type="button"
                  aria-pressed={filter === each}
                  onClick={() => {
                    library();
                    setChosen(each);
                  }}
                >
                  {label[each]}
                </button>
              ))}
              {(signedIn || claude) && (
                <button
                  className={claude ? 'is-on' : ''}
                  type="button"
                  aria-pressed={claude}
                  onClick={() =>
                    go({ page: 'chief', tab: 'artifacts', claude: true }, { replace: true })
                  }
                >
                  {label.claude}
                </button>
              )}
            </div>
            <div className="seg icons" role="group" aria-label="Artifacts view">
              {(
                [
                  ['gallery', 'grid', 'Gallery'],
                  ['list', 'rows', 'List'],
                ] as const
              ).map(([key, icon, name]) => (
                <button
                  key={key}
                  className={view === key ? 'is-on' : ''}
                  type="button"
                  aria-pressed={view === key}
                  aria-label={name}
                  title={name}
                  onClick={() => artifactView.set(key)}
                >
                  <Icon name={icon} size={15} />
                </button>
              ))}
            </div>
          </div>
        </header>
        <ClaudeCopies summaries={summaries} />
        {filter === 'claude' ? (
          <ClaudeShelf status={account} search={search} />
        ) : (
          <div className="tpls">
            {chief && (
              <>
                <span>Start one</span>
                {STARTERS.map(([icon, name, words]) => (
                  <button
                    key={name}
                    className="tpl"
                    type="button"
                    title={`Write “${words.trim()} …” to your Chief of Staff`}
                    onClick={() => start(words)}
                  >
                    <Icon name={icon} size={16} />
                    <span>{name}</span>
                  </button>
                ))}
              </>
            )}
            <span className="grow" />
            {search}
            {folders.length > 0 && (
              <button
                ref={folderButton}
                className={`selbtn sm${inFolder !== null ? ' is-on' : ''}`}
                type="button"
                aria-haspopup="menu"
                aria-expanded={folderMenu !== null}
                onClick={(event) => {
                  const at = belowEnd(event.currentTarget);
                  setFolderMenu((current) => (current ? null : at));
                }}
              >
                <Icon name="folder" size={14} />
                <span>{inFolder ?? 'All folders'}</span>
                <Icon name="down" size={13} stroke={2} />
              </button>
            )}
          </div>
        )}
        {!entries.length ? (
          // On claude.ai, the shelf says why there is none until there are some to search.
          (filter !== 'claude' || (searching && !!shelf.artifacts?.length)) && (
            <div className="box">
              <div className="bx">
                <p className="empty">
                  {searching ? noMatch : loaded || summaries.length ? empty : 'Opening…'}
                </p>
              </div>
            </div>
          )
        ) : view === 'gallery' ? (
          <div className="gals">
            {entries.map((entry) =>
              entry.kind === 'claude' ? (
                <ClaudeTile key={entry.item.artifact.url} item={entry.item} />
              ) : (
                <Tile
                  key={entry.item.brief.id}
                  item={entry.item}
                  where={where(entry.item.brief)}
                  menuOpen={menu?.brief.id === entry.item.brief.id}
                  onOpen={open}
                  onMore={more}
                />
              ),
            )}
          </div>
        ) : (
          <div className="box">
            <div className="bx brs">
              {entries.map((entry) =>
                entry.kind === 'claude' ? (
                  <ClaudeRow key={entry.item.artifact.url} item={entry.item} />
                ) : (
                  <Row
                    key={entry.item.brief.id}
                    item={entry.item}
                    where={where(entry.item.brief)}
                    by={by(entry.item.brief)}
                    menuOpen={menu?.brief.id === entry.item.brief.id}
                    onOpen={open}
                    onMore={more}
                  />
                ),
              )}
            </div>
          </div>
        )}
      </div>
      {menu && (
        <ArtifactMenu
          at={menu.at}
          brief={menu.brief}
          folders={folders.map((each) => each.name)}
          onOpenWindow={() =>
            openOwnWindow(
              menu.brief,
              threads.find((thread) => thread.id === menu.brief.threadId),
            )
          }
          close={() => setMenu(null)}
        />
      )}
      {folderMenu && (
        <ActionMenu
          at={folderMenu}
          label="Folders"
          toggle={folderButton}
          close={() => setFolderMenu(null)}
          actions={[
            {
              label: 'All folders',
              icon: ALL_ICON,
              current: inFolder === null,
              shortcut: String(items.length),
              run: () => setFolder(null),
            },
            ...folders.map((each) => ({
              label: each.name,
              icon: FOLDER_ICON,
              current: inFolder === each.name,
              shortcut: String(each.count),
              run: () => setFolder(each.name),
            })),
          ]}
        />
      )}
    </div>
  );
}

interface EntryProps {
  item: LibraryItem;
  where: string;
  menuOpen: boolean;
  onOpen(brief: PlanSummary): void;
  onMore(event: MouseEvent<HTMLElement>, brief: PlanSummary, pointer?: boolean): void;
}

/** One artifact in the gallery: its page drawn small, its name, where it came from. */
const Tile = memo(function Tile({ item, where, menuOpen, onOpen, onMore }: EntryProps) {
  const { brief, unread, pinned, folder } = item;
  return (
    <div className={`gal-w${pinned ? ' is-pin' : ''}`}>
      <button
        className={`gal${unread ? ' is-unread' : ''}`}
        type="button"
        onClick={() => onOpen(brief)}
        onContextMenu={(event) => onMore(event, brief, true)}
      >
        <span className="gal-pic is-live">
          <Likeness brief={brief} width={196} />
        </span>
        <span className="gal-t">
          {unread && <i className="udot" aria-label="Unread" />}
          <b>{brief.title}</b>
        </span>
        <small className="gal-m">
          {where && <span>{where}</span>}
          {brief.at && <span>{where ? ` · ${whenOf(brief.at)}` : whenOf(brief.at)}</span>}
        </small>
        {folder && (
          <small className="gal-f">
            <Icon name="folder" size={12} />
            {folder}
          </small>
        )}
      </button>
      {pinned && (
        <span className="gal-pin" role="img" aria-label="Pinned" title="Pinned">
          <Icon name="pin" size={13} />
        </span>
      )}
      <MoreButton brief={brief} open={menuOpen} onMore={onMore} />
    </div>
  );
});

/** One artifact in the list: read or not, pinned or not, its folder or project, who made it. */
const Row = memo(function Row({
  item,
  where,
  by,
  menuOpen,
  onOpen,
  onMore,
}: EntryProps & { by: string }) {
  const { brief, unread, pinned, folder } = item;
  return (
    <div className="br-w">
      <button
        className={`br${unread ? ' is-unread' : ''}`}
        type="button"
        onClick={() => onOpen(brief)}
        onContextMenu={(event) => onMore(event, brief, true)}
      >
        <i
          className={unread ? 'udot' : 'udot is-read'}
          aria-label={unread ? 'Unread' : undefined}
        />
        <b>
          {pinned && (
            <span className="br-pin" role="img" aria-label="Pinned" title="Pinned">
              <Icon name="pin" size={13} />
            </span>
          )}
          {brief.title}
        </b>
        {folder || where ? (
          <span className="chip">
            {folder && <Icon name="folder" size={12} />}
            {folder || where}
          </span>
        ) : (
          <span />
        )}
        <small>{by}</small>
        <small className="when">{brief.at ? whenOf(brief.at) : ''}</small>
      </button>
      <MoreButton brief={brief} open={menuOpen} onMore={onMore} />
    </div>
  );
});

function MoreButton({
  brief,
  open,
  onMore,
}: {
  brief: PlanSummary;
  open: boolean;
  onMore: EntryProps['onMore'];
}) {
  return (
    <button
      className="sq-btn sm gal-more"
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`More for ${brief.title}`}
      onClick={(event) => onMore(event, brief)}
    >
      <Icon name="more" size={16} />
    </button>
  );
}
