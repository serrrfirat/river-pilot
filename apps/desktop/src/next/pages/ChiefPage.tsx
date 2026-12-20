import { useMemo, useState } from 'react';
import { act } from '../../api';
import type { HumanNeed } from '../../NeedsYou';
import { report, reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { ArtifactPane } from '../artifacts/ArtifactPane';
import { ArtifactsPage, useUnreadArtifacts } from '../artifacts/ArtifactsPage';
import { closeBeside, useBeside } from '../artifacts/beside';
import { Composer } from '../conversation/Composer';
import { Conversation } from '../conversation/Conversation';
import { createThread, send } from '../data/actions';
import { isWorking, projectThreads, type Project } from '../data/model';
import { go, openSettings, type ChiefTab } from '../data/route';
import { useApp } from '../data/store';
import { ChiefAvatar } from '../ui/brand';
import { Head, StatePill, Tabs } from '../ui/Head';
import { Icon } from '../ui/icons';
import { DailyPage, useDailyUnread } from './DailyPage';
import { declineImportOffer, openImport, useImportOffer, type ImportOffer } from './ImportSheet';
import { MemoryPage, useMemoryWaiting } from './MemoryPage';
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
  const dailyUnread = useDailyUnread();
  const memoryWaiting = useMemoryWaiting();
  const config = useApp((state) => state.config);
  const ready = useApp((state) => state.ready);
  const model = modelLabel(chief?.model || config.defaultModel, config);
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
      meta={`Runs your projects · ${model.name || 'no model yet'}`}
      tabs={
        <Tabs
          label="Chief of Staff"
          tabs={[
            ['conversation', 'Conversation'],
            ['daily', 'Daily', dailyUnread],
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
        <DailyPage />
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
        <div className="th-body">{ready && <Hello hasModel={!!config.defaultModel} />}</div>
      </>
    );
  return (
    <div className="tv">
      <div className="tv-main">
        {head}
        <Conversation thread={chief} speaker="chief" />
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

/** The artifact open beside `thread`'s conversation, if one is. */
export function Beside({ thread }: { thread: Thread }) {
  const open = useBeside(thread.id);
  if (!open) return null;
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

/** Before there is a Chief: what it does, and the one step that starts it. */
function Hello({ hasModel }: { hasModel: boolean }) {
  const [starting, setStarting] = useState(false);
  const start = () => {
    setStarting(true);
    const { id, created } = createThread({ title: 'Chief of Staff' });
    created.then(
      async () => {
        try {
          await act({ action: 'set_delegate', id, delegate: true });
          await send({ id }, '/chief-of-staff');
        } catch (error) {
          report(error, id);
        }
      },
      (error: unknown) => {
        setStarting(false);
        reportUnscoped(error);
      },
    );
  };
  return (
    <div className="hello">
      <ChiefAvatar size={44} />
      <h2>I’m your Chief of Staff.</h2>
      <p>
        I run your projects through worker threads and bring you only what needs you. Start me and
        I’ll propose your standing orders: what I may do on my own, and what I bring to you.
      </p>
      <div className="acts">
        {hasModel ? (
          <button className="btn pri" type="button" disabled={starting} onClick={start}>
            {starting ? <span className="spin sm" /> : <Icon name="play" size={15} />}
            {starting ? 'Starting…' : 'Start your Chief of Staff'}
          </button>
        ) : (
          <button className="btn pri" type="button" onClick={() => openSettings('models')}>
            <Icon name="cpu" size={15} />
            Choose a model first
          </button>
        )}
        <button
          className="btn ring"
          type="button"
          onClick={() => {
            const { id, created } = createThread({});
            created.catch(() => {});
            go({ page: 'thread', id });
          }}
        >
          <Icon name="plus" size={15} stroke={2} />
          Start a thread yourself
        </button>
      </div>
      <ImportAsk />
    </div>
  );
}

/**
 * The first time, the Chief asks to bring over the Claude Code and Codex sessions it found here,
 * with how many there are; after "Not now", a quiet line keeps the way.
 */
function ImportAsk() {
  const found = useImportOffer();
  if (found)
    return (
      <section className="box hello-import" aria-label="Bring your sessions over">
        <div className="bx">
          <span className="hi-i" aria-hidden="true">
            <Icon name="history" size={17} />
          </span>
          <div>
            <b>Bring your sessions over?</b>
            <p>{offerWords(found)} Each comes over as a thread, with its whole history.</p>
            <div className="acts">
              <button className="btn sm ring" type="button" onClick={openImport}>
                Choose sessions…
              </button>
              <button className="btn sm ghost" type="button" onClick={declineImportOffer}>
                Not now
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  return (
    <p className="hello-also">
      <Icon name="history" size={15} />
      Worked in Claude Code or Codex on this computer?{' '}
      <button className="link" type="button" onClick={openImport}>
        Bring those sessions over
      </button>
    </p>
  );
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
