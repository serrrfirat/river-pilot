import { memo, useMemo, useState } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { Item, PullRequest, Thread } from '../../types';
import { useTranscript } from '../../useTranscript';
import { nowWords } from '../conversation/working';
import { isWorking, projectThreads, shapeOf, titleOf, type Project } from '../data/model';
import { prState } from '../data/prs';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { firstParagraph, turnsOf } from '../data/turns';
import { reviewOfPr, verdictWords } from '../data/verdict';
import { Icon } from '../ui/icons';
import { Shape } from '../ui/Shape';
import { ago, whenOf } from '../ui/time';
import { AskCard } from './AskForms';
import { headline, kindOf } from './NeedsPage';

const NO_ITEMS: Item[] = [];
/** The finished threads shown at first, and how many more each "Show more" adds. */
const FIRST = 5;
const MORE = 10;

/**
 * A project, as what it holds for you: what waits on you (asks answered right here), what its
 * threads are on now, one line each, and what they finished lately, each with what came of it.
 */
export function ProjectUpdates({
  project,
  needs,
  captain,
  prs,
}: {
  project: Project;
  needs: readonly HumanNeed[];
  captain: Thread | undefined;
  /** The project's pull requests, merged ones too, newest first. */
  prs: readonly PullRequest[];
}) {
  const threads = projectThreads(project);
  const ids = new Set(threads.map((thread) => thread.id));
  const waiting = needs.filter((need) => !need.dismissed && ids.has(need.threadId));
  const waitsOn = new Set(waiting.map((need) => need.threadId));
  // One that waits on you shows once, under Needs you.
  const working = threads
    .filter((thread) => isWorking(thread) && !waitsOn.has(thread.id))
    .sort(byRecent);
  const done = threads
    .filter(
      (thread) =>
        !isWorking(thread) &&
        thread.id !== captain?.id &&
        !waitsOn.has(thread.id) &&
        !!thread.lastUsedAt &&
        thread.placement !== 'retired' &&
        !thread.deleted,
    )
    .sort(byRecent);
  return (
    <section className="pg-main pj">
      {waiting.length > 0 && <Waiting needs={waiting} threads={threads} />}
      <Working threads={working} />
      <Done threads={done} prs={prs} />
    </section>
  );
}

const byRecent = (a: Thread, b: Thread) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '');

/** What in the project waits on you: an ask is answered here, anything else opens its card. */
function Waiting({ needs, threads }: { needs: readonly HumanNeed[]; threads: readonly Thread[] }) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  return (
    <section className="pj-sec" aria-labelledby="pj-needs">
      <h3 className="pj-h" id="pj-needs">
        Needs you<span>{needs.length}</span>
      </h3>
      <div className="pj-needs">
        {needs.map((need) => {
          const thread = byId.get(need.threadId);
          return need.question && thread && !need.memory ? (
            <AskCard key={need.id} item={need.question} thread={thread} from />
          ) : (
            <NeedRow key={need.id} need={need} />
          );
        })}
      </div>
    </section>
  );
}

function NeedRow({ need }: { need: HumanNeed }) {
  const [icon, kind] = kindOf(need);
  return (
    <div className="pj-row is-need">
      <span className="pj-i">
        <Icon name={icon} size={14} />
      </span>
      <span className="pj-t">
        <button
          className="pj-open"
          type="button"
          onClick={() => go({ page: 'needs', id: need.id })}
        >
          {headline(need)}
        </button>
        <small>
          {kind} from {need.threadTitle}
        </small>
      </span>
      <span className="pj-m">
        <time dateTime={need.since}>{ago(need.since)}</time>
        <Icon name="right" size={14} />
      </span>
    </div>
  );
}

/** What each working thread is on now, one line each. */
function Working({ threads }: { threads: readonly Thread[] }) {
  const alerts = useApp((state) => state.alerts);
  const all = useApp((state) => state.threads);
  const names = useMemo(
    () => Object.fromEntries(all.map((thread) => [thread.id, titleOf(thread)])),
    [all],
  );
  return (
    <section className="pj-sec" aria-labelledby="pj-work">
      <h3 className="pj-h" id="pj-work">
        Working now{threads.length > 0 && <span>{threads.length}</span>}
      </h3>
      {threads.length ? (
        <ul className="pj-list">
          {threads.map((thread) => (
            <WorkingRow
              key={thread.id}
              thread={thread}
              alerts={alerts[thread.id] ?? 0}
              names={names}
            />
          ))}
        </ul>
      ) : (
        <p className="pj-none">Nothing is running right now.</p>
      )}
    </section>
  );
}

const WorkingRow = memo(function WorkingRow({
  thread,
  alerts,
  names,
}: {
  thread: Thread;
  alerts: number;
  names: Record<string, string>;
}) {
  const history = useTranscript(transcripts, thread.id, NO_ITEMS);
  const words = useMemo(() => liveWords(history.items, names), [history.items, names]);
  return (
    <li className="pj-row is-one">
      <Shape {...shapeOf(thread, alerts)} />
      <span className="pj-t">
        <button
          className="pj-open"
          type="button"
          onClick={() => go({ page: 'thread', id: thread.id })}
        >
          {titleOf(thread)}
        </button>
        <small>{words}</small>
      </span>
    </li>
  );
});

/** What a thread is doing now: the newest step of its latest request that says something. */
export function liveWords(items: readonly Item[], names: Record<string, string>): string {
  let start = items.length;
  while (start > 0 && items[start - 1].kind !== 'user' && items[start - 1].kind !== 'peer') start--;
  return nowWords(items.slice(start), names);
}

/** What the project's threads finished lately, newest first, each with what came of it. */
function Done({ threads, prs }: { threads: readonly Thread[]; prs: readonly PullRequest[] }) {
  const alerts = useApp((state) => state.alerts);
  const [count, setCount] = useState(FIRST);
  const prOf = useMemo(() => {
    const latest = new Map<string, PullRequest>();
    for (const pr of prs) if (!latest.has(pr.threadId)) latest.set(pr.threadId, pr);
    return latest;
  }, [prs]);
  const rest = threads.length - count;
  return (
    <section className="pj-sec" aria-labelledby="pj-done">
      <h3 className="pj-h" id="pj-done">
        Done lately
      </h3>
      {threads.length ? (
        <ul className="pj-list">
          {threads.slice(0, count).map((thread) => (
            <DoneRow
              key={thread.id}
              thread={thread}
              alerts={alerts[thread.id] ?? 0}
              pr={prOf.get(thread.id)}
            />
          ))}
        </ul>
      ) : (
        <p className="pj-none">Nothing finished yet.</p>
      )}
      {rest > 0 && (
        <button
          className="link pj-more"
          type="button"
          onClick={() => setCount((now) => now + MORE)}
        >
          Show {Math.min(rest, MORE)} more
        </button>
      )}
    </section>
  );
}

const DoneRow = memo(function DoneRow({
  thread,
  alerts,
  pr,
}: {
  thread: Thread;
  alerts: number;
  pr: PullRequest | undefined;
}) {
  const history = useTranscript(transcripts, thread.id, NO_ITEMS);
  const said = useMemo(() => saidOf(history.items), [history.items]);
  // A merged or closed pull request's review is history: only an open one's still decides.
  const review = useMemo(
    () => (pr && isOpenPr(pr) ? reviewOfPr(history.items, pr) : undefined),
    [history.items, pr],
  );
  const stopped = thread.status === 'failed' || thread.status === 'killed';
  return (
    <li className="pj-row">
      <Shape {...shapeOf(thread, alerts)} />
      <span className="pj-t">
        <button
          className="pj-open"
          type="button"
          onClick={() => go({ page: 'thread', id: thread.id })}
        >
          {titleOf(thread)}
        </button>
        {said ? (
          <small>{said}</small>
        ) : history.loaded ? null : (
          <small className="pj-sk" aria-hidden="true" />
        )}
      </span>
      <span className="pj-m">
        {stopped && <span className="pj-tag is-bad">Stopped</span>}
        {thread.sleep && !stopped && <span className="pj-tag">Asleep</span>}
        {review && (
          <span
            className={`pj-tag is-${review.verdict}`}
            title={`The reviewer's verdict on #${pr!.number} as it stands`}
          >
            {verdictWords(review.verdict)}
          </span>
        )}
        {pr && <PrMark pr={pr} />}
        {thread.lastUsedAt && <time dateTime={thread.lastUsedAt}>{whenOf(thread.lastUsedAt)}</time>}
      </span>
    </li>
  );
});

/** What a thread said once it was through with its latest request, as plain words. */
export function saidOf(items: readonly Item[]): string {
  const reply = turnsOf(items, false).findLast((turn) => turn.reply)?.reply;
  return reply ? firstParagraph(reply.text) : '';
}

const isOpenPr = (pr: PullRequest) => {
  const state = prState(pr);
  return state !== 'merged' && state !== 'closed';
};

/** A thread's pull request, by number, coloured by where it stands; opens it on its host. */
function PrMark({ pr }: { pr: PullRequest }) {
  const state = prState(pr);
  const url = safeWebUrl(pr.url);
  const words =
    state === 'merged'
      ? 'Merged'
      : state === 'closed'
        ? 'Closed'
        : state === 'failing'
          ? 'Checks fail'
          : state === 'running'
            ? 'Checks running'
            : pr.isDraft
              ? 'Draft'
              : 'Ready';
  return (
    <button
      className={`pj-pr is-${state}`}
      type="button"
      title={`#${pr.number} ${pr.title} · ${words}`}
      aria-label={`Pull request #${pr.number}, ${words}`}
      disabled={!url}
      onClick={() => url && void openWebUrl(url).catch(reportUnscoped)}
    >
      <Icon name={state === 'merged' ? 'merge' : 'pr'} size={13} />#{pr.number}
    </button>
  );
}
