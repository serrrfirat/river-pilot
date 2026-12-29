import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { copyText } from '../../clipboard';
import { updateComposerDraft, composerDraft } from '../../composerDrafts';
import { isPicture } from '../../attachmentPreviews';
import { ChatMarkdown, FileHost, FileThread } from '../../hooks';
import { fileHost } from '../../hosts';
import { CodeHeader, Markdown } from '../../Markdown';
import { PictureThumbnail } from '../../PictureThumbnail';
import { acknowledge, acknowledgeListed, pendingSends, settleHeld, useOutbox } from '../../outbox';
import { useQuoteRequests } from '../../QuoteSelection';
import { reportUnscoped } from '../../report';
import { useThreadReferences } from '../../threadReferences';
import type { Item, Thread } from '../../types';
import { useTranscript } from '../../useTranscript';
import { userMessageText } from '../../userMessage';
import { slotStatus } from '../../StatusSlot';
import { groupWork, type WorkRun } from '../../WorkBlock';
import { isMac } from '../../keys';
import { ArtifactCard } from '../artifacts/ArtifactCard';
import { besideOf, BROWSER, openBeside } from '../artifacts/beside';
import { madeDocument } from '../artifacts/library';
import { askInBranch, forkThread } from '../data/actions';
import { chiefOf, isWorking, titleOf } from '../data/model';
import { isNew, useLeftOff } from '../data/leftOff';
import { ownWords, withSends } from '../data/said';
import { markSending } from '../data/sending';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { useWorkView } from '../data/workView';
import { CaptainAvatar, ChiefAvatar } from '../ui/brand';
import { WorkDots, type WorkKind } from '../ui/workDots';
import { Icon } from '../ui/icons';
import { dayLabel, since, timeOf } from '../ui/time';
import { useDismiss } from '../ui/dismiss';
import { AskCard } from '../pages/AskForms';
import { asksLast } from './asks';
import { RetryMenu } from './ModelMenu';
import { branchPoints, type BranchPoint } from './branches';
import { HeldMessage } from './HeldMessage';
import { useEarlier } from './useEarlier';
import { WorkFold } from './WorkFold';
import { foldTalk, isTalk, talkItems, type TalkRun } from './talk';
import { TalkFold } from './TalkFold';
import { lastWords, nowKind, nowWords } from './working';

/** Who speaks for the thread: the Chief, a captain, or a worker answering. */
export type Speaker = 'chief' | 'captain' | 'worker';

const NO_ITEMS: Item[] = [];
/** The line under the latest entry while the thread is at work and its work has not shown yet. */
const STATUS_WORDS = {
  working: 'Working',
  compacting: 'Compacting the conversation',
  retry: 'Trying again',
  delegating: 'Waiting on its threads',
} as const;
const AT_BOTTOM = 24;
/** How near the top of what is loaded the view comes before earlier messages load. */
const NEAR_TOP = 400;
/** Work of at least this long that led to nothing said shows as a line of its own. */
const SILENT_MS = 60_000;
/** How long after opening a conversation it may still move to where the user left it. */
const LANDS_MS = 3000;
/** How many pages of what was said are read to find where the user left it. */
const SEEKS = 6;

/**
 * A thread's conversation as the Claude app reads: the user's messages on
 * the right, the thread's answers in full width, and the work between them
 * folded into one line each. Earlier history loads until it fills the view,
 * then as the user scrolls up; the view keeps to the latest while it is there.
 */
export const Conversation = memo(function Conversation({
  thread,
  speaker,
  hue,
  before,
}: {
  thread: Thread;
  speaker: Speaker;
  /** A captain's project colour, which its avatar wears. */
  hue?: number;
  /** What opens the conversation, above its first message. */
  before?: ReactNode;
}) {
  const allItems = useApp((state) => state.items);
  const allQueued = useApp((state) => state.queued);
  const threads = useApp((state) => state.threads);
  const initial = useMemo(() => {
    const own = allItems.filter((item) => item.threadId === thread.id);
    return own.length ? own : NO_ITEMS;
  }, [allItems, thread.id]);
  const queued = useMemo(
    () => allQueued.filter((message) => message.threadId === thread.id),
    [allQueued, thread.id],
  );
  const history = useTranscript(transcripts, thread.id, initial);
  const items = history.items;
  const outbox = useOutbox(thread.id);
  const pending = useMemo(
    () => pendingSends(queued, outbox, new Set(items.map((item) => item.id))),
    [items, queued, outbox],
  );
  // What the host shows settles what the outbox held, as in the classic chat.
  useEffect(() => {
    const received = new Set(items.map((item) => item.id));
    const listed = new Set(queued.map((message) => message.id));
    const held = outbox.filter(
      (message) => received.has(message.item.id) || listed.has(message.item.id),
    );
    const done = held.filter((message) => message.state === 'delivered');
    acknowledge(done.filter((message) => received.has(message.item.id)).map((m) => m.item.id));
    if (history.loaded) acknowledgeListed(done.map((message) => message.item.id));
    settleHeld(
      held.filter((message) => message.state === 'failed').map((message) => message.item.id),
    );
  }, [items, queued, outbox, history.loaded]);

  // A message on its way already counts as the next turn: Working shows with it, in the same
  // frame, and gives way to the work itself once that arrives (`slotStatus`, as the classic chat).
  // One the host holds for the turn's end starts nothing until then.
  const holds = (send: (typeof pending)[number]) =>
    send.state === 'delivered' && send.delivery === 'queue';
  const sending = pending.some((send) => send.state !== 'failed' && !holds(send));
  useLayoutEffect(() => {
    markSending(thread.id, sending);
    return () => markSending(thread.id, false);
  }, [thread.id, sending]);
  const status =
    history.loaded || sending
      ? slotStatus({
          status: thread.status,
          items,
          compacting: !!thread.compacting,
          retry: !!thread.retry,
          sending,
          waits: false,
        })
      : 'none';
  const working = isWorking(thread);
  // A thread's orders come from the ones it answers to, and its reports go back there. The Chief
  // is always one: a thread on another computer isn't marked as reporting to it.
  const chief = chiefOf(threads)?.id;
  const { reportsTo, parent } = thread;
  const callers = useMemo(
    () => new Set([chief, reportsTo, parent].filter((id): id is string => !!id)),
    [chief, reportsTo, parent],
  );
  // What was said before the loaded items, in brief, until they load.
  const earlier = useEarlier(thread.id, history.loaded ? history.before : undefined);
  const brief = useMemo(() => {
    const held = new Set(items.map((item) => item.id));
    return earlier.items.filter((item) => !held.has(item.id));
  }, [earlier.items, items]);
  const briefly = useMemo(() => new Set(brief.map((item) => item.id)), [brief]);
  // The Chief answers to no thread: what it sends others stays with its work.
  const said = useMemo(
    () => (speaker === 'chief' ? items : withSends(items, callers)),
    [items, speaker, callers],
  );
  const all = useMemo(
    () =>
      brief.length
        ? [...brief, ...said].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity))
        : said,
    [brief, said],
  );
  // Between the user and the Chief, what threads say to each other folds away: one quiet line
  // for each stretch of it, which opens on asking.
  const entries = useMemo(
    () => asksLast(foldTalk(groupWork(all, working), speaker, callers)),
    [all, working, speaker, callers],
  );
  // Questions sit at their turn's end; what the turn does now is the entry before them.
  const latestEntry = entries.findLast(
    (entry) => entry.kind !== 'question' && entry.kind !== 'approval',
  );
  const folded = working && latestEntry?.kind === 'work';
  const statusSaid =
    status in STATUS_WORDS ? STATUS_WORDS[status as keyof typeof STATUS_WORDS] : undefined;
  // Work already under way says it on its own line, Working or Trying again: one line, not two.
  const statusWords = folded ? undefined : statusSaid;
  const foldWords = folded && status !== 'working' ? statusSaid : undefined;
  const names = useMemo(
    () => Object.fromEntries(threads.map((each) => [each.id, titleOf(each)])),
    [threads],
  );
  // Only what it works on: the work under way is the line under the latest entry, saying what
  // it does now, and each finished run of work shows when the answer it led to is asked for it.
  const lite = useWorkView() === 'lite';
  const liveRun = lite && folded ? (latestEntry as WorkRun) : undefined;
  // Between an answer and the turn's next step the line stays, saying Working, so the turn never
  // looks over before it is. It comes a moment late: a turn's last answer lands just before the
  // turn ends, and the line should not blink under it.
  const between = useLate(
    lite &&
      thread.status === 'running' &&
      !statusWords &&
      latestEntry?.kind === 'assistant' &&
      latestEntry.state !== 'running'
      ? latestEntry.id
      : undefined,
  );
  const liveWords = useMemo(
    () =>
      liveRun
        ? // Compacting and trying again say more than the step they interrupt.
          status === 'compacting' || status === 'retry'
          ? statusSaid
          : nowWords(liveRun.items, names)
        : (statusWords ?? (between ? STATUS_WORDS.working : undefined)),
    [liveRun, names, status, statusSaid, statusWords, between],
  );
  const liveKind: WorkKind =
    status === 'compacting'
      ? 'compact'
      : status === 'retry'
        ? 'retry'
        : liveRun
          ? nowKind(liveRun.items)
          : status === 'delegating'
            ? 'crew'
            : 'think';
  const foldKind: WorkKind | undefined =
    status === 'compacting' ? 'compact' : status === 'retry' ? 'retry' : undefined;
  const owners = useMemo(() => (lite ? workOwners(entries) : undefined), [lite, entries]);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const shown = useMemo(
    () =>
      owners
        ? entries.filter((entry) => {
            if (entry.kind !== 'work') return true;
            const answer = owners.get(entry.id);
            if (answer) return opened.has(answer);
            // A long stretch that ended with nothing said would read as nothing done.
            return entry !== liveRun && lasted(entry as WorkRun) >= SILENT_MS;
          })
        : entries,
    [entries, owners, opened, liveRun],
  );
  // Where the user left off: a line before the first thing said since.
  const left = useLeftOff(thread.id, items, history.loaded);
  const oldest = all[0]?.at;
  // Until what is loaded reaches back to there, which was first can't be told.
  const reaches = !left.look || history.before === null || (!!oldest && oldest <= left.look.last);
  const firstNew = useMemo(
    () =>
      reaches && left.look
        ? shown.find(
            (entry) => entry.kind !== 'work' && entry.kind !== 'talk' && isNew(entry as Item, left),
          )?.id
        : undefined,
    [reaches, left, shown],
  );
  const withWork = useMemo(() => new Set(owners?.values()), [owners]);
  const references = useThreadReferences(thread.id);
  const lastAnswer = useMemo(
    () =>
      said.findLast(
        (item) => item.kind === 'assistant' && item.text.trim() && !isTalk(item, speaker, callers),
      )?.id,
    [said, speaker, callers],
  );

  const branches = useMemo(
    () => branchPoints(items, history.before !== null),
    [items, history.before],
  );
  // The answer or message whose branch is being made: its button shows it at once.
  const [branching, setBranching] = useState<string | null>(null);
  const branch = useCallback(
    (key: string, before: string | undefined, text: string, options: BranchOptions) => {
      setBranching(key);
      askInBranch(thread, before, text, options)
        .then((id) => go({ page: 'thread', id }), reportUnscoped)
        .finally(() => setBranching((current) => (current === key ? null : current)));
    },
    [thread],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  // Where the view last went to the latest on its own: a scroll that lands there is not the
  // user's, even when the column changed size again before it was heard.
  const kept = useRef(-1);
  const size = useRef({ width: 0, height: 0 });
  const keepLatest = useCallback((element: HTMLDivElement) => {
    element.scrollTop = element.scrollHeight;
    kept.current = element.scrollTop;
    size.current = { width: element.clientWidth, height: element.clientHeight };
  }, []);
  // What the user read when earlier messages landed: the entry at the top of the view, and where.
  const reading = useRef<{ entry?: Element; at: number; top: number; height: number } | null>(null);
  const landing = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const edge = element.getBoundingClientRect().top;
    const entry = [...(element.firstElementChild?.children ?? [])].find(
      (each) =>
        each.getBoundingClientRect().bottom > edge && !each.matches('.conv-note, .hist-mark'),
    );
    reading.current = {
      entry,
      at: entry?.getBoundingClientRect().top ?? 0,
      top: element.scrollTop,
      height: element.scrollHeight,
    };
  }, []);
  // Opens where the user left off when what is new since is more than a view of it.
  const landed = useRef<object | null>(null);
  const openedAt = useRef(0);
  useLayoutEffect(() => {
    openedAt.current = performance.now();
  }, [thread.id]);
  const land = useCallback(
    (element: HTMLDivElement) => {
      if (!firstNew || landed.current === left) return;
      landed.current = left;
      if (!left.opened || performance.now() - openedAt.current > LANDS_MS) return;
      const line = element.querySelector('.left-off');
      if (!line) return;
      const top = line.getBoundingClientRect().top - element.getBoundingClientRect().top;
      if (top >= 0) return;
      element.scrollTop += top - 16;
      pinned.current = false;
      setAway(true);
    },
    [firstNew, left],
  );
  // Keeps to the latest while the user is there: after each change, and on open. Elsewhere,
  // earlier messages land above and the view stays where the user reads.
  useLayoutEffect(() => {
    const element = scroller.current;
    const place = reading.current;
    reading.current = null;
    if (!element) return;
    if (pinned.current) {
      keepLatest(element);
      land(element);
    } else if (place)
      element.scrollTop =
        place.top +
        (place.entry?.isConnected
          ? place.entry.getBoundingClientRect().top - place.at
          : element.scrollHeight - place.height);
  }, [entries, pending, history.before, keepLatest, land]);
  const { load, loaded, loading, error } = history;
  const more = loaded && history.before !== null;
  const loadEarlier = useCallback(() => void load(landing), [load, landing]);
  // Where the loaded items begin, under what shows in brief.
  const mark = useRef<HTMLDivElement>(null);
  const { more: moreBrief, read: readBrief } = earlier;
  // A page of history is a count of steps, and most steps don't show: a long turn's page can
  // hold next to nothing to read, and too little to scroll. So earlier pages load for as long as
  // the view is near the top of what they show, not only when the user scrolls there. What was
  // said shows in brief meanwhile.
  const fill = useCallback(() => {
    const element = scroller.current;
    // An element with no height is not on screen, and would never fill.
    if (!element?.clientHeight) return;
    if (moreBrief && element.scrollTop < NEAR_TOP) readBrief(landing);
    if (!more || loading || error) return;
    const above = mark.current
      ? element.getBoundingClientRect().top - mark.current.getBoundingClientRect().top
      : element.scrollTop;
    if (above < NEAR_TOP) loadEarlier();
  }, [more, loading, error, loadEarlier, moreBrief, readBrief, landing]);
  useEffect(() => fill(), [fill, entries, history.before]);
  // What was said since the user left may begin before what is loaded: it is looked for in brief.
  const sought = useRef({ left, from: '', pages: 0 });
  useEffect(() => {
    if (!loaded || reaches || !moreBrief) return;
    if (sought.current.left !== left) sought.current = { left, from: '', pages: 0 };
    const { from, pages } = sought.current;
    const at = `${history.before} ${oldest}`;
    if (from === at || pages >= SEEKS) return;
    sought.current = { left, from: at, pages: pages + 1 };
    readBrief(landing);
  }, [loaded, reaches, moreBrief, left, history.before, oldest, readBrief, landing]);
  // What went wrong is for the log; the conversation only offers to try again.
  useEffect(() => {
    if (error) reportUnscoped(error);
  }, [error]);
  // ...and when the column changes size, as when an artifact opens beside it or a picture loads.
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const keep = new ResizeObserver(() => {
      if (pinned.current) keepLatest(element);
      fill();
    });
    keep.observe(element);
    if (element.firstElementChild) keep.observe(element.firstElementChild);
    return () => keep.disconnect();
  }, [keepLatest, fill]);
  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    // A scroll heard after the column changed size, before the size change was, is the layout's.
    const resized =
      element.clientWidth !== size.current.width || element.clientHeight !== size.current.height;
    size.current = { width: element.clientWidth, height: element.clientHeight };
    if (pinned.current && resized) keepLatest(element);
    const bottom =
      (pinned.current && element.scrollTop === kept.current) ||
      element.scrollHeight - element.scrollTop - element.clientHeight < AT_BOTTOM;
    pinned.current = bottom;
    setAway(!bottom);
    fill();
  }, [fill, keepLatest]);

  // What was said last while the user was at the latest: what comes after it while they read
  // further up has arrived out of sight, which the way back down says.
  const [met, setMet] = useState<{ thread: string; id?: string }>({ thread: thread.id });
  const lastSaid = useMemo(() => shown.findLast(isSaid)?.id, [shown]);
  if (!away && (met.thread !== thread.id || met.id !== lastSaid))
    setMet({ thread: thread.id, id: lastSaid });
  const arrived = useMemo(() => {
    const at =
      away && met.thread === thread.id ? shown.findIndex((each) => each.id === met.id) : -1;
    return at < 0 ? 0 : shown.slice(at + 1).filter(isSaid).length;
  }, [away, met, shown, thread.id]);

  // Work the user asked an answer for opens where they read: above that answer, in view.
  const revealing = useRef<string | null>(null);
  const toggleWork = useCallback(
    (answer: string) => {
      revealing.current = opened.has(answer) ? null : answer;
      setOpened((current) => {
        const next = new Set(current);
        if (next.has(answer)) next.delete(answer);
        else next.add(answer);
        return next;
      });
    },
    [opened],
  );
  useLayoutEffect(() => {
    const answer = revealing.current;
    const element = scroller.current;
    revealing.current = null;
    if (!answer || !element) return;
    const work = [...element.querySelectorAll<HTMLElement>('[data-work-of]')].find(
      (each) => each.dataset.workOf === answer,
    );
    if (!work) return;
    const top = work.getBoundingClientRect().top - element.getBoundingClientRect().top;
    if (top < 0) element.scrollTop += top - 16;
    // Keeping to the latest now would carry the work out of view as it opens.
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < AT_BOTTOM;
    pinned.current = bottom;
    setAway(!bottom);
  }, [opened]);

  const quote = useCallback(
    (text: string) => {
      const quoted = text
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      composerDraft(thread);
      updateComposerDraft(thread.id, (current) => ({
        ...current,
        text: current.text ? `${current.text}\n\n${quoted}\n\n` : `${quoted}\n\n`,
      }));
      document.querySelector<HTMLTextAreaElement>('.rp .composer textarea')?.focus();
    },
    [thread],
  );

  // "Quote in message" on an artifact's page beside this conversation writes here.
  useQuoteRequests(thread.id, quote);
  useOpensNewArtifacts(thread.id, items);

  // A day divider goes before the first entry of each day.
  const days = useMemo(() => {
    const starts = new Map<string, string>();
    let day = '';
    for (const entry of shown) {
      const at =
        entry.kind === 'work'
          ? (entry as WorkRun).items[0]?.at
          : entry.kind === 'talk'
            ? talkItems(entry as TalkRun)[0]?.at
            : (entry as Item).at;
      if (!at) continue;
      const label = dayLabel(at);
      if (label === day) continue;
      day = label;
      starts.set(entry.id, label);
    }
    return starts;
  }, [shown]);
  // The first entry of the loaded items, when some before it show in brief.
  const begins = useMemo(() => {
    if (!briefly.size) return undefined;
    const last = shown.findLastIndex((entry) =>
      entry.kind === 'talk'
        ? talkItems(entry as TalkRun).some((item) => briefly.has(item.id))
        : briefly.has(entry.id),
    );
    return shown[last + 1]?.id ?? 'end';
  }, [shown, briefly]);
  const markOf = (id: string) =>
    begins === id ? <div className="hist-mark" ref={mark} aria-hidden="true" /> : null;
  const dayOf = (id: string) => {
    const label = days.get(id);
    return label ? (
      <div className="day-div">
        <span>{label}</span>
      </div>
    ) : null;
  };
  const leftOffOf = (id: string) =>
    id === firstNew && left.look ? (
      <div className="left-off" role="separator" aria-label={`New since ${since(left.look.at)}`}>
        <span>New since {since(left.look.at)}</span>
      </div>
    ) : null;

  return (
    <FileHost value={fileHost(thread) ?? null}>
      <FileThread value={thread.id}>
        <ChatMarkdown value>
          <CodeHeader value>
            <div className="th-body tail" ref={scroller} onScroll={onScroll}>
              <div className="th-col">
                {loading && !all.length && <p className="conv-note">Opening…</p>}
                {more && !error && !brief.length && items.length > 0 && (
                  // Its place is kept while nothing loads, so the messages under it don't move.
                  <p
                    className="conv-note"
                    role={loading ? 'status' : undefined}
                    style={{ visibility: loading ? 'visible' : 'hidden' }}
                  >
                    Loading earlier messages…
                  </p>
                )}
                {error && (
                  <p className="conv-note" role="status">
                    {loaded ? 'Earlier messages didn’t load.' : 'The messages didn’t load.'}{' '}
                    <button className="link" type="button" onClick={loadEarlier}>
                      Try again
                    </button>
                  </p>
                )}
                {before}
                {shown.map((entry) => {
                  if (entry.kind === 'talk')
                    return (
                      <Fragment key={entry.id}>
                        {markOf(entry.id)}
                        {dayOf(entry.id)}
                        <TalkFold run={entry as TalkRun} names={names} cwd={thread.cwd} />
                      </Fragment>
                    );
                  if (entry.kind === 'work') {
                    const answer = owners?.get(entry.id);
                    return (
                      <Fragment key={entry.id}>
                        {markOf(entry.id)}
                        {dayOf(entry.id)}
                        <WorkFold
                          run={entry as WorkRun}
                          titles={names}
                          opened={!!answer}
                          answer={answer}
                          gist={
                            lite && !answer ? lastWords((entry as WorkRun).items, names) : undefined
                          }
                          doing={entry === latestEntry ? foldWords : undefined}
                          doingKind={entry === latestEntry ? foldKind : undefined}
                        />
                      </Fragment>
                    );
                  }
                  const item = entry as Item;
                  return (
                    <Fragment key={item.id}>
                      {markOf(item.id)}
                      {dayOf(item.id)}
                      {leftOffOf(item.id)}
                      <Entry
                        item={item}
                        thread={thread}
                        speaker={speaker}
                        hue={hue}
                        names={names}
                        cwd={thread.cwd}
                        references={references}
                        latest={item.id === lastAnswer}
                        brief={briefly.has(item.id)}
                        branch={branches.get(item.id)}
                        branching={branching === item.id}
                        onBranch={branch}
                        onQuote={quote}
                        work={
                          withWork.has(item.id)
                            ? { shown: opened.has(item.id), onToggle: () => toggleWork(item.id) }
                            : undefined
                        }
                        onFork={() =>
                          void forkThread(thread, item.id).then(
                            (created) => go({ page: 'thread', id: created.id }),
                            reportUnscoped,
                          )
                        }
                      />
                    </Fragment>
                  );
                })}
                {markOf('end')}
                {pending.map((send) => {
                  const { item, state } = send;
                  const words = <MyWords item={item} cwd={thread.cwd} references={references} />;
                  if (holds(send))
                    return (
                      <HeldMessage key={item.id} threadId={thread.id} request={item.id}>
                        {words}
                      </HeldMessage>
                    );
                  // Once the host has it, it reads as sent while its turn starts.
                  return (
                    <div
                      className={`me m-host${state === 'delivered' ? '' : ' is-pending'}`}
                      key={item.id}
                    >
                      {state !== 'delivered' && (
                        <small>{state === 'failed' ? 'Not sent yet' : 'Sending'}</small>
                      )}
                      {words}
                    </div>
                  );
                })}
                {liveWords &&
                  (lite ? (
                    <div className="wf is-live is-status is-now" role="status">
                      <span className="wf-h">
                        <WorkDots kind={liveKind} />
                        <span className="wf-said" key={liveWords}>
                          {liveWords}
                        </span>
                      </span>
                    </div>
                  ) : (
                    <div className="wf is-live is-status" role="status">
                      <span className="wf-h">
                        <WorkDots kind={liveKind} />
                        <b>{liveWords}</b>
                      </span>
                    </div>
                  ))}
                {!all.length && !pending.length && history.loaded && !before && (
                  <p className="conv-note">
                    {!history.stale
                      ? 'Nothing here yet. Say what you need below.'
                      : history.stale.state === 'offline'
                        ? `${history.stale.host} isn’t answering. The messages show once it does.`
                        : `Getting the messages from ${history.stale.host}…`}
                  </p>
                )}
                <div className="jump-w">
                  <button
                    className={`jump${away ? ' is-on' : ''}`}
                    type="button"
                    tabIndex={away ? 0 : -1}
                    onClick={() => {
                      const element = scroller.current;
                      if (!element) return;
                      pinned.current = true;
                      element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
                    }}
                  >
                    <Icon name="down" size={14} stroke={2} />
                    {arrived
                      ? `${arrived} new ${arrived === 1 ? 'message' : 'messages'}`
                      : 'Jump to the latest'}
                    {/* The line that says what it does is out of sight down there. */}
                    {away && liveWords && <span className="jump-now">{liveWords}</span>}
                  </button>
                </div>
              </div>
            </div>
          </CodeHeader>
        </ChatMarkdown>
      </FileThread>
    </FileHost>
  );
});

/**
 * What the user wrote, as they wrote it: its line breaks kept, its @ threads,
 * files and artifacts as chips, and the pictures it carried beneath.
 */
function MyWords({
  item,
  cwd,
  references,
}: {
  item: Item;
  cwd: string;
  references: ReturnType<typeof useThreadReferences>;
}) {
  const pictures = (item.attachments ?? []).filter((each) => isPicture(each.mediaType));
  return (
    <>
      <div className="me-t">
        {/* An answer reads as what was picked, not the record River Pilot sends the thread. */}
        <Markdown
          text={ownWords(userMessageText(item))}
          at={item.at}
          breaks
          cwd={cwd}
          {...references}
        />
      </div>
      {pictures.length > 0 && (
        <div className="me-pics">
          {pictures.map((picture) => (
            <PictureThumbnail key={picture.path} path={picture.path} className="me-pic" />
          ))}
        </div>
      )}
    </>
  );
}

/** A message's buttons. One shown in brief keeps their place, so nothing moves as it loads. */
function Bar({ brief, children }: { brief: boolean; children: ReactNode }) {
  return brief ? <div className="bar-brief">{children}</div> : children;
}

interface BranchOptions {
  model?: string;
  attachments?: Item['attachments'];
}

function Entry({
  item,
  thread,
  speaker,
  hue,
  names,
  cwd,
  references,
  latest,
  brief,
  branch,
  branching,
  onBranch,
  onQuote,
  onFork,
  work,
}: {
  item: Item;
  thread: Thread;
  speaker: Speaker;
  hue?: number;
  names: Record<string, string>;
  cwd: string;
  references: ReturnType<typeof useThreadReferences>;
  latest: boolean;
  /** Shown before the item itself loads, perhaps cut short: nothing to copy or act on yet. */
  brief: boolean;
  branch?: BranchPoint;
  branching: boolean;
  onBranch(key: string, before: string | undefined, text: string, options: BranchOptions): void;
  onQuote(text: string): void;
  onFork(): void;
  /** The work behind this answer, when it shows only on asking. */
  work?: WorkToggle;
}) {
  const streaming = item.state === 'running';
  const [editing, setEditing] = useState(false);
  const retry =
    branch && item.kind === 'assistant'
      ? (model?: string) =>
          onBranch(item.id, branch.before, branch.question.text, {
            model,
            attachments: branch.question.attachments,
          })
      : undefined;
  switch (item.kind) {
    case 'peer': {
      // What the thread a captain answers to sent it: a note, not a turn of the user's.
      const from = (item.from && names[item.from]) || 'another thread';
      return (
        <div className="me m-host">
          <small>
            <Icon name="flag" size={13} />
            From {from}
          </small>
          <MyWords item={item} cwd={cwd} references={references} />
          <Bar brief={brief}>
            <MeBar text={ownWords(item.text)} at={item.at} />
          </Bar>
        </div>
      );
    }
    case 'user': {
      const from = item.from && (names[item.from] ?? 'another thread');
      if (editing && branch)
        return (
          <EditBox
            text={item.text}
            busy={branching}
            onCancel={() => setEditing(false)}
            onSend={(text) =>
              onBranch(item.id, branch.before, text, { attachments: item.attachments })
            }
          />
        );
      return (
        <div className="me m-host">
          {(from || item.scheduled) && (
            <small>
              <Icon name={from ? 'flag' : 'clock'} size={13} />
              {from ? `From ${from}` : 'Scheduled'}
            </small>
          )}
          <MyWords item={item} cwd={cwd} references={references} />
          <Bar brief={brief}>
            <MeBar
              text={ownWords(userMessageText(item))}
              at={item.at}
              onEdit={branch ? () => setEditing(true) : undefined}
            />
          </Bar>
        </div>
      );
    }
    case 'assistant': {
      const body = (
        <Markdown text={item.text} at={item.at} cwd={cwd} streaming={streaming} {...references} />
      );
      if (speaker !== 'worker')
        return (
          <div className="say m-host">
            {speaker === 'chief' ? <ChiefAvatar size={26} still /> : <CaptainAvatar hue={hue} />}
            <div>
              <div className="say-n">
                {speaker === 'chief' ? 'Chief of Staff' : 'Captain'}
                {item.to && names[item.to] && ` to ${names[item.to]}`}
                {item.at && ` · ${timeOf(item.at)}`}
              </div>
              <div className="say-t md-body">{body}</div>
              {!streaming && (
                <Bar brief={brief}>
                  <AnswerBar
                    thread={thread}
                    text={item.text}
                    at={item.at}
                    latest={latest}
                    retrying={branching}
                    onRetry={retry}
                    onQuote={onQuote}
                    work={work}
                  />
                </Bar>
              )}
            </div>
          </div>
        );
      return (
        <>
          <div
            className={`answer m-host rich md-body${item.display === 'background' ? ' is-bg' : ''}`}
          >
            {body}
          </div>
          {!streaming && (
            <Bar brief={brief}>
              <AnswerBar
                thread={thread}
                text={item.text}
                at={item.at}
                latest={latest}
                retrying={branching}
                onRetry={retry}
                onQuote={onQuote}
                // A message sent with a tool is a step in its turn, not a place to fork from.
                onFork={item.tool ? undefined : onFork}
                work={work}
              />
            </Bar>
          )}
        </>
      );
    }
    case 'error':
      return (
        <div className="strip is-err" role="note">
          <Icon name="alert" size={15} />
          <span>{firstLine(item.text)}</span>
        </div>
      );
    case 'system':
      return (
        <div className="day-div compact">
          <span>{firstLine(item.text)}</span>
        </div>
      );
    case 'question':
    case 'approval':
      return <AskCard item={item} thread={thread} />;
    case 'tool':
      // Of the tool calls kept out of the work, an artifact or plan it made shows as its card.
      return madeDocument(item) ? <ArtifactCard item={item} thread={thread} /> : null;
    case 'compaction':
      return (
        <div className="day-div compact">
          <span>Compacted. Everything above stays here; the model sees a summary of it.</span>
        </div>
      );
    default:
      return null;
  }
}

// How far back a new artifact may have been made and still open on its own: the time it takes
// the transcript to arrive after the conversation opens.
const NEW_ENOUGH_MS = 5000;

/**
 * Opens each artifact the conversation's thread makes while the user is on it, beside the chat,
 * as the Claude app does. Ones already made when the conversation opened, and older ones that
 * load as the user scrolls up, stay as their cards.
 */
function useOpensNewArtifacts(threadId: string, items: readonly Item[]) {
  const seen = useRef<Set<string> | null>(null);
  // When the conversation opened: the first time it heard its items.
  const opened = useRef(0);
  useEffect(() => {
    if (!opened.current) opened.current = Date.now();
    const made = items.flatMap((item) => {
      const document = item.kind === 'tool' ? madeDocument(item) : undefined;
      return document?.kind === 'brief' ? [{ id: document.id, at: item.at }] : [];
    });
    if (!seen.current) {
      seen.current = new Set(
        made
          .filter(({ at }) => !at || Date.parse(at) < opened.current - NEW_ENOUGH_MS)
          .map(({ id }) => id),
      );
    }
    for (const { id, at } of made) {
      if (seen.current.has(id)) continue;
      seen.current.add(id);
      // A page the user is on keeps the pane: the artifact waits on its card.
      if (at && Date.parse(at) >= opened.current - NEW_ENOUGH_MS && besideOf(threadId) !== BROWSER)
        openBeside(threadId, id);
    }
  }, [threadId, items]);
}

/**
 * A question or an approval in the conversation, answered right here: its options or one's own
 * words, or what it would run with Allow once and Decline. Needs you keeps it as well, as the
 * overview; an answer in either place goes to the thread and settles both.
 */
/** Under an answer: Copy, Retry on any model, Quote, Fork from here, and when it was written. */
function AnswerBar({
  thread,
  text,
  at,
  latest,
  retrying,
  onRetry,
  onQuote,
  onFork,
  work,
}: {
  thread: Thread;
  text: string;
  at?: string;
  latest: boolean;
  /** A retry of this answer is being forked. */
  retrying: boolean;
  /** Absent when there is no message of the user's to ask again. */
  onRetry?(model?: string): void;
  onQuote(text: string): void;
  onFork?(): void;
  work?: WorkToggle;
}) {
  const [copied, setCopied] = useState(false);
  const [menu, setMenu] = useState(false);
  const retryWrap = useRef<HTMLSpanElement>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  useDismiss(retryWrap, menu, closeMenu);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div
      className={`mb${latest || copied || menu || retrying || work?.shown ? ' is-on' : ''}`}
      role="toolbar"
      aria-label="Answer actions"
    >
      <button
        type="button"
        aria-label={copied ? 'Copied' : 'Copy'}
        title="Copy"
        onClick={() => void copyText(text).then(() => setCopied(true), reportUnscoped)}
      >
        <Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      {onRetry && (
        <span className="mn" ref={retryWrap}>
          <button
            type="button"
            className={retrying ? 'is-busy' : undefined}
            aria-label={retrying ? 'Retrying in a fork' : 'Retry'}
            title={retrying ? 'Retrying in a fork…' : 'Retry'}
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-busy={retrying}
            disabled={retrying}
            onClick={() => setMenu((open) => !open)}
          >
            <Icon name="refresh" size={15} />
          </button>
          {menu && (
            <RetryMenu
              thread={thread}
              onRetry={(model) => {
                setMenu(false);
                onRetry(model);
              }}
            />
          )}
        </span>
      )}
      <button
        type="button"
        aria-label="Quote in your message"
        title="Quote"
        onClick={() => onQuote(text)}
      >
        <Icon name="quote" size={15} />
      </button>
      {onFork && (
        <button type="button" aria-label="Fork from here" title="Fork from here" onClick={onFork}>
          <Icon name="fork" size={15} />
        </button>
      )}
      {work && (
        <button
          type="button"
          aria-pressed={work.shown}
          aria-label="Show the work"
          title={work.shown ? 'Hide the work' : 'Show the work'}
          onClick={work.onToggle}
        >
          <Icon name="list" size={15} />
        </button>
      )}
      {at && <span className="mb-t">{timeOf(at)}</span>}
    </div>
  );
}

/** Under the user's own message: Copy, and Edit where it can branch. */
function MeBar({ text, at, onEdit }: { text: string; at?: string; onEdit?(): void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className={`mb me-b${copied ? ' is-on' : ''}`} role="toolbar" aria-label="Your message">
      {at && <span className="mb-t">{timeOf(at)}</span>}
      <button
        type="button"
        aria-label={copied ? 'Copied' : 'Copy'}
        title="Copy"
        onClick={() => void copyText(text).then(() => setCopied(true), reportUnscoped)}
      >
        <Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      {onEdit && (
        <button type="button" aria-label="Edit" title="Edit" onClick={onEdit}>
          <Icon name="pencil" size={15} />
        </button>
      )}
    </div>
  );
}

/**
 * Your message, open to change. Sending asks the new words in a fork made just before it;
 * this thread keeps the message as it was.
 */
function EditBox({
  text,
  busy,
  onCancel,
  onSend,
}: {
  text: string;
  /** The fork is being made. */
  busy: boolean;
  onCancel(): void;
  onSend(text: string): void;
}) {
  const [value, setValue] = useState(text);
  const area = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = area.current!;
    fit(element);
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  const ready = !!value.trim() && !busy;
  return (
    <div className="me m-host is-edit">
      <small>You · editing</small>
      <div className="edit-box">
        <textarea
          ref={area}
          aria-label="Edit your message"
          rows={3}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            fit(event.target);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              if (ready) onSend(value.trim());
            }
          }}
        />
        <div className="edit-b">
          <span>Sending asks this in a fork from here. This thread stays as it is.</span>
          <span className="grow" />
          <button className="btn sm ghost" type="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="btn sm pri"
            type="button"
            disabled={!ready}
            aria-busy={busy}
            onClick={() => onSend(value.trim())}
          >
            {busy ? (
              'Forking…'
            ) : (
              <>
                Send <kbd>{isMac() ? '⌘↵' : 'Ctrl ↵'}</kbd>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Grows a text box with its text, up to a third of the window. */
function fit(element: HTMLTextAreaElement) {
  element.style.height = 'auto';
  element.style.height = `${Math.min(element.scrollHeight, window.innerHeight / 3)}px`;
}

/** Whether an entry says something: a finished message, or a question for the user. */
const isSaid = (entry: Item | WorkRun | TalkRun) =>
  entry.kind === 'question' ||
  entry.kind === 'approval' ||
  entry.kind === 'peer' ||
  ((entry.kind === 'user' || entry.kind === 'assistant') && (entry as Item).state !== 'running');

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** How long a finished run of work took, from its first step to its last. */
function lasted({ items }: WorkRun): number {
  const from = Date.parse(items[0]?.at ?? '');
  const last = items.at(-1);
  const to = Date.parse(last?.doneAt ?? last?.at ?? '');
  return to - from || 0;
}

interface WorkToggle {
  shown: boolean;
  onToggle(): void;
}

/**
 * Which answer each finished run of work led to: the next answer of the same turn. Work with no
 * answer after it, as work still under way, belongs to none.
 */
export function workOwners(entries: readonly (Item | WorkRun | TalkRun)[]): Map<string, string> {
  const owners = new Map<string, string>();
  let waiting: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'work') waiting.push(entry.id);
    else if (entry.kind === 'assistant') {
      for (const id of waiting) owners.set(id, entry.id);
      waiting = [];
    } else if (entry.kind === 'user' || entry.kind === 'peer') waiting = [];
    // Talk between threads in the middle of a turn leaves its work with the answer it leads to.
  }
  return owners;
}

/** How long a turn's answer stands alone before the line under it says the turn goes on. */
const BETWEEN_STEPS_MS = 700;

/** Whether `key` has stayed the same for a moment: false as soon as it changes or goes. */
function useLate(key: string | undefined): boolean {
  const [late, setLate] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setLate(key), BETWEEN_STEPS_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && late === key;
}
