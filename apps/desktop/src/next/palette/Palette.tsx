import { useEffect, useMemo, useRef, useState } from 'react';
import { useArtifactOpened } from '../../artifactOpened';
import { briefArchived } from '../../briefState';
import { openClaudeArtifact, useClaudeArtifacts } from '../../claudeArtifacts';
import { useBriefSummaries } from '../../planStore';
import { reportUnscoped } from '../../report';
import type { ThreadBranch } from '../../threadTree';
import type { Thread } from '../../types';
import { send, startThread } from '../data/actions';
import { captainOf, projectThreads, threadsIn, titleOf, type Project } from '../data/model';
import { isFolded, setFolded } from '../data/panels';
import { chooseWorkView, workView } from '../data/workView';
import { go, openSettings, type SettingsPage } from '../data/route';
import { showClaudeArtifacts } from '../artifacts/ClaudeShelf';
import { claudeItems, lastTouched, searchWords, wordsMatch } from '../artifacts/library';
import { openImport } from '../pages/ImportSheet';
import { openSurface } from '../surface';
import { Icon, type IconName } from '../ui/icons';
import { SETTINGS_PAGES } from '../settings/pages';

interface Entry {
  group: 'Go to' | 'Do' | 'Settings' | 'Ask';
  title: string;
  icon: IconName;
  side?: string;
  /** More to match a search against than the title, such as an artifact's summary. */
  words?: string;
  /** Shows only for a search, not in the list an empty box opens with. */
  quiet?: boolean;
  run(): void;
}

/** How many artifacts the box lists before anything is typed; a search finds every one. */
const RECENT_ARTIFACTS = 40;

const NONE: readonly ThreadBranch[] = [];

/**
 * ⌘K: every place and every action in one box. A sentence that matches
 * nothing, or any text with a space, goes to the Chief of Staff instead.
 */
export function Palette({
  projects,
  crew,
  loose = NONE,
  chief,
  closed,
  onNewThread,
  onBrowser,
  onClose,
}: {
  projects: readonly Project[];
  /** The Chief's own threads, which no project holds. */
  crew: readonly ThreadBranch[];
  /** Threads in no project, each on its own. */
  loose?: readonly ThreadBranch[];
  chief: Thread | undefined;
  closed: readonly Thread[];
  onNewThread(): void;
  /** Opens the browser beside the conversation on screen; absent where there is none to open. */
  onBrowser?(): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState('');
  const [on, setOn] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const artifacts = useBriefSummaries(true);
  const shelf = useClaudeArtifacts();
  const opened = useArtifactOpened();
  const entries = useMemo<Entry[]>(() => {
    const places: Entry[] = [
      {
        group: 'Go to',
        title: 'Chief of Staff',
        icon: 'compass',
        run: () => go({ page: 'chief' }),
      },
      { group: 'Go to', title: 'Needs you', icon: 'inbox', run: () => go({ page: 'needs' }) },
      {
        group: 'Go to',
        title: 'Daily',
        icon: 'calendar',
        run: () => go({ page: 'chief', tab: 'daily' }),
      },
      {
        group: 'Go to',
        title: 'Artifacts',
        icon: 'book',
        run: () => go({ page: 'chief', tab: 'artifacts' }),
      },
      {
        group: 'Go to',
        title: 'Memory',
        icon: 'bookmark',
        run: () => go({ page: 'chief', tab: 'memory' }),
      },
    ];
    for (const project of projects) {
      places.push({
        group: 'Go to',
        title: project.name,
        icon: 'folder',
        side: 'Project',
        run: () => go({ page: 'project', key: project.key }),
      });
      const leader = captainOf(project)?.id;
      for (const thread of projectThreads(project)) {
        const captain = leader === thread.id;
        places.push({
          group: 'Go to',
          title: captain ? `Captain of ${project.name}` : titleOf(thread),
          icon: captain ? 'flag' : 'message',
          side: project.name,
          run: () => go({ page: 'thread', id: thread.id }),
        });
      }
    }
    for (const thread of loose.flatMap(threadsIn))
      places.push({
        group: 'Go to',
        title: titleOf(thread),
        icon: 'message',
        side: 'No project',
        run: () => go({ page: 'thread', id: thread.id }),
      });
    for (const thread of crew.flatMap(threadsIn))
      places.push({
        group: 'Go to',
        title: titleOf(thread),
        icon: 'message',
        side: 'Chief of Staff',
        run: () => go({ page: 'thread', id: thread.id }),
      });
    for (const thread of closed.slice(0, 40))
      places.push({
        group: 'Go to',
        title: titleOf(thread),
        icon: 'archive',
        side: 'Closed',
        run: () => go({ page: 'thread', id: thread.id }),
      });
    // Every artifact, here or on claude.ai, the last opened or changed first, as the library
    // lists them. Archived ones come last, and only for a search.
    const found = [
      ...artifacts
        .filter((brief) => !brief.trashed)
        .map((brief) => {
          const archived = briefArchived(brief);
          return {
            at: lastTouched(brief),
            archived,
            entry: {
              group: 'Go to',
              title: brief.title,
              icon: archived ? 'archive' : 'book',
              side: archived ? 'Archived artifact' : 'Artifact',
              words: brief.summary,
              run: () => go({ page: 'chief', tab: 'artifacts', artifact: brief.id }),
            } satisfies Entry,
          };
        }),
      ...claudeItems(shelf.artifacts, shelf.at).map(({ artifact, at }) => ({
        at,
        archived: false,
        entry: {
          group: 'Go to',
          title: artifact.title,
          icon: 'external',
          side: 'On claude.ai',
          run: () => openClaudeArtifact(artifact),
        } satisfies Entry,
      })),
    ].sort(
      (a, b) =>
        Number(a.archived) - Number(b.archived) || (b.at ?? -Infinity) - (a.at ?? -Infinity),
    );
    found.forEach(({ entry, archived }, index) =>
      places.push({ ...entry, quiet: archived || index >= RECENT_ARTIFACTS }),
    );
    const actions: Entry[] = [
      {
        group: 'Do',
        title: 'New thread',
        icon: 'plus',
        side: '⌘N',
        run: onNewThread,
      },
      {
        group: 'Do',
        title: 'Start a project',
        icon: 'folder',
        run: () => go({ page: 'start' }),
      },
      ...(onBrowser
        ? [{ group: 'Do', title: 'Open the browser', icon: 'globe', run: onBrowser } as const]
        : []),
      {
        group: 'Do',
        title: 'Bring over sessions',
        icon: 'history',
        side: 'Claude Code, Codex',
        run: openImport,
      },
      {
        group: 'Do',
        title: 'See my claude.ai artifacts',
        icon: 'external',
        side: 'In Artifacts',
        run: showClaudeArtifacts,
      },
      {
        group: 'Do',
        title: 'Search every thread',
        icon: 'search',
        side: '⌘⇧F',
        run: () => {
          const find = () =>
            document.querySelector<HTMLInputElement>('.rp .rsearch input')?.focus();
          // A folded sidebar comes back to search in.
          if (isFolded('rail')) {
            setFolded('rail', false);
            requestAnimationFrame(find);
          } else find();
        },
      },
      {
        group: 'Do',
        title: isFolded('rail') ? 'Show the sidebar' : 'Hide the sidebar',
        icon: 'panelLeft',
        side: '⌘B',
        run: () => setFolded('rail', !isFolded('rail')),
      },
      {
        group: 'Do',
        title: workView() === 'lite' ? 'Show every step of the work' : 'Show only what it’s doing',
        icon: 'list',
        run: () => chooseWorkView(workView() === 'lite' ? 'steps' : 'lite'),
      },
      {
        group: 'Do',
        title: 'Open the classic app',
        icon: 'undo',
        run: () => void openSurface('classic').catch(reportUnscoped),
      },
    ];
    const settings: Entry[] = SETTINGS_PAGES.map(([page, title, icon]) => ({
      group: 'Settings',
      title: page === 'general' ? 'Settings' : title,
      icon,
      side: page === 'general' ? '⌘,' : 'Settings',
      run: () => openSettings(page as SettingsPage),
    }));
    return [...places, ...actions, ...settings];
    // An artifact opened changes the order under the same summaries; `opened` says when.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, crew, loose, closed, artifacts, shelf, opened, onNewThread, onBrowser]);

  // Each entry's words, split once rather than at every key.
  const found = useMemo(
    () => entries.map((entry) => searchWords(`${entry.title} ${entry.words ?? ''}`)),
    [entries],
  );
  const text = query.trim();
  const shown = useMemo(() => {
    const words = searchWords(text);
    const hits = text
      ? entries.filter((_, index) => words.length > 0 && wordsMatch(words, found[index]))
      : entries.filter((entry) => !entry.quiet);
    if (!text) return hits;
    const ask: Entry = {
      group: 'Ask',
      title: text,
      icon: 'message',
      run: () => {
        if (chief) {
          void send(chief, text).catch(reportUnscoped);
          go({ page: 'chief' });
        } else {
          const id = startThread({}, text);
          go({ page: 'thread', id });
        }
      },
    };
    return /\s/.test(text) || !hits.length ? [ask, ...hits] : [...hits, ask];
  }, [entries, found, text, chief]);

  const current = Math.min(on, shown.length - 1);
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-index="${current}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const choose = (entry: Entry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  let group = '';
  return (
    <>
      <div className="scrim pal-scrim" onPointerDown={onClose} />
      <div className="pal" role="dialog" aria-label="Go to, do, or ask">
        <label className="pal-in">
          <Icon name="search" size={17} />
          <input
            autoFocus
            value={query}
            placeholder={
              chief ? 'Go to, do, or ask your Chief of Staff' : 'Go to, do, or start a thread'
            }
            aria-label="Go to, do, or ask your Chief of Staff"
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded
            aria-controls="rp-palette-list"
            aria-activedescendant={shown.length ? `rp-pal-${current}` : undefined}
            onChange={(event) => {
              setQuery(event.target.value);
              setOn(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                setOn((value) => Math.min(value + 1, shown.length - 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setOn((value) => Math.max(value - 1, 0));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                choose(shown[current]);
              }
            }}
          />
          <kbd>esc</kbd>
        </label>
        <div
          className="pal-list"
          role="listbox"
          id="rp-palette-list"
          aria-label="Results"
          ref={list}
        >
          {shown.map((entry, index) => {
            const heading = entry.group !== group ? entry.group : null;
            group = entry.group;
            return (
              <div key={`${entry.group}:${entry.title}:${index}`}>
                {heading && <div className="pal-h">{heading}</div>}
                <button
                  id={`rp-pal-${index}`}
                  data-index={index}
                  className={`pal-row${entry.group === 'Ask' ? ' ask' : ''}${index === current ? ' is-on' : ''}`}
                  role="option"
                  aria-selected={index === current}
                  type="button"
                  onPointerMove={() => setOn(index)}
                  onClick={() => choose(entry)}
                >
                  <Icon name={entry.icon} size={16} />
                  {entry.group === 'Ask' ? (
                    <span>
                      {chief ? 'Ask your Chief of Staff ' : 'Start a thread: '}
                      <b>“{entry.title}”</b>
                    </span>
                  ) : (
                    <span>{entry.title}</span>
                  )}
                  {entry.side?.startsWith('⌘') ? (
                    <kbd>{entry.side}</kbd>
                  ) : entry.side ? (
                    <small>{entry.side}</small>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>
        <div className="pal-f">
          <span>↑↓ to move · ↵ to open</span>
          <span>A sentence goes to {chief ? 'your Chief of Staff' : 'a new thread'}</span>
        </div>
      </div>
    </>
  );
}
