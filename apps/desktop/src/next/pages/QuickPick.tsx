import { useEffect, useEffectEvent } from 'react';
import { recommendedOptions } from '../../hooks';
import type { HumanNeed } from '../../NeedsYou';
import { useAnswerState } from '../../outbox';
import { reportUnscoped } from '../../report';
import type { Item } from '../../types';
import { answer } from '../data/actions';
import { justDecided } from '../data/decisions';
import { ChiefMark } from '../ui/chief';
import { chiefOf } from '../data/model';
import { useApp } from '../data/store';

/** The longest option that still reads as a button. */
const SHORT = 40;

/**
 * The options of a decision that a click can settle, the recommended one first:
 * one question with up to three short options, one to be picked. Anything else
 * needs the whole form.
 */
export function quickOptions(need: HumanNeed, item: Item): readonly string[] | undefined {
  if (need.declaredKind !== 'decision') return undefined;
  const questions = item.request?.questions ?? [];
  const [question] = questions;
  const options = question?.options ?? [];
  if (questions.length !== 1 || question.multiple || !options.length || options.length > 3)
    return undefined;
  if (options.some((option) => option.length > SHORT || option.includes('\n'))) return undefined;
  const pick = recommendedOptions(need)[0];
  return pick && options.includes(pick)
    ? [pick, ...options.filter((option) => option !== pick)]
    : options;
}

/** A decision as buttons: what the thread that asks would do, and the other ways to go. */
export function QuickPick({
  need,
  item,
  options,
  onDecide,
  inWords,
}: {
  need: HumanNeed;
  item: Item;
  options: readonly string[];
  /** Called with the choice as it is sent, and with none when it could not be. */
  onDecide(choice: string | undefined): void;
  /** Shows the whole form, to answer in words. */
  inWords(): void;
}) {
  const chief = useApp((state) => chiefOf(state.threads)?.id);
  const outgoing = useAnswerState(item.threadId, item.id);
  const sent = !!outgoing && outgoing.state !== 'refused';
  const pick = recommendedOptions(need)[0];
  const recommended = pick === options[0] ? pick : undefined;
  const choose = (option: string) => {
    if (sent) return;
    const question = item.request!.questions![0];
    const values = { [question.id]: { selected: [option], text: '' } };
    // It joins its project's Decisions at once, and leaves again if it never lands.
    const unsay = justDecided(need, values);
    onDecide(option);
    answer(item.threadId, item.id, values).catch((error: unknown) => {
      unsay();
      onDecide(undefined);
      reportUnscoped(error);
    });
  };
  // ⌘↵ takes the recommendation from anywhere on the page.
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (!recommended || !(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;
    event.preventDefault();
    choose(recommended);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
  return (
    <div className="ic-pick">
      {recommended && (
        <p className="ic-rec">
          {need.threadId === chief && <ChiefMark size={22} still />}
          <span>
            {need.threadTitle} recommends <b>{recommended}</b>
          </span>
        </p>
      )}
      <div className="ic-acts">
        {options.map((option) => (
          <button
            key={option}
            className={`btn ${option === recommended ? 'pri' : 'ring'}`}
            type="button"
            disabled={sent}
            onClick={() => choose(option)}
          >
            {option}
            {option === recommended && <kbd>⌘↵</kbd>}
          </button>
        ))}
        <button className="link" type="button" disabled={sent} onClick={inWords}>
          Answer in my own words
        </button>
      </div>
    </div>
  );
}
