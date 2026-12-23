import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AppliedThemeMode } from '../AppliedThemeMode';
import { DaemonCapabilities, OpenThread, OpenWarp, ThreadTitles } from '../hooks';
import type { Location } from '../navigation';
import { DecisionLink } from '../Markdown';
import { ownerRuns, useAttachState, useDaemonCapabilities } from '../HostChip';
import { REQUEST_OUTCOMES, followOutcomes } from '../outbox';
import { PrCardSummary } from '../PrLink';
import { reportUnscoped } from '../report';
import { Toast } from '../Toast';
import { WindowControls, useWindowMaximized } from '../WindowControls';
import { WindowResizeEdges } from '../WindowResizeEdges';
import { createThread } from './data/actions';
import {
  chiefOf,
  crewOf,
  leadOf,
  looseOf,
  needsOf,
  projectOfThread,
  projectsOf,
  threadsIn,
  titleOf,
} from './data/model';
import { ordered, useProjectOrder } from './data/projectOrder';
import { settleClosing, stillClosed, useClosedProjects, useClosing } from './data/projectClose';
import { settleEdits, useProjectEdits, withEdits } from './data/projectEdit';
import { settleJoining, useJoining, withJoining } from './data/moveThread';
import {
  seenBefore,
  settleStartingChief,
  useFirstRun,
  useHeldSender,
  useStartingChief,
} from './data/firstRun';
import { useSending } from './data/sending';
import { useShown } from './data/shown';
import { useShowChiefMood } from './ui/chief';
import { LinkCards, PrSummary } from './ui/LinkCards';
import {
  closeSettings,
  currentPlace,
  go,
  goBack,
  goForward,
  openSettings,
  usePlace,
} from './data/route';
import { appStore, followHost, useApp } from './data/store';
import { openBeside } from './artifacts/beside';
import { openBrowser } from './browser/tab';
import { OPEN_WORKSPACE_BROWSER, supportsInternalBrowser } from '../workspace';
import type { WorkspaceBrowserRequest } from '../workspace';
import { ChiefPage } from './pages/ChiefPage';
import { FirstRun } from './pages/FirstRun';
import { DecisionCard } from './pages/Decisions';
import { NeedsPage } from './pages/NeedsPage';
import { usePrWordsAhead } from './pages/PrCard';
import { ProjectPage } from './pages/ProjectPage';
import { StartPage } from './pages/StartPage';
import { ThreadPage } from './pages/ThreadPage';
import { ImportHost } from './pages/ImportSheet';
import { Palette } from './palette/Palette';
import { Rail, RailStrip } from './rail/Rail';
import { toggleFolded, useFolded } from './data/panels';
import { SettingsPanel } from './settings/SettingsPanel';

const platform = navigator.platform.toLowerCase();
const customHeader =
  (platform.includes('linux') || platform.includes('win')) && '__TAURI_INTERNALS__' in window;

/**
 * The new River Pilot: one window of two screens, the Chief of Staff and
 * Needs you, beside the sidebar kept from the classic app, where every
 * project's name opens its page and every thread sits under its project.
 * It reads the same host as the classic page, through `data/store.ts`.
 */
export function App() {
  useEffect(() => followHost(), []);
  const attach = useAttachState();
  const capabilities = useDaemonCapabilities(attach);
  // A message this window sent settles on its owner's word where it stands,
  // as in the classic window (`followOutcomes`).
  useEffect(
    () =>
      followOutcomes((threadId) => {
        const hub = ownerRuns(undefined, REQUEST_OUTCOMES, capabilities);
        if (hub === false) return 'legacy';
        const thread = appStore.get().threads.find((each) => each.id === threadId);
        const owner = thread && ownerRuns(thread.host, REQUEST_OUTCOMES, capabilities);
        if (hub === undefined || owner === undefined) return undefined;
        return owner ? 'signal' : 'legacy';
      }),
    [capabilities],
  );

  const threads = useApp((state) => state.threads);
  const warps = useApp((state) => state.warps);
  const repoUrls = useApp((state) => state.repoUrls);
  // The projects folder: its own threads are in no project, each on its own.
  const home = useApp((state) => state.config.defaultWorkspace);
  const needsHuman = useApp((state) => state.needsHuman);
  const ready = useApp((state) => state.ready);
  const welcome = useApp((state) => state.welcome);
  const listedChief = useMemo(() => chiefOf(threads), [threads]);
  // The Chief the first message is starting is the Chief from the frame it shows.
  const startingChief = useStartingChief();
  const chief = useMemo(
    () =>
      listedChief ??
      (startingChief ? threads.find((thread) => thread.id === startingChief) : undefined),
    [listedChief, startingChief, threads],
  );
  useEffect(() => settleStartingChief(listedChief), [listedChief]);
  useHeldSender(chief);
  // A computer with no thread yet, its welcome not past, opens on the first run's steps.
  const phase = useFirstRun(
    ready,
    !!welcome && !welcome.dismissed && !chief && !threads.some((thread) => !thread.deleted),
  );
  const guiding = phase === 'guide';
  // In the order the user dragged them into, on this computer.
  const projectOrder = useProjectOrder();
  const listed = useMemo(
    () => ordered(projectsOf({ threads, warps, repoUrls }, chief, home), projectOrder),
    [threads, warps, repoUrls, chief, home, projectOrder],
  );
  // A project being closed leaves in the frame it was closed, before its host has moved it, and
  // a new name or colour shows in the frame it was saved.
  const closing = useClosing();
  const edits = useProjectEdits();
  const shown = useMemo(
    () =>
      withEdits(
        closing.size ? listed.filter((project) => !closing.has(project.key)) : listed,
        edits,
      ),
    [listed, closing, edits],
  );
  useEffect(() => settleClosing(new Set(listed.map((project) => project.key))), [listed]);
  useEffect(() => settleEdits(listed), [listed]);
  const crew = useMemo(
    () => crewOf({ threads, warps, repoUrls }, chief, home),
    [threads, warps, repoUrls, chief, home],
  );
  // Threads in no project, and a thread moving into one shown there from the frame it moves.
  const looseListed = useMemo(
    () => looseOf({ threads, warps, repoUrls }, chief, home),
    [threads, warps, repoUrls, chief, home],
  );
  const joining = useJoining();
  const { projects, loose } = useMemo(
    () => withJoining(shown, looseListed, joining),
    [shown, looseListed, joining],
  );
  useEffect(() => settleJoining(threads, listed), [threads, listed]);
  const needs = useMemo(() => needsOf({ needsHuman }), [needsHuman]);
  usePrWordsAhead(needs);
  // The Chief thinks from the frame a message to it shows, as its conversation says Working.
  const chiefSending = useSending(chief?.id ?? '');
  const chiefNow = useMemo(
    () =>
      chief && chiefSending && chief.status !== 'running' && chief.status !== 'delegating'
        ? { ...chief, status: 'running' as const }
        : chief,
    [chief, chiefSending],
  );
  useShowChiefMood(chiefNow, needs);
  // Projects closed as one wait under Closed as one; the rest of Closed is single threads.
  const closedAsOne = useClosedProjects();
  const closedProjects = useMemo(() => stillClosed(closedAsOne, threads), [closedAsOne, threads]);
  const closed = useMemo(
    () =>
      threads
        .filter((thread) => thread.placement === 'retired' && !thread.deleted && !thread.delegate)
        .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '')),
    [threads],
  );
  const titles = useMemo(
    () => Object.fromEntries(threads.map((thread) => [thread.id, titleOf(thread)])),
    [threads],
  );

  const { route, settings } = usePlace();
  const [palette, setPalette] = useState(false);
  const railFolded = useFolded('rail');
  const fail = useCallback((error: unknown) => reportUnscoped(error), []);
  const maximized = useWindowMaximized(customHeader, fail);

  // A thread that is no longer there gives way to its project, or the Chief.
  useEffect(() => {
    if (!ready || route.page !== 'thread') return;
    if (threads.some((thread) => thread.id === route.id)) return;
    go({ page: 'chief' }, { replace: true });
  }, [ready, route, threads]);

  /** A new thread in the project on screen, or on its own. */
  const newThread = useCallback(() => {
    const project =
      route.page === 'thread'
        ? projectOfThread(projects, route.id)
        : route.page === 'project'
          ? projects.find((each) => each.key === route.key)
          : undefined;
    const lead = project && leadOf(project);
    const { id, created } = createThread({
      warp: project?.warp?.id ?? null,
      projectOf: lead?.thread.id,
      cwd: project?.cwd || undefined,
    });
    created.catch(() => {});
    go({ page: 'thread', id });
  }, [route, projects]);

  useEffect(() => {
    // The first run's steps have no sidebar, palette or pages to go to yet.
    if (guiding) return;
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      // Escape closes Settings once nothing open inside it, or over it, takes the key first.
      if (
        event.key === 'Escape' &&
        !mod &&
        currentPlace().settings &&
        !document.querySelector('.rp .pal, .rp .menu-pop')
      ) {
        closeSettings();
        return;
      }
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        setPalette((open) => !open);
      } else if (key === ',') {
        event.preventDefault();
        if (currentPlace().settings) closeSettings();
        else openSettings('general');
      } else if (key === 'n' && !event.shiftKey) {
        event.preventDefault();
        newThread();
      } else if (event.code === 'KeyB' && !event.shiftKey) {
        event.preventDefault();
        toggleFolded('rail');
      } else if (event.key === '[') {
        event.preventDefault();
        goBack();
      } else if (event.key === ']') {
        event.preventDefault();
        goForward();
      } else if (key === '1' || key === '2') {
        event.preventDefault();
        go({ page: key === '1' ? 'chief' : 'needs' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newThread, guiding]);

  // The conversation on screen, which a browser opens beside; the Chief's when none is.
  const conversation =
    route.page === 'thread'
      ? route.id
      : route.page === 'chief' && (route.tab ?? 'conversation') === 'conversation'
        ? chief?.id
        : undefined;
  useShown(settings || guiding ? undefined : conversation);
  const browseFrom = conversation ?? chief?.id;
  const showBrowser = useCallback(
    (threadId: string, url?: string) => {
      openBrowser(threadId, url);
      go(threadId === chief?.id ? { page: 'chief' } : { page: 'thread', id: threadId });
    },
    [chief?.id],
  );
  const browse = useCallback(() => {
    if (browseFrom) showBrowser(browseFrom);
  }, [browseFrom, showBrowser]);
  // "Open in River Pilot tab" in a link's own menu.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const { url, threadId } = (event as CustomEvent<WorkspaceBrowserRequest>).detail;
      const beside = conversation ?? threadId ?? chief?.id;
      if (!beside) return;
      event.preventDefault();
      showBrowser(beside, url);
    };
    window.addEventListener(OPEN_WORKSPACE_BROWSER, onOpen);
    return () => window.removeEventListener(OPEN_WORKSPACE_BROWSER, onOpen);
  }, [conversation, chief?.id, showBrowser]);

  // A link to a plan or artifact opens its thread with it beside the conversation.
  const openThread = useCallback((id: string, destination?: Partial<Location>) => {
    go({ page: 'thread', id });
    const tab = destination?.document;
    if (tab && 'artifactId' in tab && tab.artifactId) openBeside(id, tab.artifactId);
  }, []);
  const openWarp = useCallback((id: string) => go({ page: 'project', key: `warp:${id}` }), []);
  // A decision an answer links shows as a card that opens it in its project's Decisions.
  const decisionLink = useCallback(
    (id: string, label: ReactNode) => <DecisionCard id={id} label={label} projects={projects} />,
    [projects],
  );

  // Before the host's threads are read on a computer that hasn't shown the app, nothing: it may
  // open on the first run, and the sidebar must not show and go.
  const cold = phase === 'unknown' && !seenBefore();
  let main;
  if (guiding || cold) main = cold ? null : <FirstRun />;
  else if (settings) main = <SettingsPanel page={settings} />;
  else if (route.page === 'needs')
    main = <NeedsPage needs={needs} projects={projects} selected={route.id} />;
  else if (route.page === 'start') main = <StartPage projects={projects} />;
  else if (route.page === 'project')
    main = (
      <ProjectPage
        project={projects.find((each) => each.key === route.key)}
        needs={needs}
        projects={projects}
        tab={route.tab}
        decision={route.decision}
      />
    );
  else if (route.page === 'thread' && route.id !== chief?.id)
    main = (
      <ThreadPage
        id={route.id}
        tab={route.tab ?? 'conversation'}
        projects={projects}
        chiefs={crew.flatMap(threadsIn).some((thread) => thread.id === route.id)}
        loose={loose.some((branch) => branch.thread.id === route.id)}
        needs={needs}
      />
    );
  else
    main = (
      <ChiefPage
        chief={chief}
        tab={route.page === 'chief' ? (route.tab ?? 'conversation') : 'conversation'}
        artifact={route.page === 'chief' ? route.artifact : undefined}
        claude={route.page === 'chief' && !!route.claude}
        memory={route.page === 'chief' ? route.memory : undefined}
        projects={projects}
        needs={needs}
      />
    );

  return (
    <DaemonCapabilities value={capabilities}>
      <ThreadTitles value={titles}>
        <OpenThread value={openThread}>
          <OpenWarp value={openWarp}>
            <DecisionLink value={decisionLink}>
              <PrCardSummary value={prSummary}>
                <AppliedThemeMode fail={fail} />
                <div className="rp">
                  <div
                    className={`app${customHeader ? ' has-wc' : ''}${
                      railFolded || guiding || cold ? ' is-folded' : ''
                    }${guiding || cold ? ' is-first' : ''}${phase === 'landing' ? ' is-landing' : ''}`}
                  >
                    {(guiding || cold) && <div className="rail-drag" data-tauri-drag-region />}
                    {railFolded && !guiding && !cold && (
                      <RailStrip projects={projects} needs={needs} />
                    )}
                    <Rail
                      projects={projects}
                      crew={crew}
                      loose={loose}
                      needs={needs}
                      closed={closed}
                      closedProjects={closedProjects}
                      away={railFolded || guiding || cold}
                      arriving={phase === 'landing'}
                    />
                    <main
                      className="panel"
                      key={guiding || cold ? 'first-run' : settings ? 'settings' : routeKey(route)}
                    >
                      {main}
                    </main>
                  </div>
                  {palette && !guiding && (
                    <Palette
                      projects={projects}
                      crew={crew}
                      loose={loose}
                      chief={chief}
                      closed={closed}
                      onNewThread={newThread}
                      onBrowser={browseFrom && supportsInternalBrowser() ? browse : undefined}
                      onClose={() => setPalette(false)}
                    />
                  )}
                  <ImportHost projects={projects} />
                  {customHeader && (
                    <div className="rp-wc">
                      <WindowControls maximized={maximized} fail={fail} />
                    </div>
                  )}
                </div>
                {customHeader && <WindowResizeEdges active={!maximized} fail={fail} />}
                <LinkCards projects={projects} />
                <Toast />
              </PrCardSummary>
            </DecisionLink>
          </OpenWarp>
        </OpenThread>
      </ThreadTitles>
    </DaemonCapabilities>
  );
}

const prSummary = (url: string) => <PrSummary url={url} />;

function routeKey(route: ReturnType<typeof usePlace>['route']): string {
  if (route.page === 'thread') return `thread:${route.id}`;
  if (route.page === 'project') return `project:${route.key}`;
  return route.page;
}
