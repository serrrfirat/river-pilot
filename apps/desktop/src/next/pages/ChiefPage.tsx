import { useEffect, useMemo, useRef } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import type { Thread } from '../../types';
import { ArtifactPane } from '../artifacts/ArtifactPane';
import { ArtifactsPage, useUnreadArtifacts } from '../artifacts/ArtifactsPage';
import { BROWSER, closeBeside, useBeside } from '../artifacts/beside';
import { BrowserPane } from '../browser/BrowserPane';
import { LocalPages } from '../browser/LocalPages';
import { Composer } from '../conversation/Composer';
import { Conversation } from '../conversation/Conversation';
import { isWorking, projectThreads, type Project } from '../data/model';
import { go, type ChiefTab } from '../data/route';
import { useApp } from '../data/store';
import { ChiefAvatar } from '../ui/brand';
import { Head, StatePill, Tabs } from '../ui/Head';
import { Icon } from '../ui/icons';
import {
  retryHeld,
  takeBackHeld,
  useHasModel,
  useHeldMessage,
  useHeldStalled,
} from '../data/firstRun';
import { Providers } from '../settings/ProvidersPage';
import { FirstBox, HelloAlso, keepTyped, Starters, useFirstSend } from './FirstRun';
import { DailyPage, useDailyUnread } from './DailyPage';
import { declineImportOffer, openImport, useImportOffer, type ImportOffer } from './ImportSheet';
import { MemoryPage, useMemoryWaiting } from './MemoryPage';
import { SchedulesPage } from './SchedulesPage';
import { modelLabel } from '../ui/models';
import { useCall } from '../voice/call';
import { CallBar, TalkButton } from '../voice/CallBar';

/**
 * The Chief of Staff: the one thread that runs the user's projects through
 * worker threads and brings them only what needs them. Its conversation is
 * the app's home.
 */
export function ChiefPage({
  chief,
  tab,
  artifact,
  claude = false,
  memory,
  projects,
  needs,
}: {
  chief: Thread | undefined;
  tab: ChiefTab;
  /** The artifact the Artifacts tab has open as a page. */
  artifact?: string;
  /** The Artifacts tab shows the user's claude.ai artifacts. */
  claude?: boolean;
  /** The memory the Memory tab opens. */
  memory?: string;
  projects: readonly Project[];
  needs: readonly HumanNeed[];
}) {
  const unread = useUnreadArtifacts();
  const [dailyUnread, setDailyUnread] = useDailyUnread(tab === 'daily');
  const memoryWaiting = useMemoryWaiting();
  const config = useApp((state) => state.config);
  const ready = useApp((state) => state.ready);
  const model = modelLabel(chief?.model || config.defaultModel, config);
  const hasModel = useHasModel();
  const call = useCall();
  const onCall = !!chief && call?.threadId === chief.id;
  // One element per Chief, so the message box's memo holds across renders.
  const chiefId = chief?.id;
  const talk = useMemo(() => (chiefId ? <TalkButton threadId={chiefId} /> : null), [chiefId]);
  const waiting = needs.filter((need) => !need.dismissed).length;
  const working = projects.reduce(
    (total, project) => total + projectThreads(project).filter(isWorking).length,
    0,
  );
  const state = waiting
    ? ({ tone: 'warn', text: `${waiting} need you` } as const)
    : working
      ? ({
          tone: 'live',
          text: working === 1 ? '1 thread working' : `${working} threads working`,
        } as const)
      : ({ tone: 'idle', text: 'All clear' } as const);
  const head = (
    <Head
      lead={<ChiefAvatar size={30} />}
      title="Chief of Staff"
      meta={
        chief || hasModel
          ? `Runs your projects · ${model.name || 'no model yet'}`
          : 'Not connected to a model yet'
      }
      tabs={
        <Tabs
          label="Chief of Staff"
          tabs={[
            ['conversation', 'Conversation'],
            ['daily', 'Daily', dailyUnread],
            ['schedules', 'Schedules'],
            ['artifacts', 'Artifacts', unread],
            ['memory', 'Memory', memoryWaiting],
          ]}
          value={tab}
          onChange={(next) => go({ page: 'chief', tab: next }, { replace: true })}
        />
      }
      side={
        waiting ? (
          <StatePill {...state} label="Open Needs you" onClick={() => go({ page: 'needs' })} />
        ) : chief ? (
          <StatePill {...state} />
        ) : null
      }
    />
  );
  if (tab === 'memory')
    return (
      <>
        {head}
        <MemoryPage memory={memory} />
      </>
    );
  if (tab === 'daily')
    return (
      <>
        {head}
        <DailyPage onUnread={setDailyUnread} />
      </>
    );
  if (tab === 'schedules')
    return (
      <>
        {head}
        <SchedulesPage chief={chief} />
      </>
    );
  if (tab === 'artifacts')
    return (
      <>
        {head}
        <ArtifactsPage chief={chief} projects={projects} artifact={artifact} claude={claude} />
      </>
    );
  if (!chief)
    return (
      <>
        {head}
        {ready ? <Hello /> : <div className="th-body" />}
      </>
    );
  return (
    <div className="tv">
      <div className="tv-main">
        {head}
        <LocalPages thread={chief}>
          <Conversation thread={chief} speaker="chief" />
        </LocalPages>
        <ImportStrip />
        {onCall ? (
          <CallBar chief={chief} />
        ) : (
          <Composer thread={chief} placeholder="Message your Chief of Staff" beforeSend={talk} />
        )}
      </div>
      <Beside thread={chief} />
    </div>
  );
}

/** The artifact or browser open beside `thread`'s conversation, if one is. */
export function Beside({ thread }: { thread: Thread }) {
  const open = useBeside(thread.id);
  if (!open) return null;
  if (open === BROWSER) return <BrowserPane thread={thread} />;
  return (
    <ArtifactPane
      key={open}
      id={open}
      // What opens beside a conversation, its own card or a new one, its thread made.
      threadHint={thread.id}
      layout="side"
      beside={thread}
      onClose={() => closeBeside(thread.id)}
    />
  );
}

/**
 * Before there is a Chief: hello, and the message box, which starts it with the first message.
 * Without a model, a model to think with comes first, and a message written meanwhile waits for
 * it here.
 */
function Hello() {
  const hasModel = useHasModel();
  const held = useHeldMessage();
  const send = useFirstSend();
  if (held) return <Waiting words={held} />;
  return (
    <>
      <div className="th-body fr-hello-body">
        <div className="fr-hello">
          <div className="fr-mark">
            <ChiefAvatar size={48} />
          </div>
          <h2>Hi, I’m your Chief of Staff.</h2>
          <p className="fr-lede">
            Tell me what you’re working on. I’ll put agents on it, keep it moving, and bring you
            only what needs you.
          </p>
          {hasModel === false ? (
            <section className="fr-conn is-first" aria-label="Connect a model">
              <h3>First, a model to think with</h3>
              <Providers firstRun />
            </section>
          ) : (
            <Starters send={send} />
          )}
          <HelloAlso />
        </div>
      </div>
      <FirstBox placeholder="Tell me what you’re working on" send={send} />
    </>
  );
}

/**
 * A first message written before any model was connected: it shows as sent and waiting, with
 * the Chief's word that it answers once a model is there, and the way to connect one.
 */
function Waiting({ words }: { words: string }) {
  const hasModel = useHasModel();
  const stalled = useHeldStalled();
  // It opens with the message just sent and no box under it: the keyboard starts here.
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) column.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="th-body">
      <div className="th-col fr-waiting" ref={column} tabIndex={-1}>
        <div className="me m-host is-pending">
          <small className="fr-held">
            <Icon name="clock" size={12} stroke={2.4} />
            Waits for a model
          </small>
          <div className="me-t">
            <p>{words}</p>
          </div>
          <button className="link fr-edit" type="button" onClick={() => editWaiting()}>
            Edit
          </button>
        </div>
        <div className="say m-host">
          <ChiefAvatar size={26} />
          <div>
            <div className="say-n">Chief of Staff</div>
            {hasModel && stalled ? (
              <div className="say-t">
                <p>I couldn’t start just now. Your message is still here.</p>
                <button className="btn sm ring fr-retry" type="button" onClick={retryHeld}>
                  Try again
                </button>
              </div>
            ) : (
              <>
                <div className="say-t">
                  <p>Connect a model, and I’ll answer this the moment it’s there.</p>
                </div>
                <section className="fr-conn" aria-label="Connect a model">
                  <Providers firstRun />
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Takes the waiting message back into the box, to change before it goes. */
function editWaiting() {
  keepTyped(takeBackHeld());
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>('.rp .fr-box textarea');
    if (!box) return;
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  });
}

/**
 * The same ask once the Chief is running, over its message box: there until the sessions come over
 * or the user says not now, as the conversation it sits on has no empty page to hold it.
 */
function ImportStrip() {
  const found = useImportOffer();
  if (!found) return null;
  return (
    <section className="import-strip" aria-label="Bring your sessions over">
      <span className="hi-i" aria-hidden="true">
        <Icon name="history" size={15} />
      </span>
      <p>
        <b>Bring your sessions over?</b> {offerWords(found)}
      </p>
      <button className="btn sm ring" type="button" onClick={openImport}>
        Choose sessions…
      </button>
      <button className="btn sm ghost" type="button" onClick={declineImportOffer}>
        Not now
      </button>
    </section>
  );
}

/** "I found 48 Claude Code and Codex sessions on this computer, in 6 projects." */
export function offerWords({ sessions, tools, projects }: ImportOffer): string {
  const from = tools.length ? `${tools.join(' and ')} ` : '';
  const where = projects > 1 ? `, in ${projects} projects` : '';
  return `I found ${sessions} ${from}${sessions === 1 ? 'session' : 'sessions'} on this computer${where}.`;
}
