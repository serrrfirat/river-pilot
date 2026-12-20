import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { approvalAsk } from '../../Approval';
import { recommendedOptions } from '../../hooks';
import type { HumanNeed } from '../../NeedsYou';
import { useAnswerState } from '../../outbox';
import { explainPrompt } from '../../QuestionCard';
import { reportUnscoped } from '../../report';
import type { Answer, Item, Question, Thread } from '../../types';
import { answer, approve, explain } from '../data/actions';
import { justDecided } from '../data/decisions';
import { needsOf, titleOf } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';

/*
 * Answering what a thread asks: a question's options or one's own words, and an approval's
 * evidence and buttons. Needs you shows them for the card open there; a conversation shows them
 * under the ask itself, so it is answered where it was asked. Either way the answer goes to the
 * thread, which settles the card in both places.
 */

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * What a thread asked, in its conversation. Open, it is answered right there; answered, it shrinks
 * to a line. The card in Needs you is the same ask, so answering either settles both.
 */
export function AskCard({
  item,
  thread,
  from = false,
}: {
  item: Item;
  thread: Thread;
  /** Away from its conversation, it says which thread asks, and opens it. */
  from?: boolean;
}) {
  const open = item.state === 'pending' || item.state === 'running';
  const needsHuman = useApp((state) => state.needsHuman);
  const need = useMemo(
    () =>
      open
        ? needsOf({ needsHuman }).find(
            (each) => each.itemId === item.id && each.threadId === item.threadId,
          )
        : undefined,
    [open, needsHuman, item.id, item.threadId],
  );
  const approval = item.kind === 'approval';
  const questions = item.request?.questions ?? [];
  const text =
    questions.map((question) => question.question).join(' · ') ||
    (item.text.trim().split('\n')[0] ?? '');
  const kind = (
    <span className="kind">
      <Icon name={approval ? 'shield' : 'message'} size={13} />
      {approval ? 'Asks to run' : 'Question'}
    </span>
  );
  if (!open)
    return (
      <div className="asks">
        {kind}
        <span className="asks-t">{text}</span>
        <span className="badge ok">
          <Icon name="check" size={12} stroke={2.4} />
          Answered
        </span>
      </div>
    );
  const to = titleOf(thread);
  return (
    <section className="ask-card" aria-label={approval ? 'Asks to run' : 'Question'}>
      <header className="ask-h">
        {kind}
        {from ? (
          <span className="ask-wait is-from">
            from{' '}
            <button
              className="link ask-from"
              type="button"
              onClick={() => go({ page: 'thread', id: thread.id })}
            >
              {to}
            </button>
          </span>
        ) : (
          <span className="ask-wait">Waiting on you</span>
        )}
        <button
          className="link ask-more"
          type="button"
          onClick={() => go({ page: 'needs', id: need?.id })}
        >
          Open in Needs you
        </button>
      </header>
      <div className="ask-b">
        {/* Several questions are numbered in the form, and an approval shows what it would run. */}
        {!approval && questions.length < 2 && <p className="ask-q">{text}</p>}
        {approval && <ApprovalEvidence item={item} />}
        {approval ? (
          <ApprovalBar item={item} to={to} inline onDone={() => {}} />
        ) : (
          <QuestionForm item={item} need={need} to={to} inline onDone={() => {}} />
        )}
      </div>
    </section>
  );
}

/**
 * A question or a decision: pick from its options, or say it in words. In Needs you it fills the
 * pane, its keys work anywhere and its bar stays in reach; in a conversation (`inline`) its keys
 * work while focus is in it and its bar sits under it.
 */
export function QuestionForm({
  item,
  need,
  to,
  inline = false,
  onDone,
}: {
  item: Item;
  /** The card in Needs you it answers, when there is one: its recommendation and its decision. */
  need?: HumanNeed;
  /** Who the answer goes to, in words: the asking thread's title. */
  to: string;
  inline?: boolean;
  onDone(): void;
}) {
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
    const unsay = need ? justDecided(need, values) : () => {};
    void answer(item.threadId, item.id, values).then(onDone, (error: unknown) => {
      unsay();
      reportUnscoped(error);
    });
  };

  // A letter picks the only question's option; ⌘↵ sends.
  const onKey = (event: KeyboardEvent | ReactKeyboardEvent) => {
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
  // In Needs you the keys work anywhere on the page; in a conversation, only from inside it.
  useEffect(() => {
    if (inline) return;
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className={inline ? 'ask-form' : 'ask-page'} onKeyDown={inline ? onKey : undefined}>
      {asked && (
        <div className="note-line">
          <Icon name="message" size={14} />
          <span>Asked {to} for more context. The question stays open meanwhile.</span>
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
                ) : options.length && !inline ? (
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
      <div className={inline ? 'dec-bar is-inline' : 'dec-bar is-sticky'}>
        {sent ? (
          <>
            <span className="badge ok">
              <Icon name="check" size={12} stroke={2.4} />
              Sent
            </span>
            <span className="dec-t">It goes to {to} as soon as it can take it.</span>
          </>
        ) : (
          <>
            <button
              className={`btn pri ${inline ? 'sm' : 'lg'}`}
              type="button"
              disabled={!complete}
              onClick={() => send(answers)}
            >
              Send <kbd>⌘↵</kbd>
            </button>
            <button
              className={`btn ring ${inline ? 'sm' : 'lg'}`}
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
    </div>
  );
}

/** What an approval would run or change, in full. */
export function ApprovalEvidence({ item }: { item: Item }) {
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

/** Allow once, Decline, or allow its kind for the rest of the thread (`to` names it). */
export function ApprovalBar({
  item,
  to,
  inline = false,
  onDone,
}: {
  item: Item;
  to: string;
  inline?: boolean;
  onDone(): void;
}) {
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
  const size = inline ? 'sm' : 'lg';
  return (
    <div className={inline ? 'dec-bar is-inline' : 'dec-bar'}>
      <button
        className={`btn pri ${size}`}
        type="button"
        disabled={busy}
        onClick={() => decide(true)}
      >
        Allow once{!inline && <kbd>⌘↵</kbd>}
      </button>
      <button
        className={`btn ring ${size}`}
        type="button"
        disabled={busy}
        onClick={() => decide(false)}
      >
        Decline
      </button>
      <span className="grow" />
      <button className="link" type="button" disabled={busy} onClick={() => decide(true, true)}>
        Always allow in {to}
      </button>
    </div>
  );
}
