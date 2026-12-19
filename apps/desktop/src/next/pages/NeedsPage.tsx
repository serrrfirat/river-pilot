import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { approvalAsk } from '../../Approval';
import { useSignIn } from '../../ChatgptControls';
import { DaemonCapabilities, FileThread, recommendedOptions } from '../../hooks';
import { useRequestId } from '../../Memory';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { useAnswerState } from '../../outbox';
import { explainPrompt } from '../../QuestionCard';
import { reportUnscoped } from '../../report';
import { useThreadReferences } from '../../threadReferences';
import { useTranscript } from '../../useTranscript';
import { modelParts } from '../../models';
import { ContinueWithWalletCta } from '../../ProviderWallet';
import type { Answer, Item, MemoryNote, NeedsYouNotice, Question } from '../../types';
import { act } from '../../api';
import {
  answer,
  approve,
  completeNeed,
  dismissNeed,
  dismissNotice,
  explain,
} from '../data/actions';
import { justDecided } from '../data/decisions';
import { projectOfThread, titleOf, type Project } from '../data/model';
import { go, openSettings } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { Head } from '../ui/Head';
import { Icon, type IconName } from '../ui/icons';
import { ago } from '../ui/time';
import { KIND_WORD, nameOf, scopeWords, useMemoryNotes } from './MemoryPage';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NO_ITEMS: Item[] = [];

/**
 * Needs you: only what the user's orders keep for them, each with what it
 * takes to decide. The list on the left, newest first, and the one open on
 * the right with its evidence and its buttons. Deciding moves on to the next.
 */
export function NeedsPage({
  needs,
  projects,
  selected,
}: {
  needs: readonly HumanNeed[];
  projects: readonly Project[];
  selected?: string;
}) {
  const notices = useApp((state) => state.notices);
  const shown = useMemo(() => needs.filter((need) => !need.dismissed), [needs]);
  const [open, setOpen] = useState<string | undefined>(selected);
  const keys = [...notices.map((notice) => `notice:${notice.id}`), ...shown.map((n) => n.id)];
  const current = open && keys.includes(open) ? open : keys[0];
  const index = current ? keys.indexOf(current) : -1;
  const next = () => setOpen(keys[index + 1] ?? keys[index - 1]);
  const total = keys.length;

  const need = shown.find((each) => each.id === current);
  const notice = notices.find((each) => `notice:${each.id}` === current);
  // A proposed memory's card names it by id; its words are read from memory as they stand.
  const memories = useMemoryNotes(shown.some((each) => each.memory));
  const proposalOf = (each: HumanNeed) => {
    const note = each.memory ? memories.get(each.memory) : undefined;
    return note?.status === 'candidate' ? note : undefined;
  };

  return (
    <>
      <Head
        title="Needs you"
        meta={total ? `${total} waiting, each with what you need to decide` : 'All caught up'}
      />
      {total ? (
        <div className="needs-wrap">
          <nav className="nd-list" aria-label="What waits on you">
            {notices.map((each) => (
              <button
                key={each.id}
                className={`nd${current === `notice:${each.id}` ? ' is-on' : ''}`}
                type="button"
                onClick={() => setOpen(`notice:${each.id}`)}
              >
                <span className="nd-top">
                  <NoticeKind notice={each} />
                </span>
                <b>{each.title}</b>
              </button>
            ))}
            {shown.map((each) => {
              const project = projectOfThread(projects, each.threadId);
              const [icon, kind] = kindOf(each);
              return (
                <button
                  key={each.id}
                  className={`nd${current === each.id ? ' is-on' : ''}`}
                  type="button"
                  onClick={() => setOpen(each.id)}
                >
                  <span className="nd-top">
                    <span className="kind">
                      <Icon name={icon} size={13} />
                      {kind}
                    </span>
                    {each.priority === 'p0' && <span className="badge warn xs">Blocking</span>}
                  </span>
                  <b>{headline(each, proposalOf(each))}</b>
                  <small>{[project?.name, ago(each.since)].filter(Boolean).join(' · ')}</small>
                </button>
              );
            })}
          </nav>
          <section className="dec" key={current}>
            {need ? (
              <NeedDecision
                need={need}
                proposal={proposalOf(need)}
                projects={projects}
                onDone={next}
              />
            ) : notice ? (
              <NoticeDecision notice={notice} onDone={next} />
            ) : null}
          </section>
        </div>
      ) : (
        <div className="th-body">
          <div className="empty-state">
            <span className="es-i">
              <Icon name="check" size={22} stroke={2.2} />
            </span>
            <b>Nothing needs you</b>
            <p>
              What your orders keep for you lands here: decisions, approvals and questions, each
              with what it takes to decide.
            </p>
          </div>
        </div>
      )}
    </>
  );
}

function NeedDecision({
  need,
  proposal,
  projects,
  onDone,
}: {
  need: HumanNeed;
  /** The memory the card proposes, while it still waits. */
  proposal?: MemoryNote;
  projects: readonly Project[];
  onDone(): void;
}) {
  const warps = useApp((state) => state.warps);
  const project = projectOfThread(projects, need.threadId);
  const [icon, kind] = kindOf(need);
  const references = useThreadReferences(need.threadId);
  // A worker's question or approval names its item: it is read from that thread's transcript,
  // so it can be answered here. One the latest page doesn't hold opens in its thread instead.
  const asks =
    !need.question && !!need.itemId && (need.kind === 'question' || need.kind === 'approval');
  const history = useTranscript(transcripts, need.threadId, NO_ITEMS, !asks);
  const asked = asks ? history.items.find((item) => item.id === need.itemId) : undefined;
  const question = need.question ?? asked;
  const approval = question?.kind === 'approval' || need.kind === 'approval';
  return (
    <FileThread value={need.threadId}>
      <div className="dec-scroll">
        <div className="dec-top">
          <span className="kind">
            <Icon name={icon} size={13} />
            {kind}
          </span>
          {project && <span className="chip">{project.name}</span>}
          <button
            className="dec-from link"
            type="button"
            onClick={() => go({ page: 'thread', id: need.threadId })}
          >
            from {need.threadTitle} · {ago(need.since)}
          </button>
        </div>
        <h2 className="dec-q">
          {proposal
            ? proposal.scope === 'global'
              ? 'Keep this memory for every thread?'
              : `Keep this memory for ${scopeWords(proposal.scope, warps)}?`
            : headline(need)}
        </h2>
        {need.blockedOn && (
          <p className={`dec-why${need.priority === 'p0' ? ' is-block' : ''}`}>
            <Icon name="alert" size={14} />
            {need.blockedOn}
          </p>
        )}
        {need.context && (
          <div className="dec-ctx md-body">
            <Markdown text={need.context} breaks {...references} />
          </div>
        )}
        {proposal ? (
          // In place of the card's own words, written when it was proposed: memory as it stands.
          <MemoryEvidence note={proposal} from={need.threadTitle} />
        ) : (
          need.body &&
          !need.context && (
            <div className="dec-ctx md-body">
              <Markdown text={need.body} breaks {...references} />
            </div>
          )
        )}
        {need.pr && <PrEvidence need={need} />}
        {question && approval && <ApprovalEvidence item={question} />}
        {question && !approval && (
          <QuestionForm need={need} item={question} onDone={onDone} key={question.id} />
        )}
      </div>
      {proposal ? (
        <MemoryBar note={proposal} onDone={onDone} />
      ) : question && approval ? (
        <ApprovalBar need={need} item={question} onDone={onDone} />
      ) : question ? null : (
        <PlainBar need={need} onDone={onDone} />
      )}
    </FileThread>
  );
}

/** A question or a decision: pick from its options, or say it in words. */
function QuestionForm({ need, item, onDone }: { need: HumanNeed; item: Item; onDone(): void }) {
  const questions = useMemo<Question[]>(
    () => item.request?.questions ?? [{ id: item.id, question: item.text }],
    [item],
  );
  const recommended = recommendedOptions(need);
  const [answers, setAnswers] = useState<Record<string, Answer>>(() =>
    Object.fromEntries(questions.map((question) => [question.id, { selected: [], text: '' }])),
  );
  const [asked, setAsked] = useState(false);
  const outgoing = useAnswerState(item.threadId, item.id);
  const sent = outgoing && outgoing.state !== 'refused';
  const complete = questions.every((question) => {
    const each = answers[question.id];
    return each && (each.skipped || each.selected.length > 0 || each.text.trim().length > 0);
  });
  const many = questions.length > 1;

  const pick = (question: Question, option: string) =>
    setAnswers((current) => {
      const each = current[question.id] ?? { selected: [], text: '' };
      const has = each.selected.includes(option);
      const selected = question.multiple
        ? has
          ? each.selected.filter((value) => value !== option)
          : [...each.selected, option]
        : has
          ? []
          : [option];
      return { ...current, [question.id]: { ...each, selected, skipped: false } };
    });

  // The answer joins its project's Decisions at once, and leaves again if it never lands.
  const send = (values: Record<string, Answer>) => {
    const unsay = justDecided(need, values);
    void answer(item.threadId, item.id, values).then(onDone, (error: unknown) => {
      unsay();
      reportUnscoped(error);
    });
  };

  // A letter picks the only question's option; ⌘↵ sends.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        if (complete && !sent) {
          event.preventDefault();
          send(answers);
        }
        return;
      }
      if (many || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable]')) return;
      const index = LETTERS.indexOf(event.key.toUpperCase());
      const options = questions[0]?.options ?? [];
      if (event.key.length === 1 && index >= 0 && index < options.length) {
        event.preventDefault();
        pick(questions[0], options[index]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <>
      {asked && (
        <div className="note-line">
          <Icon name="message" size={14} />
          <span>Asked {need.threadTitle} for more context. The question stays open meanwhile.</span>
        </div>
      )}
      <div className="qs">
        {questions.map((question, number) => {
          const each = answers[question.id] ?? { selected: [], text: '' };
          const options = question.options ?? [];
          const recs =
            question.recommendations ??
            (question.recommendation ? [question.recommendation] : recommended);
          const head = (
            <>
              {many ? (
                <>
                  <span className="qn">{number + 1}</span>
                  {question.question}
                </>
              ) : options.length ? (
                question.multiple ? (
                  `Pick any · ${each.selected.length} picked`
                ) : (
                  'Pick one'
                )
              ) : (
                'Your answer'
              )}
              <span>
                {many ? (
                  <button
                    className="link"
                    type="button"
                    onClick={() =>
                      setAnswers((current) => ({
                        ...current,
                        [question.id]: each.skipped
                          ? { selected: [], text: '' }
                          : { selected: [], text: '', skipped: true },
                      }))
                    }
                  >
                    {each.skipped ? 'Undo' : 'Skip this question'}
                  </button>
                ) : options.length ? (
                  'Press a letter'
                ) : null}
              </span>
            </>
          );
          return (
            <div className={`q${each.skipped ? ' is-skipped' : ''}`} key={question.id}>
              {options.length > 0 ? (
                <div className="box qbox">
                  <header>{head}</header>
                  <div className="bx">
                    {options.map((option, index) => {
                      const on = each.selected.includes(option);
                      return (
                        <button
                          key={option}
                          className={`opt${on ? ' is-on' : ''}`}
                          type="button"
                          role={question.multiple ? 'checkbox' : 'radio'}
                          aria-checked={on}
                          disabled={sent || each.skipped}
                          onClick={() => pick(question, option)}
                        >
                          <span className={question.multiple ? 'ck' : 'rd'}>
                            {on && question.multiple && <Icon name="check" size={11} stroke={3} />}
                          </span>
                          <span className="opt-t">
                            <b>{option}</b>
                          </span>
                          {recs.includes(option) ? (
                            <span className="badge ok">Recommended</span>
                          ) : (
                            <span />
                          )}
                          <kbd>{LETTERS[index]}</kbd>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : many ? (
                <header className="q-head">{head}</header>
              ) : null}
              <div className="q-own">
                <div className="q-own-row">
                  <textarea
                    rows={2}
                    value={each.text}
                    disabled={sent || each.skipped}
                    placeholder={options.length ? 'Or say it in your own words' : 'Your answer'}
                    aria-label={`Your answer to: ${question.question}`}
                    onChange={(event) => {
                      const text = event.target.value;
                      setAnswers((current) => ({
                        ...current,
                        [question.id]: { ...each, text, skipped: false },
                      }));
                    }}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="dec-bar is-sticky">
        {sent ? (
          <>
            <span className="badge ok">
              <Icon name="check" size={12} stroke={2.4} />
              Sent
            </span>
            <span className="dec-t">It goes to {need.threadTitle} as soon as it can take it.</span>
          </>
        ) : (
          <>
            <button
              className="btn pri lg"
              type="button"
              disabled={!complete}
              onClick={() => send(answers)}
            >
              Send <kbd>⌘↵</kbd>
            </button>
            <button
              className="btn ring lg"
              type="button"
              onClick={() =>
                send(
                  Object.fromEntries(
                    questions.map((question) => [
                      question.id,
                      { selected: [], text: '', skipped: true },
                    ]),
                  ),
                )
              }
            >
              Skip
            </button>
            <span className="grow" />
            {asked ? (
              <span className="dec-note">
                <Icon name="check" size={14} stroke={2.2} />
                Context asked for
              </span>
            ) : (
              <button
                className="link"
                type="button"
                onClick={() =>
                  void explain(item.threadId, explainPrompt(item)).then(
                    () => setAsked(true),
                    reportUnscoped,
                  )
                }
              >
                Ask for context
              </button>
            )}
          </>
        )}
      </div>
    </>
  );
}

/** What an approval would run or change, in full. */
function ApprovalEvidence({ item }: { item: Item }) {
  const ask = approvalAsk(item);
  if (ask.kind === 'command')
    return (
      <div className="box cmd-box">
        <header>
          <Icon name="terminal" size={14} />
          Command
          {ask.folder && <span>in {ask.folder}</span>}
        </header>
        <div className="bx">
          <pre className="cmd-x mono">{ask.command}</pre>
          {ask.description && (
            <div className="ev-row">
              <span className="t">“{ask.description}”</span>
            </div>
          )}
        </div>
      </div>
    );
  if (ask.kind === 'edit')
    return (
      <div className="box cmd-box">
        <header>
          <Icon name="pencil" size={14} />
          {ask.edits.length === 1 ? 'A change' : `${ask.edits.length} changes`}
        </header>
        <div className="bx">
          {ask.edits.map((edit, index) => (
            <div className="ev-file" key={`${edit.path}:${index}`}>
              <span className="mono">{edit.path}</span>
              <pre className="cmd-x mono">{edit.after.slice(0, 2000)}</pre>
            </div>
          ))}
        </div>
      </div>
    );
  if (ask.kind === 'tool')
    return (
      <div className="box cmd-box">
        <header>
          <Icon name="sliders" size={14} />
          {ask.name}
        </header>
        <div className="bx">
          {ask.fields.map(([name, value]) => (
            <div className="ev-row" key={name}>
              <span>{name}</span>
              <small className="mono">{value}</small>
            </div>
          ))}
        </div>
      </div>
    );
  if (ask.kind === 'text') return <p className="dec-ctx">{ask.text}</p>;
  return null;
}

function ApprovalBar({ need, item, onDone }: { need: HumanNeed; item: Item; onDone(): void }) {
  const [busy, setBusy] = useState(false);
  const decide = (allow: boolean, forThread = false) => {
    setBusy(true);
    approve(item.threadId, item.request?.id ?? item.id, allow, forThread).then(
      onDone,
      (error: unknown) => {
        setBusy(false);
        reportUnscoped(error);
      },
    );
  };
  return (
    <div className="dec-bar">
      <button className="btn pri lg" type="button" disabled={busy} onClick={() => decide(true)}>
        Allow once <kbd>⌘↵</kbd>
      </button>
      <button className="btn ring lg" type="button" disabled={busy} onClick={() => decide(false)}>
        Decline
      </button>
      <span className="grow" />
      <button className="link" type="button" disabled={busy} onClick={() => decide(true, true)}>
        Always allow in {need.threadTitle}
      </button>
    </div>
  );
}

/** A proposed memory exactly as Memory would keep it: its words, where it applies, who proposed it. */
function MemoryEvidence({ note, from }: { note: MemoryNote; from: string }) {
  const warps = useApp((state) => state.warps);
  return (
    <div className="ev-grid">
      <div className="box ev">
        <header>
          <Icon name="bookmark" size={14} />
          The memory<span>exactly as Memory would keep it</span>
        </header>
        <div className="bx">
          <blockquote className="mem-words">{note.text}</blockquote>
          <div className="mem-meta">
            <span>
              Applies to <b>{scopeWords(note.scope, warps)}</b>
            </span>
            <span>
              Kind <b>{KIND_WORD[note.kind]}</b>
            </span>
            <span>
              Proposed by <b>{from}</b>
            </span>
          </div>
        </div>
      </div>
      {note.filing?.rationale && (
        <div className="box ev">
          <header>
            <Icon name="folder" size={14} />
            Memory’s note
          </header>
          <div className="bx">
            <p className="ev-text">{note.filing.rationale}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Keep a proposed memory, which makes it yours, or don't, which retires it; or see it in Memory. */
function MemoryBar({ note, onDone }: { note: MemoryNote; onDone(): void }) {
  // A daemon from before confirmations would drop the request unanswered.
  const confirmable = useContext(DaemonCapabilities).includes('memory_confirm');
  // One id for this confirmation, so a retry after a lost answer keeps it once.
  const request = useRequestId(`${note.id}:${note.revision}`);
  const [busy, setBusy] = useState<'keep' | 'decline'>();
  const decide = (keep: boolean) => {
    setBusy(keep ? 'keep' : 'decline');
    act({
      action: 'memory',
      op: keep
        ? { op: 'promote', id: note.id, revision: note.revision, request }
        : { op: 'invalidate', id: note.id, revision: note.revision },
    }).then(onDone, (error: unknown) => {
      setBusy(undefined);
      reportUnscoped(error);
    });
  };
  return (
    <div className="dec-bar">
      {confirmable && note.author.who !== 'external' && (
        <button className="btn pri lg" type="button" disabled={!!busy} onClick={() => decide(true)}>
          {busy === 'keep' ? 'Keeping…' : 'Keep it'} <kbd>⌘↵</kbd>
        </button>
      )}
      <button className="btn ring lg" type="button" disabled={!!busy} onClick={() => decide(false)}>
        {busy === 'decline' ? 'Declining…' : 'Don’t keep'}
      </button>
      <span className="grow" />
      <button
        className="link"
        type="button"
        onClick={() => go({ page: 'chief', tab: 'memory', memory: note.id })}
      >
        See it in Memory
      </button>
    </div>
  );
}

function PrEvidence({ need }: { need: HumanNeed }) {
  const pr = need.pr!;
  const url = safeWebUrl(pr.url);
  return (
    <div className="ev-grid">
      <div className="box ev">
        <header>
          <Icon name="pr" size={14} />
          Pull request
          {need.action && <span>{need.action}</span>}
        </header>
        <div className="bx">
          <div className="ev-row">
            <span>
              #{pr.number} {pr.title}
            </span>
            {url && (
              <button
                className="link"
                type="button"
                onClick={() => void openWebUrl(url).catch(reportUnscoped)}
              >
                Open on GitHub
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A decision with no question, an action to do, or a pull request: open it, or say it's done. */
function PlainBar({ need, onDone }: { need: HumanNeed; onDone(): void }) {
  const url = safeWebUrl(need.url, { httpsOnly: true }) ?? (need.pr && safeWebUrl(need.pr.url));
  const action = need.declaredKind === 'action';
  return (
    <div className="dec-bar">
      {action && !need.memory ? (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => {
            const unsay = justDecided(need, 'done');
            void completeNeed(need).then(onDone, (error: unknown) => {
              unsay();
              reportUnscoped(error);
            });
          }}
        >
          Done
        </button>
      ) : url ? (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => void openWebUrl(url).catch(reportUnscoped)}
        >
          Open
          <Icon name="external" size={14} />
        </button>
      ) : (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => go({ page: 'thread', id: need.threadId })}
        >
          Open the thread
        </button>
      )}
      <button
        className="btn ring lg"
        type="button"
        onClick={() => void dismissNeed(need).then(onDone, reportUnscoped)}
      >
        Set aside
      </button>
      <span className="grow" />
      {action && url && (
        <button
          className="link"
          type="button"
          onClick={() => void openWebUrl(url).catch(reportUnscoped)}
        >
          Open the link
        </button>
      )}
    </div>
  );
}

/** What a card about the app itself is: a sign-in, a used-up limit, or River Pilot's own. */
function noticeKind(notice: NeedsYouNotice): [IconName, string] {
  if (notice.signIn) return ['key', 'Sign in'];
  if (notice.overflowTarget || notice.openProviders) return ['clock', 'Usage limit'];
  return ['alert', 'River Pilot'];
}

function NoticeKind({ notice }: { notice: NeedsYouNotice }) {
  const [icon, kind] = noticeKind(notice);
  return (
    <span className="kind">
      <Icon name={icon} size={13} />
      {kind}
    </span>
  );
}

/**
 * A card about the app itself: a sign-in that ran out, a used-up limit. It says the fix and
 * does it in place, never with raw error text. A sign-in opens the browser from here; a limit
 * shows the thread it stopped and the way to keep it going.
 */
function NoticeDecision({ notice, onDone }: { notice: NeedsYouNotice; onDone(): void }) {
  const url = notice.url ? safeWebUrl(notice.url, { httpsOnly: true }) : undefined;
  const stopped = useApp((state) =>
    notice.overflowTarget?.threadId
      ? state.threads.find((thread) => thread.id === notice.overflowTarget?.threadId)
      : undefined,
  );
  const config = useApp((state) => state.config);
  const setAside = (
    <button
      className="btn ring lg"
      type="button"
      onClick={() => void dismissNotice(notice.id).then(onDone, reportUnscoped)}
    >
      Set aside
    </button>
  );
  const openUrl = url && (
    <button
      className={`btn ${notice.signIn || notice.overflowTarget || notice.openProviders ? 'ring' : 'pri'} lg`}
      type="button"
      onClick={() => void openWebUrl(url).catch(reportUnscoped)}
    >
      {notice.urlLabel ?? 'Open the page'}
    </button>
  );
  return (
    <>
      <div className="dec-scroll">
        <div className="dec-top">
          <NoticeKind notice={notice} />
        </div>
        <h2 className="dec-q">{notice.title}</h2>
        <p className="dec-ctx">{notice.text}</p>
        {stopped && (
          <div className="box ev">
            <header>
              <Icon name="pause" size={14} />
              Stopped by the limit
            </header>
            <div className="bx">
              <button
                className="ev-row ev-link"
                type="button"
                onClick={() => go({ page: 'thread', id: stopped.id })}
              >
                <span>{titleOf(stopped)}</span>
                <small>{modelParts(undefined, notice.overflowTarget!.model).name}</small>
                <Icon name="right" size={14} stroke={2} />
              </button>
            </div>
          </div>
        )}
      </div>
      {notice.signIn ? (
        <SignInAgainBar account={notice.signIn}>
          {openUrl}
          {setAside}
        </SignInAgainBar>
      ) : (
        <div className="dec-bar">
          {notice.overflowTarget?.threadId && (
            <div className="dec-cta">
              <ContinueWithWalletCta
                model={notice.overflowTarget.model}
                threadId={notice.overflowTarget.threadId}
                targetPreset={notice.overflowTarget.preset}
                config={config}
                openProviders={() => openSettings('models')}
                fail={reportUnscoped}
              />
            </div>
          )}
          {notice.openProviders && (
            <button
              className={`btn ${notice.overflowTarget?.threadId ? 'ring' : 'pri'} lg`}
              type="button"
              onClick={() => openSettings('models')}
            >
              Open Models
            </button>
          )}
          {openUrl}
          {setAside}
        </div>
      )}
    </>
  );
}

/**
 * Sign in again, from the card: the account's own sign-in opens in the browser, and the card
 * waits for it. Once the account is signed in, its host takes the card away.
 */
function SignInAgainBar({ account, children }: { account: string; children: ReactNode }) {
  const { status, phase, error, perform } = useSignIn(account);
  const failure = error || status?.error || '';
  useEffect(() => {
    if (failure) reportUnscoped(failure);
  }, [failure]);
  const waiting = phase === 'begin' || phase === 'sign_out' || !!status?.pending;
  const signedIn = !!status?.signedIn && !status.requiresReauth && !waiting;
  const again = async () => {
    if (status?.signedIn && !status.requiresReauth && (await perform('sign_out')) === undefined)
      return;
    await perform('begin');
  };
  return (
    <div className="dec-bar">
      {signedIn ? (
        <span className="badge ok">
          <Icon name="check" size={12} stroke={2.4} />
          Signed in
        </span>
      ) : (
        <button
          className="btn pri lg"
          type="button"
          disabled={!status || waiting}
          aria-busy={waiting}
          onClick={() => void again()}
        >
          {waiting ? (
            <>
              <span className="spin" aria-hidden="true" />
              Waiting for the browser
            </>
          ) : (
            'Sign in again'
          )}
        </button>
      )}
      {children}
      <span className="dec-t" role="status">
        {waiting
          ? 'Finish signing in in the browser window that opened.'
          : failure
            ? 'That sign-in didn’t go through. Try again.'
            : signedIn
              ? 'The card goes once your threads can use the account again.'
              : 'Opens your browser to sign in.'}
      </span>
    </div>
  );
}

function kindOf(need: HumanNeed): [IconName, string] {
  if (need.memory) return ['bookmark', 'Remember'];
  if (need.declaredKind === 'action') return ['check', 'Action'];
  if (need.kind === 'pr_approval') return ['pr', 'Pull request'];
  if (need.kind === 'approval' || need.question?.kind === 'approval') return ['shield', 'Approval'];
  if (need.kind === 'question') return ['message', 'Question'];
  return ['alert', 'Decision'];
}

/** The line a card leads with: its question when it asks one, else its title. */
function headline(need: HumanNeed, proposal?: MemoryNote): string {
  if (proposal) return `Keep: ${nameOf(proposal)}`;
  if (need.memory) return 'Keep a proposed memory?';
  const asked = need.question?.request?.questions;
  if (asked?.length === 1) return asked[0].question;
  return need.title || need.question?.text.split('\n')[0] || 'Waiting on you';
}
