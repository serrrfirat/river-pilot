import { useMemo, useState } from 'react';
import { FileThread } from '../../hooks';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { useThreadReferences } from '../../threadReferences';
import type { Item, PullRequest, Thread } from '../../types';
import { useTranscript } from '../../useTranscript';
import { isWorking, projectThreads, titleOf, type Project } from '../data/model';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { bunched, firstParagraph, turnsOf, type Turn } from '../data/turns';
import { Icon } from '../ui/icons';
import { dayLabel, timeOf, whenOf } from '../ui/time';
import { headline, kindOf } from './NeedsPage';

const NO_ITEMS: Item[] = [];
/** The earlier updates shown before "Show more". */
const EARLIER = 4;

/**
 * A project's Updates, summary first: where it stands, what waits on you,
 * the lead's latest word in full, then its earlier ones, one a request, by day.
 */
export function ProjectUpdates({
  project,
  needs,
  lead,
  captain,
  prs,
}: {
  project: Project;
  needs: readonly HumanNeed[];
  lead: Thread | undefined;
  captain: boolean;
  prs: readonly PullRequest[];
}) {
  const threads = projectThreads(project);
  const ids = new Set(threads.map((thread) => thread.id));
  const waiting = needs.filter((need) => !need.dismissed && ids.has(need.threadId));
  const history = useTranscript(transcripts, lead?.id ?? '', NO_ITEMS, !lead);
  const turns = useMemo(
    () => (lead ? turnsOf(history.items, isWorking(lead)) : []),
    [history.items, lead],
  );
  const who = captain ? 'its captain' : 'its worker';
  const answered = turns.filter((turn) => turn.reply);
  const latest = answered.at(-1);
  const open = turns.at(-1)?.open ? turns.at(-1) : undefined;
  const timeless = bunched(turns);
  return (
    <section className="pg-main pu">
      <Standing
        threads={threads}
        waiting={waiting.length}
        prs={prs.length}
        lead={lead}
        last={timeless ? undefined : latest?.at}
      />
      {waiting.length > 0 && <Waiting needs={waiting} />}
      {lead ? (
        <>
          <section className="pu-sec" aria-labelledby="pu-latest">
            <h3 className="pg-h" id="pu-latest">
              Latest from {who}
            </h3>
            {open && open !== latest && <Now turn={open} />}
            {latest ? (
              <Latest turn={latest} lead={lead} timeless={timeless} />
            ) : !open ? (
              <p className="ev-text">{history.loaded ? 'Nothing from it yet.' : 'Opening…'}</p>
            ) : null}
          </section>
          {answered.length > 1 && (
            <Earlier turns={answered.slice(0, -1).reverse()} timeless={timeless} />
          )}
        </>
      ) : (
        <p className="ev-text">
          No lead yet. Ask your Chief of Staff for something here and it starts one.
        </p>
      )}
    </section>
  );
}

/** Where the project stands, in a few words, and what that rests on. */
function Standing({
  threads,
  waiting,
  prs,
  lead,
  last,
}: {
  threads: readonly Thread[];
  waiting: number;
  prs: number;
  lead: Thread | undefined;
  /** When its lead last said something, where that's known. */
  last?: string;
}) {
  const working = threads.filter(isWorking);
  const [tone, words] = working.length
    ? ['live', 'Working now']
    : waiting
      ? ['warn', 'Waiting on you']
      : lead?.status === 'failed'
        ? ['idle', 'Stopped, and its lead needs a look']
        : ['idle', last ? `Quiet since ${quietSince(last)}` : 'Quiet for now'];
  const names = working.slice(0, 2).map(titleOf);
  const facts = [
    working.length
      ? `On ${names.join(working.length > 2 ? ', ' : ' and ')}${working.length > 2 ? ` and ${working.length - 2} more` : ''}`
      : '',
    waiting ? `${waiting} ${waiting === 1 ? 'thing waits' : 'things wait'} on you` : '',
    prs ? `${prs} pull ${prs === 1 ? 'request' : 'requests'} open` : '',
    `${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}`,
  ].filter(Boolean);
  return (
    <header className={`pu-stand is-${tone}`}>
      <span className="pu-dot" aria-hidden="true">
        {tone === 'live' ? <span className="spin sm" /> : null}
      </span>
      <div>
        <h2>{words}</h2>
        <p>{facts.join(' · ')}</p>
      </div>
    </header>
  );
}

const quietSince = (at: string) => {
  const day = dayLabel(at);
  return day === 'Today' ? timeOf(at) : day === 'Yesterday' ? 'yesterday' : whenOf(at);
};

/** What in the project waits on the user, each opening its card in Needs you. */
function Waiting({ needs }: { needs: readonly HumanNeed[] }) {
  return (
    <section className="box pu-waits" aria-label="Waiting on you">
      <header>
        Waiting on you<span>{needs.length}</span>
      </header>
      <div className="bx">
        {needs.map((need) => {
          const [icon, kind] = kindOf(need);
          return (
            <button
              key={need.id}
              className="ev-row as-btn"
              type="button"
              title={headline(need)}
              onClick={() => go({ page: 'needs', id: need.id })}
            >
              <Icon name={icon} size={14} />
              <span>{headline(need)}</span>
              <small>
                {kind} · {need.threadTitle}
              </small>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** What the lead is on now, while it works on something it hasn't said anything about yet. */
function Now({ turn }: { turn: Turn }) {
  return (
    <div className="pu-now" role="status">
      <span className="spin sm" aria-hidden="true" />
      <div>
        <b>Working on it now</b>
        <AskedLine turn={turn} />
      </div>
    </div>
  );
}

/** Who asked for a turn, in a few words. */
function AskedLine({ turn }: { turn: Turn }) {
  const names = useApp((state) => state.threads);
  const asked = turn.asked;
  if (!asked?.words) return null;
  const from = asked.from && names.find((thread) => thread.id === asked.from);
  const by =
    asked.by === 'you'
      ? 'You asked'
      : asked.by === 'answered'
        ? 'You answered'
        : asked.by === 'scheduled'
          ? 'On schedule'
          : from
            ? from.delegate
              ? 'Your Chief of Staff asked'
              : `${titleOf(from)} said`
            : 'Another thread said';
  return (
    <p className="pu-ask">
      <span>{by}</span> {asked.words}
    </p>
  );
}

/** The lead's latest word, as it wrote it: shown in full, folded when long. */
function Latest({ turn, lead, timeless }: { turn: Turn; lead: Thread; timeless: boolean }) {
  const references = useThreadReferences(lead.id);
  const [whole, setWhole] = useState(false);
  const text = turn.reply?.text ?? '';
  const long = text.length > 700 || text.split('\n').length > 12;
  return (
    <FileThread value={lead.id}>
      <article className="pu-latest">
        <div className="pu-meta">
          <AskedLine turn={turn} />
          {turn.open ? (
            <span className="pu-live" role="status">
              <span className="spin sm" aria-hidden="true" />
              Still working
            </span>
          ) : (
            !timeless && turn.at && <time dateTime={turn.at}>{stamp(turn.at)}</time>
          )}
        </div>
        <div className={`md-body pu-text${long && !whole ? ' is-folded' : ''}`}>
          <Markdown text={text} at={turn.at} cwd={lead.cwd} {...references} />
        </div>
        <div className="pu-acts">
          {long && (
            <button className="link" type="button" onClick={() => setWhole((now) => !now)}>
              {whole ? 'Show less' : 'Show all of it'}
            </button>
          )}
          <button
            className="link"
            type="button"
            onClick={() => go({ page: 'thread', id: lead.id })}
          >
            Open the conversation
          </button>
        </div>
      </article>
    </FileThread>
  );
}

/** The lead's earlier words, newest first, a request each, under the day they came. */
function Earlier({ turns, timeless }: { turns: readonly Turn[]; timeless: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? turns : turns.slice(0, EARLIER);
  const days: { day: string; turns: Turn[] }[] = [];
  for (const turn of shown) {
    const day = timeless || !turn.at ? '' : dayLabel(turn.at);
    const last = days.at(-1);
    if (last && last.day === day) last.turns.push(turn);
    else days.push({ day, turns: [turn] });
  }
  return (
    <section className="pu-sec" aria-labelledby="pu-earlier">
      <h3 className="pg-h" id="pu-earlier">
        Earlier
      </h3>
      {days.map(({ day, turns: those }) => (
        <div className="pu-day" key={`${day}:${those[0].key}`}>
          {day && <h4>{day}</h4>}
          <ol className="pu-list">
            {those.map((turn) => (
              <li key={turn.key} className="pu-row">
                {!timeless && <time>{turn.at ? timeOf(turn.at) : ''}</time>}
                <div>
                  <AskedLine turn={turn} />
                  <p className="pu-said">{firstParagraph(turn.reply?.text ?? '')}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {turns.length > EARLIER && (
        <button className="link pu-more" type="button" onClick={() => setAll((now) => !now)}>
          {all ? 'Show fewer' : `Show ${turns.length - EARLIER} more`}
        </button>
      )}
    </section>
  );
}

const stamp = (at: string) => {
  const day = dayLabel(at);
  return day === 'Today' ? timeOf(at) : `${day}, ${timeOf(at)}`;
};
