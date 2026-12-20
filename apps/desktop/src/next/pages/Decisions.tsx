import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { pullRequestUrl } from '../../prPreviews';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { askChief } from '../data/actions';
import {
  askToUndo,
  decisionsById,
  useDecisions,
  useUndoing,
  type Decision,
} from '../data/decisions';
import {
  chiefOf,
  captainOf,
  projectOfThread,
  projectThreads,
  titleOf,
  type Project,
} from '../data/model';
import { go, openSettings } from '../data/route';
import { useApp } from '../data/store';
import { CaptainAvatar, ChiefAvatar } from '../ui/brand';
import { Icon, type IconName } from '../ui/icons';
import { ago, whenOf } from '../ui/time';

type By = 'all' | 'you' | 'agents';

/** Who made a decision, as its row says it and the face beside it. */
interface Maker {
  face: 'chief' | 'captain' | IconName;
  /** A captain's project colour. */
  hue?: number;
  words: string;
}

function makerOf(
  decision: Decision,
  threads: readonly Thread[],
  chief: Thread | undefined,
  project: Project | undefined,
): Maker {
  const thread = threads.find((each) => each.id === decision.threadId);
  const isChief = !!chief && decision.threadId === chief.id;
  const captain = !!project && captainOf(project)?.id === decision.threadId;
  const name = thread ? titleOf(thread) : decision.threadTitle || 'An agent';
  if (decision.by === 'you')
    return {
      face: 'user',
      words:
        decision.where === 'needs'
          ? 'You, in Needs you'
          : isChief
            ? 'You, to your Chief of Staff'
            : `You, to ${captain ? 'its captain' : name}`,
    };
  if (isChief) return { face: 'chief', words: 'Chief of Staff, under your orders' };
  if (captain) return { face: 'captain', hue: project?.hue, words: 'Captain, under your orders' };
  return {
    face: thread?.role?.kind === 'reviewer' ? 'eye' : 'branch',
    words: `${name}, under your orders`,
  };
}

function Face({ face, hue }: { face: Maker['face']; hue?: number }) {
  if (face === 'chief') return <ChiefAvatar size={18} still />;
  if (face === 'captain') return <CaptainAvatar hue={hue} size={18} />;
  return (
    <span className="dc-av">
      <Icon name={face} size={12} stroke={2} />
    </span>
  );
}

/** When, as a row says it: just now, the time today, else the day. */
function whenWords(at: string): string {
  return ago(at) === 'just now' ? 'Just now' : whenOf(at);
}

/**
 * A project's decisions, newest first: the user's from Needs you and what
 * agents decided under their orders, each with its reason. A filter splits
 * them by who decided; a row opens in place to show the orders it ran under,
 * what it rests on, its thread, and Undo where it can be undone. Nothing to
 * search here: the Chief of Staff finds one from a question.
 */
export function DecisionsTab({ project, focus }: { project: Project; focus?: string }) {
  const threads = useApp((state) => state.threads);
  const repoUrls = useApp((state) => state.repoUrls);
  const chief = chiefOf(threads);
  const ids = projectThreads(project).map((thread) => thread.id);
  const all = useDecisions(ids);
  const [by, setBy] = useState<By>('all');
  const [open, setOpen] = useState(focus ?? '');
  const list = useRef<HTMLOListElement>(null);

  // A decision opened from elsewhere (the Chief's answer) shows open, in view, with focus.
  const [focused, setFocused] = useState(focus);
  if (focus !== focused) {
    setFocused(focus);
    if (focus) {
      setOpen(focus);
      setBy('all');
    }
  }
  const shown = !!all?.some((decision) => decision.id === focus);
  useLayoutEffect(() => {
    if (!focus || !shown) return;
    const row = [
      ...(list.current?.querySelectorAll<HTMLButtonElement>('[data-decision]') ?? []),
    ].find((each) => each.dataset.decision === focus);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }, [focus, shown]);

  if (!all)
    return (
      <section className="pg-main">
        <p className="ev-text dc-empty">Opening…</p>
      </section>
    );
  if (!all.length)
    return (
      <section className="pg-main">
        <p className="ev-text dc-empty">
          No decisions yet. When you decide something for {project.name} in Needs you, or an agent
          decides under your orders, it lands here with its reason.
        </p>
      </section>
    );
  const mine = all.filter((decision) => decision.by === 'you');
  const rows = by === 'you' ? mine : by === 'agents' ? all.filter((d) => d.by !== 'you') : all;
  const ask = () => {
    if (chief) askChief(chief, `In ${project.name}, why did `);
  };
  return (
    <section className="pg-main">
      <div className="dc-top">
        <div className="seg sm" role="group" aria-label="Decided by">
          {(
            [
              ['all', `All · ${all.length}`],
              ['you', `By you · ${mine.length}`],
              ['agents', `By agents · ${all.length - mine.length}`],
            ] as const
          ).map(([key, text]) => (
            <button
              key={key}
              className={by === key ? 'is-on' : ''}
              type="button"
              aria-pressed={by === key}
              onClick={() => setBy(key)}
            >
              {text}
            </button>
          ))}
        </div>
        <span className="grow" />
        {chief && (
          <span className="dc-ask">
            Looking for one?{' '}
            <button className="link" type="button" onClick={ask}>
              Ask your Chief of Staff
            </button>
          </span>
        )}
      </div>
      {rows.length ? (
        <ol className="dcs" ref={list}>
          {rows.map((decision) => (
            <Row
              key={decision.id}
              decision={decision}
              maker={makerOf(decision, threads, chief, project)}
              open={open === decision.id}
              onToggle={() => setOpen((current) => (current === decision.id ? '' : decision.id))}
              repo={safeWebUrl(repoUrls[decision.threadId])}
            />
          ))}
        </ol>
      ) : (
        <p className="ev-text dc-empty">
          None {by === 'you' ? 'by you' : 'by agents'} in {project.name} yet.{' '}
          <button className="link" type="button" onClick={() => setBy('all')}>
            Show all
          </button>
        </p>
      )}
    </section>
  );
}

function Row({
  decision,
  maker,
  open,
  onToggle,
  repo,
}: {
  decision: Decision;
  maker: Maker;
  open: boolean;
  onToggle(): void;
  repo: string | undefined;
}) {
  const more = useId();
  const asked = useUndoing(decision.id);
  const undone = !!decision.undoneAt;
  const thread = decision.threadTitle || 'its thread';
  return (
    <li className={`dc${open ? ' is-open' : ''}${undone ? ' is-undone' : ''}`}>
      <button
        className="dc-row"
        type="button"
        data-decision={decision.id}
        aria-expanded={open}
        aria-controls={open ? more : undefined}
        onClick={onToggle}
      >
        <time dateTime={decision.at}>{whenWords(decision.at)}</time>
        <span className="dc-m">
          <b>{decision.title}</b>
          {decision.result && <span className="badge ok xs">{decision.result}</span>}
          {undone && <span className="badge xs">Undone</span>}
          {decision.why && <span className="dc-why">{decision.why}</span>}
          <span className="dc-by">
            <Face face={maker.face} hue={maker.hue} />
            {maker.words}
          </span>
        </span>
        <Icon name="down" size={15} stroke={2} />
      </button>
      {open && (
        <div className="dc-more" id={more}>
          {decision.where === 'needs' ? (
            <p className="dc-under">
              <Icon name="inbox" size={14} />
              <span>Decided in Needs you, with the evidence its card carried.</span>
            </p>
          ) : decision.under ? (
            <p className="dc-under">
              <Icon name="shield" size={14} />
              <span>{decision.under}</span>{' '}
              <button className="link" type="button" onClick={() => openSettings('agents')}>
                Change
              </button>
            </p>
          ) : null}
          {decision.refs.length > 0 && (
            <p className="dc-refs">
              <span>Rests on</span>
              {decision.refs.map((value) => (
                <Reference key={value} value={value} repo={repo} />
              ))}
            </p>
          )}
          {undone ? (
            <p className="dc-undone">
              <Icon name="undo" size={14} />
              <span>Undone. {decision.undo}</span>
            </p>
          ) : asked ? (
            <p className="dc-undone" role="status">
              <Icon name="undo" size={14} />
              <span>Asked {thread} to undo it. It shows as undone once it has.</span>
            </p>
          ) : null}
          <div className="acts">
            {decision.undo && !undone && !asked && (
              <button
                className="btn sm ring"
                type="button"
                onClick={() => void askToUndo(decision).catch(reportUnscoped)}
              >
                <Icon name="undo" size={14} />
                Undo
              </button>
            )}
            <button
              className="btn sm ghost"
              type="button"
              onClick={() => go({ page: 'thread', id: decision.threadId })}
            >
              Open the thread
              <Icon name="right" size={14} stroke={2} />
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

const SHA = /^[0-9a-f]{7,40}$/i;

/** What a decision rests on, as a chip: a pull request, a commit, a page or a path. */
function Reference({ value, repo }: { value: string; repo: string | undefined }) {
  const pr = pullRequestUrl(value);
  if (pr)
    return (
      <button
        className="pr-reference"
        type="button"
        title={pr}
        onClick={() => void openWebUrl(pr).catch(reportUnscoped)}
      >
        #{pr.split('/').pop()}
      </button>
    );
  if (SHA.test(value)) {
    const commit = repo && /^https:\/\/github\.com\//.test(repo) ? `${repo}/commit/${value}` : '';
    return commit ? (
      <button
        className="commit-link"
        type="button"
        title={commit}
        onClick={() => void openWebUrl(commit).catch(reportUnscoped)}
      >
        {value.slice(0, 7)}
      </button>
    ) : (
      <span className="commit-link" title={value}>
        {value.slice(0, 7)}
      </span>
    );
  }
  const web = safeWebUrl(value);
  if (web)
    return (
      <button
        className="message-reference"
        type="button"
        title={web}
        onClick={() => void openWebUrl(web).catch(reportUnscoped)}
      >
        <span>{web.replace(/^https?:\/\//, '')}</span>
      </button>
    );
  return (
    <span className="message-reference" title={value}>
      <span>{value}</span>
    </span>
  );
}

/**
 * A decision an answer links as `decision:<id>`: what was decided, who and
 * when, and the way to it in its project's Decisions and its thread.
 */
export function DecisionCard({
  id,
  label,
  projects,
}: {
  id: string;
  label: ReactNode;
  projects: readonly Project[];
}) {
  const threads = useApp((state) => state.threads);
  const [decision, setDecision] = useState<Decision | null>();
  useEffect(() => {
    let live = true;
    decisionsById([id]).then(
      (found) => live && setDecision(found[0] ?? null),
      (error: unknown) => {
        console.debug('Reading a decision', error);
        if (live) setDecision(null);
      },
    );
    return () => {
      live = false;
    };
  }, [id]);
  // Until it reads, and when it is gone, the answer keeps the words it linked.
  if (!decision) return <>{label}</>;
  const project = [decision.threadId, ...(decision.about ?? [])]
    .map((id) => projectOfThread(projects, id))
    .find(Boolean);
  const maker = makerOf(decision, threads, chiefOf(threads), project);
  return (
    <span className="dref">
      <span className="dref-h">
        <Face face={maker.face} hue={maker.hue} />
        <span>
          <b>{decision.title}</b>
          <small>
            {maker.words} · {whenWords(decision.at)}
            {project ? ` · ${project.name}` : ''}
          </small>
        </span>
      </span>
      <span className="acts">
        {project && (
          <button
            className="btn sm ring"
            type="button"
            onClick={() =>
              go({ page: 'project', key: project.key, tab: 'decisions', decision: decision.id })
            }
          >
            Open in {project.name}’s decisions
          </button>
        )}
        <button
          className="btn sm ghost"
          type="button"
          onClick={() => go({ page: 'thread', id: decision.threadId })}
        >
          Open the thread
        </button>
      </span>
    </span>
  );
}
