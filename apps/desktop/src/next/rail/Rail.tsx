import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { HumanNeed } from '../../NeedsYou';
import type { ThreadBranch } from '../../threadTree';
import type { Thread } from '../../types';
import { closeThread, reopen } from '../data/actions';
import { openNewThread } from '../data/newThread';
import {
  isWorking,
  captainOf,
  landingOf,
  projectOfThread,
  needsByThread,
  shapeOf,
  threadsIn,
  titleOf,
  type Project,
} from '../data/model';
import { isFolded as isPanelFolded, setFolded as setPanelFolded } from '../data/panels';
import {
  closeProject,
  offerUndo,
  projectCloseCost,
  reopenProject,
  undo,
  useUndoable,
  type ClosedProject,
} from '../data/projectClose';
import { moveProject } from '../data/projectOrder';
import { useSending } from '../data/sending';
import { go, openSettings, usePlace } from '../data/route';
import { useApp } from '../data/store';
import { ChiefAvatar, LiveCaptain, Wordmark } from '../ui/brand';
import { Icon } from '../ui/icons';
import { Shape } from '../ui/Shape';
import { RowHost, useWhere, whereWords } from '../ui/ThreadHost';
import { modelLabel } from '../ui/models';
import { reportUnscoped } from '../../report';
import { useCardSort } from './sortCards';
import { ungroupProject } from '../data/projectEdit';
import { LookSheet, ProjectItems, type ProjectAct } from '../pages/ProjectMenu';
import { useDismiss } from '../ui/dismiss';

/** Each project's pale hue, by its warp's colour slot, as RGB for `rgb(var(--tg) / a)`. */
import { HUES } from './hues';

const FOLD_KEY = 'river-pilot-next-folded';
/** Set while the Chief's own threads show under it; folded away until asked for. */
const CREW_KEY = 'river-pilot-next-crew-open';

function readFolded(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : []);
  } catch {
    return new Set();
  }
}

/** The fold key of the threads in no project, beside the projects' own keys. */
const LOOSE = 'loose';
const NO_THREADS: readonly ThreadBranch[] = [];

/**
 * The sidebar, kept from the classic app: a card per project in its pale
 * hue, threads nested under the thread that started them, one shape per
 * state, a needs-you count per row, a card folds and keeps its counts, and
 * any thread closes from its row, and any project from its header. Threads in
 * no project follow the projects, each on its own row as in classic, under
 * Threads. Close asks in place only when it would stop work or take a card out
 * of Needs you; Undo follows for five minutes, and Closed keeps the rest with
 * Reopen: a project closed as one reopens as one.
 */
/** The thread last on screen in each project, by its key: where its name takes the user back. */
const lastIn = new Map<string, string>();

export const Rail = memo(function Rail({
  projects,
  crew,
  loose = NO_THREADS,
  needs,
  closed,
  closedProjects = [],
  away,
  arriving = false,
}: {
  projects: readonly Project[];
  /** The Chief's own threads (the memory agent, those it started), nested under it. */
  crew: readonly ThreadBranch[];
  /** Threads in no project, each on its own, as a thread started outside a project is. */
  loose?: readonly ThreadBranch[];
  needs: readonly HumanNeed[];
  /** Every closed thread, those of projects closed as one too. */
  closed: readonly Thread[];
  /** Projects closed as one, whose threads are all still closed. */
  closedProjects?: readonly ClosedProject[];
  /** Folded away (⌘B): kept, so it comes back as it was, but out of reach of focus. */
  away: boolean;
  /** Sliding in after the first run, whose page keeps the focus it gives. */
  arriving?: boolean;
}) {
  const { route, settings } = usePlace();
  const alerts = useApp((state) => state.alerts);
  const config = useApp((state) => state.config);
  const [search, setSearch] = useState('');
  const [folded, setFolded] = useState(readFolded);
  const [asking, setAsking] = useState<string | null>(null);
  const undoable = useUndoable();
  const threads = useApp((state) => state.threads);
  const [closedOpen, setClosedOpen] = useState(false);
  // The menu a right click on a card opens, where it was opened, and the sheet it opens.
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [naming, setNaming] = useState<Project | null>(null);
  const [crewOpen, setCrewOpen] = useState(() => localStorage.getItem(CREW_KEY) === '1');
  const searchBox = useRef<HTMLInputElement>(null);
  const foldButton = useRef<HTMLButtonElement>(null);
  // Coming back from the strip's button, whose strip is gone, focus moves to the way to fold.
  const wasAway = useRef(away);
  useEffect(() => {
    if (wasAway.current && !away && !arriving && document.activeElement === document.body)
      foldButton.current?.focus();
    wasAway.current = away;
  }, [away, arriving]);
  const counts = useMemo(() => needsByThread(needs), [needs]);
  // Cards about the app itself (a sign-in, a used-up limit) wait in Needs you too.
  const notices = useApp((state) => state.notices.length);
  const waiting = needs.length + notices;
  const current = route.page === 'thread' ? route.id : undefined;

  useEffect(() => {
    if (!current) return;
    const project = projectOfThread(projects, current);
    if (project) lastIn.set(project.key, current);
  }, [current, projects]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        const find = () => {
          searchBox.current?.focus();
          searchBox.current?.select();
        };
        // A folded sidebar comes back to search in.
        if (isPanelFolded('rail')) {
          setPanelFolded('rail', false);
          requestAnimationFrame(find);
        } else find();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A thread opened elsewhere (⌘N, ⌘K, a link) brings its row into view once, as soon as the row
  // is there: one just made lands at the end of its list. Its rows changing later leave the
  // sidebar where the user scrolled it.
  const tree = useRef<HTMLElement>(null);
  const shownRow = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!current || away || shownRow.current === current) return;
    const row = [...(tree.current?.querySelectorAll<HTMLElement>('[data-tid]') ?? [])].find(
      (each) => each.dataset.tid === current,
    );
    if (!row) return;
    shownRow.current = current;
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
  }, [current, away, projects, loose]);

  // Undo stays while the host keeps the way back, five minutes.
  useEffect(() => {
    if (!undoable) return;
    const timer = setTimeout(() => offerUndo(null), 5 * 60_000);
    return () => clearTimeout(timer);
  }, [undoable]);

  const toggleFold = (key: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      localStorage.setItem(FOLD_KEY, JSON.stringify([...next]));
      return next;
    });

  const close = (branch: ThreadBranch) => {
    setAsking(null);
    const { thread } = branch;
    // The thread on screen gives way to its project.
    const family = new Set(threadsIn(branch).map((each) => each.id));
    if (current && family.has(current)) {
      const project = projects.find((each) => each.roots.some((root) => root === branch));
      if (project) go({ page: 'project', key: project.key }, { replace: true });
      else go({ page: 'chief' }, { replace: true });
    }
    closeThread(thread).then(
      (closing) => offerUndo({ title: titleOf(thread), closings: [closing] }),
      reportUnscoped,
    );
  };

  const askOrClose = (branch: ThreadBranch) => {
    if (closeCost(branch, counts).text) setAsking(branch.thread.id);
    else close(branch);
  };

  const shutProject = (project: Project) => {
    setAsking(null);
    leaveIfInside(project, current, route);
    void closeProject(project);
  };
  const askOrShut = (project: Project) => {
    if (projectCloseCost(project, counts, isWorking).text) setAsking(`project:${project.key}`);
    else shutProject(project);
  };
  const menuFor = menu && projects.find((project) => project.key === menu.key);
  const pick = (project: Project, act: ProjectAct) => {
    setMenu(null);
    if (act === 'page') go({ page: 'project', key: project.key });
    else if (act === 'look') setNaming(project);
    else if (act === 'close') askOrShut(project);
    else {
      // Its threads stay, and so may the one on screen; only the project's own page goes.
      if (!settings && route.page === 'project' && route.key === project.key)
        go({ page: 'chief' }, { replace: true });
      void ungroupProject(project);
    }
  };

  // Closed: projects closed as one, then the threads closed on their own.
  const asOne = useMemo(
    () => new Set(closedProjects.flatMap((project) => project.threads.map(({ id }) => id))),
    [closedProjects],
  );
  const closedAlone = useMemo(
    () => closed.filter((thread) => !asOne.has(thread.id)),
    [closed, asOne],
  );
  const closedCount = closedProjects.length + closedAlone.length;

  const newThread = openNewThread;

  // Cards move by dragging their header, or ⌥↑ ⌥↓ on a name.
  const keys = useMemo(() => projects.map((project) => project.key), [projects]);
  const names = useMemo(
    () => new Map(projects.map((project) => [project.key, project.name])),
    [projects],
  );
  const sort = useCardSort(tree, keys, names, moveProject);

  const query = search.trim().toLowerCase();
  const found = useMemo(() => {
    if (!query) return [];
    const open: { thread: Thread; place: string }[] = projects.flatMap((project) =>
      project.roots.flatMap(threadsIn).map((thread) => ({ thread, place: project.name })),
    );
    return open
      .concat(loose.flatMap(threadsIn).map((thread) => ({ thread, place: 'No project' })))
      .concat(crew.flatMap(threadsIn).map((thread) => ({ thread, place: 'Chief of Staff' })))
      .concat(closed.map((thread) => ({ thread, place: 'Closed' })))
      .filter(({ thread }) => titleOf(thread).toLowerCase().includes(query))
      .slice(0, 40);
  }, [projects, loose, crew, closed, query]);

  // The Chief's own threads show while asked for, and while one of them is on screen.
  const crewThreads = useMemo(() => crew.flatMap(threadsIn), [crew]);
  const crewShows =
    crewThreads.length > 0 && (crewOpen || crewThreads.some((thread) => thread.id === current));
  const toggleCrew = () => {
    const next = !crewShows;
    if (next) localStorage.setItem(CREW_KEY, '1');
    else localStorage.removeItem(CREW_KEY);
    setCrewOpen(next);
    // Folded while one of them is on screen, the Chief's conversation takes its place.
    if (!next && crewThreads.some((thread) => thread.id === current)) go({ page: 'chief' });
  };
  const crewNeed = crewThreads.reduce((total, thread) => total + (counts.get(thread.id) ?? 0), 0);
  const crewLive = crewThreads.filter(isWorking).length;
  const crewSaid = [
    crewNeed && `${crewNeed} ${crewNeed === 1 ? 'needs' : 'need'} you`,
    crewLive && `${crewLive} working`,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <aside className="rail" aria-label="Pilot" inert={away} aria-hidden={away || undefined}>
      <div className="rail-drag" data-tauri-drag-region />
      <div className="logo">
        <Wordmark />
        <span className="logo-acts">
          <button
            ref={foldButton}
            className="rail-fold"
            type="button"
            aria-label="Hide the sidebar"
            title="Hide the sidebar (⌘B)"
            onClick={() => setPanelFolded('rail', true)}
          >
            <Icon name="panelLeft" size={17} />
          </button>
          <button
            className="rail-new"
            type="button"
            aria-label="New thread"
            title="New thread"
            onClick={() => newThread(projectOfRoute(route, projects))}
          >
            <Icon name="plus" size={16} stroke={2} />
          </button>
        </span>
      </div>
      <label className={`rsearch${search ? ' is-on' : ''}`}>
        <Icon name="search" size={15} />
        <input
          ref={searchBox}
          value={search}
          placeholder="Search threads"
          aria-label="Search every thread"
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setSearch('');
              event.currentTarget.blur();
            }
          }}
        />
        {search ? (
          <button
            className="rs-x"
            type="button"
            aria-label="Clear the search"
            onClick={() => setSearch('')}
          >
            <Icon name="x" size={13} stroke={2.2} />
          </button>
        ) : (
          <kbd>⌘⇧F</kbd>
        )}
      </label>
      <div className={`navi-w${crewThreads.length ? ' has-crew' : ''}`}>
        <button
          className={`navi${!settings && route.page === 'chief' ? ' is-on' : ''}`}
          type="button"
          onClick={() => go({ page: 'chief' })}
          aria-current={!settings && route.page === 'chief' ? 'page' : undefined}
        >
          <ChiefAvatar size={22} label />
          <span>Chief of Staff</span>
          {!crewShows && crewSaid && (
            <span className="tg-ct" title={crewSaid} aria-label={crewSaid}>
              {crewNeed ? <b className="tr-n">{crewNeed}</b> : null}
              {crewLive ? (
                <>
                  <Shape shape="arc" tone="text" words="" />
                  <span>{crewLive}</span>
                </>
              ) : null}
            </span>
          )}
        </button>
        {crewThreads.length > 0 && (
          <button
            className={`navi-fold${crewShows ? '' : ' is-folded'}`}
            type="button"
            aria-expanded={crewShows}
            aria-label={crewShows ? 'Hide the Chief’s own threads' : 'Show the Chief’s own threads'}
            title={crewShows ? 'Hide its own threads' : 'Its own threads'}
            onClick={toggleCrew}
          >
            <Icon name="down" size={13} stroke={2.2} />
          </button>
        )}
      </div>
      {crewShows && (
        <div className="tr-kids chief-crew" role="group" aria-label="The Chief’s own threads">
          {crew.map((branch) => (
            <TreeRow
              key={branch.thread.id}
              branch={branch}
              closable={!branch.thread.memoryAgent}
              current={current}
              counts={counts}
              alerts={alerts}
              asking={asking}
              onAsk={askOrClose}
              onClose={close}
              onKeep={() => setAsking(null)}
            />
          ))}
        </div>
      )}
      <button
        className={`navi${!settings && route.page === 'needs' ? ' is-on' : ''}`}
        type="button"
        onClick={() => go({ page: 'needs' })}
        aria-current={!settings && route.page === 'needs' ? 'page' : undefined}
      >
        <Icon name="inbox" size={18} />
        <span>Needs you</span>
        {waiting ? <b className="count">{waiting}</b> : <small>0</small>}
      </button>
      {query ? (
        <div className="rail-tree" role="list" aria-label="Threads found">
          {found.length ? (
            found.map(({ thread, place }) => (
              <button
                key={thread.id}
                className={`rs-row${thread.id === current ? ' is-on' : ''}`}
                type="button"
                role="listitem"
                onClick={() => {
                  if (thread.placement === 'retired') void reopen(thread.id);
                  go({ page: 'thread', id: thread.id });
                }}
              >
                <Shape {...shapeOf(thread, alerts[thread.id] ?? 0)} />
                <span className="rs-t">{titleOf(thread)}</span>
                <small>{place}</small>
              </button>
            ))
          ) : (
            <p className="rail-empty">No thread is called that.</p>
          )}
        </div>
      ) : (
        <nav ref={tree} className="rail-tree" aria-label="Projects and threads">
          {projects.map((project) => (
            <ProjectCard
              key={project.key}
              project={project}
              onGrab={sort.onPointerDown}
              onMoveKey={sort.onKeyDown}
              folded={folded.has(project.key)}
              current={current}
              open={!settings && route.page === 'project' && route.key === project.key}
              counts={counts}
              alerts={alerts}
              asking={asking}
              onFold={() => toggleFold(project.key)}
              onAsk={askOrClose}
              onClose={close}
              onKeep={() => setAsking(null)}
              onNew={() => newThread(project)}
              onAskShut={() => askOrShut(project)}
              onShut={() => shutProject(project)}
              onMenu={(x, y) => setMenu({ key: project.key, x, y })}
              onName={() => setNaming(project)}
            />
          ))}
          {!projects.length && <p className="rail-empty">No projects yet</p>}
          <button
            className={`tg-start${!settings && route.page === 'start' ? ' is-on' : ''}`}
            type="button"
            aria-current={!settings && route.page === 'start' ? 'page' : undefined}
            onClick={() => go({ page: 'start' })}
          >
            <Icon name="plus" size={14} stroke={2} />
            <span>Start a project</span>
          </button>
          {loose.length > 0 && (
            <LooseThreads
              loose={loose}
              folded={folded.has(LOOSE)}
              onFold={() => toggleFold(LOOSE)}
              onNew={() => newThread()}
              current={current}
              counts={counts}
              alerts={alerts}
              asking={asking}
              onAsk={askOrClose}
              onClose={close}
              onKeep={() => setAsking(null)}
            />
          )}
          {closedCount > 0 && (
            <div className="tg-cl">
              <button
                className="tg-clh"
                type="button"
                aria-expanded={closedOpen}
                onClick={() => setClosedOpen((open) => !open)}
              >
                <Icon name="down" size={13} stroke={2.2} />
                <span>Closed</span>
                <small>{closedCount}</small>
              </button>
              {closedOpen && (
                <div className="cl-rows">
                  {closedProjects.map((project) => (
                    <div
                      className="cl is-project"
                      key={project.key}
                      style={{ '--tg': HUES[project.hue % HUES.length] } as CSSProperties}
                    >
                      <span className="cl-dot" aria-hidden="true" />
                      <span className="cl-t">
                        <span>{project.name}</span>
                        <small>
                          {project.threads.length === 1
                            ? '1 thread'
                            : `${project.threads.length} threads`}{' '}
                          · {whenWords(project.at)}
                        </small>
                      </span>
                      <button
                        className="cl-r"
                        type="button"
                        aria-label={`Reopen ${project.name}`}
                        onClick={() => reopenProject(project, threads)}
                      >
                        Reopen
                      </button>
                    </div>
                  ))}
                  {closedAlone.slice(0, 60).map((thread) => (
                    <div className="cl" key={thread.id}>
                      <span className="cl-t">
                        <span>{titleOf(thread)}</span>
                        <small>{closedWhen(thread)}</small>
                      </span>
                      <button
                        className="cl-r"
                        type="button"
                        aria-label={`Reopen ${titleOf(thread)}`}
                        onClick={() => void reopen(thread.id)}
                      >
                        Reopen
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </nav>
      )}
      <span className="rail-said" role="status">
        {sort.said}
      </span>
      {menuFor && menu && (
        <CardMenu x={menu.x} y={menu.y} label={menuFor.name} close={() => setMenu(null)}>
          <ProjectItems project={menuFor} withPage onPick={(act) => pick(menuFor, act)} />
        </CardMenu>
      )}
      {naming && <LookSheet project={naming} close={() => setNaming(null)} />}
      {undoable && (
        <div className="rail-undo" role="status">
          <span>
            {undoable.said ?? 'Closed'} <b>{undoable.title}</b>
          </span>
          <button type="button" autoFocus onClick={() => undo(undoable)}>
            Undo
          </button>
        </div>
      )}
      <button
        className={`rail-foot${settings ? ' is-on' : ''}`}
        type="button"
        aria-label="Settings"
        onClick={() => openSettings('models')}
      >
        <Icon name="cpu" size={16} />
        <span>
          {config.defaultModel ? (
            <>
              <b>{modelLabel(config.defaultModel, config).name}</b>
              {modelLabel(config.defaultModel, config).provider
                ? ` · ${modelLabel(config.defaultModel, config).provider}`
                : ''}
            </>
          ) : (
            'No model yet'
          )}
        </span>
        <Icon name="gear" size={16} />
      </button>
    </aside>
  );
});

/**
 * What stays of the sidebar while it is folded away, in the window's top edge beside the
 * window's own buttons: the way back, a new thread, and how many cards need you.
 */
export function RailStrip({
  projects,
  needs,
}: {
  projects: readonly Project[];
  needs: readonly HumanNeed[];
}) {
  const { route, settings } = usePlace();
  const notices = useApp((state) => state.notices.length);
  const waiting = needs.length + notices;
  const here = !settings && route.page === 'needs';
  const show = useRef<HTMLButtonElement>(null);
  // Focus in the sidebar, as on its own fold button, has nowhere to stay: it moves here.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('.rail')) show.current?.focus();
  }, []);
  return (
    <div className="rail-strip" data-tauri-drag-region>
      <button
        className="rail-fold"
        type="button"
        aria-label="Show the sidebar"
        aria-expanded={false}
        title="Show the sidebar (⌘B)"
        ref={show}
        onClick={() => setPanelFolded('rail', false)}
      >
        <Icon name="panelLeft" size={17} />
      </button>
      <button
        className="rail-fold"
        type="button"
        aria-label="New thread"
        title="New thread (⌘N)"
        onClick={() => openNewThread(projectOfRoute(route, projects))}
      >
        <Icon name="plus" size={17} />
      </button>
      {waiting > 0 && (
        <button
          className={`rs-needs${here ? ' is-on' : ''}`}
          type="button"
          aria-current={here ? 'page' : undefined}
          onClick={() => go({ page: 'needs' })}
        >
          <Icon name="inbox" size={15} />
          {waiting} {waiting === 1 ? 'needs' : 'need'} you
        </button>
      )}
    </div>
  );
}

function projectOfRoute(
  route: ReturnType<typeof usePlace>['route'],
  projects: readonly Project[],
): Project | undefined {
  if (route.page === 'project') return projects.find((project) => project.key === route.key);
  if (route.page === 'thread')
    return projects.find((project) =>
      project.roots.flatMap(threadsIn).some((thread) => thread.id === route.id),
    );
  return undefined;
}

function closedWhen(thread: Thread): string {
  return whenWords(thread.lastUsedAt);
}

function whenWords(when: string | undefined): string {
  const at = when ? new Date(when) : undefined;
  if (!at || Number.isNaN(at.getTime())) return 'Closed';
  const days = Math.floor((Date.now() - at.getTime()) / 86_400_000);
  if (days < 1) return 'Today';
  if (days < 2) return 'Yesterday';
  if (days < 7) return at.toLocaleDateString(undefined, { weekday: 'long' });
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** What closing a thread would cost, in words; nothing means it closes at once. */
export function closeCost(
  branch: ThreadBranch,
  counts: ReadonlyMap<string, number>,
): { text: string; stops: boolean } {
  const self = isWorking(branch.thread);
  const under = branch.children.flatMap(threadsIn);
  const kids = under.filter(isWorking).length;
  const needs = [branch.thread, ...under].reduce(
    (total, thread) => total + (counts.get(thread.id) ?? 0),
    0,
  );
  const out: string[] = [];
  if (self) out.push('It’s working, and closing stops it.');
  if (kids) out.push(`Its ${kids} working ${kids === 1 ? 'thread stops' : 'threads stop'} too.`);
  if (needs === 1) out.push('Its request leaves Needs you.');
  else if (needs) out.push(`${needs} of its requests leave Needs you.`);
  return { text: out.join(' '), stops: self || kids > 0 };
}

interface CardProps {
  project: Project;
  folded: boolean;
  open: boolean;
  current: string | undefined;
  counts: ReadonlyMap<string, number>;
  alerts: Record<string, number>;
  asking: string | null;
  onFold(): void;
  onAsk(branch: ThreadBranch): void;
  onClose(branch: ThreadBranch): void;
  onKeep(): void;
  onNew(): void;
  /** Close on the header: asks first when the project has work under way or cards in Needs you. */
  onAskShut(): void;
  /** Closes the project, once asked. */
  onShut(): void;
  /** Opens the project's menu where the user right-clicked, or under the card's name. */
  onMenu(x: number, y: number): void;
  /** Opens the sheet that renames and recolours it. */
  onName(): void;
  /** A press on the header that may become a drag to a new place. */
  onGrab(event: ReactPointerEvent<HTMLElement>, key: string): void;
  /** ⌥↑ or ⌥↓ on the name moves the card a place. */
  onMoveKey(event: ReactKeyboardEvent<HTMLElement>, key: string): void;
}

function ProjectCard({
  project,
  folded,
  open,
  onFold,
  onNew,
  onAskShut,
  onShut,
  onMenu,
  onName,
  onGrab,
  onMoveKey,
  ...row
}: CardProps) {
  const asking = row.asking === `project:${project.key}`;
  const keep = useRef<HTMLButtonElement>(null);
  const shut = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);
  const cost = asking ? projectCloseCost(project, row.counts, isWorking) : undefined;
  const threads = project.roots.flatMap(threadsIn);
  // The project's captain, when it has one, marked on its row.
  const captain = captainOf(project)?.id;
  const live = threads.filter(isWorking).length;
  const need = threads.reduce((total, thread) => total + (row.counts.get(thread.id) ?? 0), 0);
  const hasRows = project.roots.length > 0;
  const isFolded = hasRows && folded;
  const said = [need && `${need} ${need === 1 ? 'needs' : 'need'} you`, live && `${live} working`]
    .filter(Boolean)
    .join(', ');
  return (
    <section
      className={`tgp${isFolded ? ' is-folded' : ''}${hasRows ? '' : ' is-empty'}`}
      aria-label={project.name}
      data-project={project.key}
      style={{ '--tg': HUES[project.hue % HUES.length] } as CSSProperties}
    >
      <div
        className="tg-h"
        onPointerDown={(event) => onGrab(event, project.key)}
        onContextMenu={(event) => {
          event.preventDefault();
          // From the keyboard (the menu key, ⇧F10) there is no pointer: under the name, then.
          if (event.clientX || event.clientY) onMenu(event.clientX, event.clientY);
          else {
            const box = event.currentTarget.getBoundingClientRect();
            onMenu(box.left + 24, box.bottom);
          }
        }}
      >
        {hasRows ? (
          <button
            className="tg-c"
            type="button"
            aria-expanded={!isFolded}
            aria-label={`${isFolded ? 'Expand' : 'Collapse'} ${project.name}`}
            onClick={onFold}
          >
            <Icon name="down" size={13} stroke={2.2} />
          </button>
        ) : (
          <span className="tg-c" aria-hidden="true" />
        )}
        <button
          className={`tg-n${open ? ' is-on' : ''}`}
          type="button"
          aria-current={open ? 'page' : undefined}
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          title={`${captain ? `Open ${titleOf(captainOf(project)!)}` : 'Open its latest thread'} · right-click for the project page`}
          onClick={() => {
            // Straight into the work: the captain, else where the user was, else the latest.
            const landing = landingOf(project, lastIn.get(project.key));
            go(
              landing ? { page: 'thread', id: landing.id } : { page: 'project', key: project.key },
            );
          }}
          onDoubleClick={onName}
          onKeyDown={(event) => onMoveKey(event, project.key)}
        >
          {project.name}
        </button>
        {said && (
          <span className="tg-ct" title={said} aria-label={said}>
            {isFolded && need ? <b className="tr-n">{need}</b> : null}
            {live ? (
              <>
                <Shape shape="arc" tone="text" words="" />
                <span>{live}</span>
              </>
            ) : null}
          </span>
        )}
        <button
          ref={shut}
          className="tg-x"
          type="button"
          aria-label={`Close ${project.name}`}
          title="Close the project"
          onClick={onAskShut}
        >
          <Icon name="x" size={12} stroke={2.2} />
        </button>
        <button
          className="tg-add"
          type="button"
          aria-label={`New thread in ${project.name}`}
          title={`New thread in ${project.name}`}
          onClick={onNew}
        >
          <Icon name="plus" size={14} stroke={2} />
        </button>
      </div>
      {cost && (
        <div
          className="tr-ask tg-ask"
          role="group"
          aria-label={`Close ${project.name}?`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              row.onKeep();
              requestAnimationFrame(() => shut.current?.focus());
            }
          }}
        >
          <div>
            <p>
              <b>Close {project.name}?</b> {cost.text} Every thread in it goes to Closed.
            </p>
            <div className="tr-ask-b">
              <button className="tr-yes" type="button" onClick={onShut}>
                {cost.stops ? 'Stop and close' : 'Close'}
              </button>
              <button ref={keep} className="tr-no" type="button" onClick={row.onKeep}>
                Keep
              </button>
            </div>
          </div>
        </div>
      )}
      {hasRows && !isFolded && (
        <div className="tg-rows">
          {project.roots.map((branch) => (
            <TreeRow
              key={branch.thread.id}
              branch={branch}
              captain={captain}
              hue={project.hue}
              {...row}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * The threads in no project, after the projects, each on its own row as classic shows them: a
 * thread started outside a project lands here, at the end, until it is moved into one. It folds
 * as a card does and keeps its counts, and opens while the thread on screen is one of them.
 */
function LooseThreads({
  loose,
  folded,
  onFold,
  onNew,
  ...row
}: Pick<CardProps, 'current' | 'counts' | 'alerts' | 'asking' | 'onAsk' | 'onClose' | 'onKeep'> & {
  loose: readonly ThreadBranch[];
  folded: boolean;
  onFold(): void;
  onNew(): void;
}) {
  const threads = loose.flatMap(threadsIn);
  const open = !folded || threads.some((thread) => thread.id === row.current);
  const live = threads.filter(isWorking).length;
  const need = threads.reduce((total, thread) => total + (row.counts.get(thread.id) ?? 0), 0);
  const said = [need && `${need} ${need === 1 ? 'needs' : 'need'} you`, live && `${live} working`]
    .filter(Boolean)
    .join(', ');
  return (
    <section className={`tg-free${open ? '' : ' is-folded'}`} aria-label="Threads in no project">
      <div className="tg-fh">
        <button
          className="tg-fb"
          type="button"
          aria-expanded={open}
          title={open ? 'Fold the threads in no project' : 'Threads in no project'}
          onClick={onFold}
        >
          <span className="tg-c" aria-hidden="true">
            <Icon name="down" size={13} stroke={2.2} />
          </span>
          <span>Threads</span>
        </button>
        {!open && said && (
          <span className="tg-ct" title={said} aria-label={said}>
            {need ? <b className="tr-n">{need}</b> : null}
            {live ? (
              <>
                <Shape shape="arc" tone="text" words="" />
                <span>{live}</span>
              </>
            ) : null}
          </span>
        )}
        <button
          className="tg-add"
          type="button"
          aria-label="New thread in no project"
          title="New thread in no project"
          onClick={onNew}
        >
          <Icon name="plus" size={14} stroke={2} />
        </button>
      </div>
      {open && (
        <div className="tg-rows">
          {loose.map((branch) => (
            <TreeRow key={branch.thread.id} branch={branch} {...row} />
          ))}
        </div>
      )}
    </section>
  );
}

type RowProps = Pick<
  CardProps,
  'current' | 'counts' | 'alerts' | 'asking' | 'onAsk' | 'onClose' | 'onKeep'
> & {
  branch: ThreadBranch;
  parentTitle?: string;
  captain?: string;
  /** The project's colour, which its captain's ring wears. */
  hue?: number;
  /** Whether its row offers Close: not the memory agent's, which Memory turns off instead. */
  closable?: boolean;
};

function TreeRow({ branch, parentTitle, captain, hue, closable = true, ...row }: RowProps) {
  const { thread, children } = branch;
  const { current, counts, alerts, asking, onAsk, onClose, onKeep } = row;
  // A message on its way shows as work at once, as the conversation does.
  const sending = useSending(thread.id);
  const shape = shapeOf(
    sending && thread.status !== 'delegating' ? { ...thread, status: 'running' } : thread,
    alerts[thread.id] ?? 0,
    parentTitle,
  );
  const need = counts.get(thread.id) ?? 0;
  const on = current === thread.id;
  const title = titleOf(thread);
  const leads = captain === thread.id;
  const where = useWhere(thread);
  const label = `${title}${leads ? ', captain of this project' : ''}${whereWords(where)}. ${shape.words}${need ? `. ${need} ${need === 1 ? 'needs' : 'need'} you` : ''}`;
  const keep = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const isAsking = asking === thread.id;
  useEffect(() => {
    if (isAsking) keep.current?.focus();
  }, [isAsking]);
  const cost = isAsking ? closeCost(branch, counts) : undefined;
  return (
    <div className="tr-f">
      {cost ? (
        <div
          className="tr-ask"
          role="group"
          aria-label={`Close ${title}?`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              onKeep();
              requestAnimationFrame(() => opener.current?.focus());
            }
          }}
        >
          <Shape {...shape} />
          <div>
            <p>
              <b>Close {title}?</b> {cost.text}
            </p>
            <div className="tr-ask-b">
              <button className="tr-yes" type="button" onClick={() => onClose(branch)}>
                {cost.stops ? 'Stop and close' : 'Close'}
              </button>
              <button ref={keep} className="tr-no" type="button" onClick={onKeep}>
                Keep
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className={`tr${on ? ' is-on' : ''}`} data-tid={thread.id}>
          <button
            ref={opener}
            className="tr-b"
            type="button"
            aria-label={label}
            title={shape.words}
            aria-current={on ? 'page' : undefined}
            onClick={() => go({ page: 'thread', id: thread.id })}
          >
            <Shape {...shape} />
            <span className="tr-t">{title}</span>
            <RowHost where={where} />
            {leads && (
              <span className="tr-lead" title="Captain: runs the threads under it">
                <LiveCaptain thread={thread} hue={hue} asks={need} size={16} />
              </span>
            )}
            {need ? (
              <b className="tr-n" aria-hidden="true">
                {need}
              </b>
            ) : null}
          </button>
          {closable && (
            <button
              className="tr-x"
              type="button"
              aria-label={`Close ${title}`}
              title="Close"
              onClick={() => onAsk(branch)}
            >
              <Icon name="x" size={12} stroke={2.2} />
            </button>
          )}
        </div>
      )}
      {children.length > 0 && (
        <div className="tr-kids" role="group" aria-label={`Threads under ${title}`}>
          {children.map((child) => (
            <TreeRow
              key={child.thread.id}
              branch={child}
              parentTitle={title}
              captain={captain}
              hue={hue}
              {...row}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** The page on screen gives way to the Chief when the project it is in closes. */
export function leaveIfInside(
  project: Project,
  current: string | undefined,
  route: ReturnType<typeof usePlace>['route'],
) {
  const inside =
    (route.page === 'project' && route.key === project.key) ||
    (!!current && project.roots.flatMap(threadsIn).some((thread) => thread.id === current));
  if (inside) go({ page: 'chief' }, { replace: true });
}

/**
 * The menu a right click on a project's card opens, where it was clicked, kept inside the
 * window. Its first item takes focus, so the keyboard goes on from there; Escape or a click
 * elsewhere closes it.
 */
function CardMenu({
  x,
  y,
  label,
  close,
  children,
}: {
  x: number;
  y: number;
  label: string;
  close(): void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: x, top: y });
  useDismiss(box, true, close);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    setAt({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
    element.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [x, y]);
  // Over the whole window, not in the sidebar's own flow, which positions what it holds.
  return createPortal(
    <div
      ref={box}
      className="menu-pop th-pop is-at"
      role="menu"
      aria-label={label}
      style={at}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      {children}
    </div>,
    document.querySelector('.rp') ?? document.body,
  );
}
