import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { retrySubmission } from '../../outbox';
import { reportUnscoped } from '../../report';
import type { Item, Thread } from '../../types';
import { talkToChief } from '../data/askAbout';
import { useAfterAnswer, useSaidAbout } from '../data/cardTalk';
import { chiefOf } from '../data/model';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { ChiefMark } from '../ui/chief';
import { Icon } from '../ui/icons';
import { WorkDots } from '../ui/workDots';

/*
 * Talking to the Chief of Staff about a card, on the card: what was said about it, and the box to
 * say more. Needs you and Daily both show them.
 */

/** What the user and the Chief said about the card `about` quotes; nothing until something is. */
export function CardTalk({ about }: { about: string }) {
  const chief = useApp((state) => chiefOf(state.threads));
  return chief ? <Exchange chief={chief} about={about} /> : null;
}

function Exchange({ chief, about }: { chief: Thread; about: string }) {
  const said = useSaidAbout(chief, about);
  if (!said.length) return null;
  return (
    <div className="ic-talk" role="log" aria-label="What you and your Chief of Staff said">
      {said.map((each) => (
        <div className="ic-said" key={each.id}>
          <p className="ic-me">{each.words}</p>
          {each.sending === 'failed' ? (
            <div className="ic-now">
              <span>Not sent yet</span>
              <button
                className="link"
                type="button"
                onClick={() => void retrySubmission(each.id).catch(reportUnscoped)}
              >
                Try again
              </button>
            </div>
          ) : (
            <>
              {each.reply && <Reply item={each.reply} mark={<ChiefMark size={22} still />} />}
              {each.open && <Working words={each.reply ? 'Still on it' : 'Thinking'} />}
            </>
          )}
        </div>
      ))}
      <button
        className="link ic-more"
        type="button"
        onClick={() => go({ page: 'chief', tab: 'conversation' })}
      >
        Open the conversation
      </button>
    </div>
  );
}

function Reply({ item, mark }: { item: Item; mark?: ReactNode }) {
  return (
    <div className="ic-reply">
      {mark}
      <div className="md-body">
        <Markdown text={item.text} at={item.at} threadId={item.threadId} />
      </div>
    </div>
  );
}

function Working({ words }: { words: string }) {
  return (
    <div className="ic-now" role="status">
      <WorkDots kind="think" />
      <span>{words}</span>
    </div>
  );
}

/** What the user chose, and what the thread that asked did with it. */
export function Outcome({
  need,
  question,
  choice,
}: {
  need: HumanNeed;
  question: string;
  choice: string;
}) {
  const thread = useApp((state) => state.threads.find((each) => each.id === need.threadId));
  const { reply, open } = useAfterAnswer(thread, need.threadId, question);
  return (
    <div className="ic-out">
      <p className="ic-now">
        <Icon name="check" size={16} stroke={2.4} />
        <span>
          You chose <b>{choice}</b>
        </span>
      </p>
      {reply && <Reply item={reply} />}
      {open && <Working words={reply ? 'Still on it' : `${need.threadTitle} is on it`} />}
    </div>
  );
}

const SIZES_ITSELF = typeof CSS !== 'undefined' && !!CSS.supports?.('field-sizing', 'content');

/**
 * Under every card, a line to the Chief of Staff about it: what it means, what
 * to do instead, or to have it done. It goes with the card's words quoted, and
 * the answer shows on the card (`CardTalk`).
 */
export function TalkBox({
  about,
  placeholder = 'Suggest something else, or ask your Chief of Staff',
}: {
  about: string;
  placeholder?: string;
}) {
  const chief = useApp((state) => chiefOf(state.threads));
  const [words, setWords] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  // The box grows with what's typed, where the engine doesn't size it itself.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || SIZES_ITSELF) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [words]);
  if (!chief) return null;
  const ask = () => {
    if (!words.trim()) return;
    const sent = words;
    setWords('');
    // What couldn't go comes back to the box, above anything typed since.
    talkToChief(chief, about, sent).catch(() =>
      setWords((now) => (now.trim() ? `${sent}\n${now}` : sent)),
    );
  };
  // Enter sends here, and only here: not the card's own answer under ⌘↵.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return;
    event.stopPropagation();
    if (event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    ask();
  };
  return (
    <form
      className="dec-chief"
      onSubmit={(event) => {
        event.preventDefault();
        ask();
      }}
    >
      <ChiefMark size={22} still />
      <textarea
        ref={box}
        rows={1}
        value={words}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => setWords(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <button
        className="send"
        type="submit"
        disabled={!words.trim()}
        aria-label="Send to your Chief of Staff"
        title="Send to your Chief of Staff"
      >
        <Icon name="up" size={16} stroke={2.2} />
      </button>
    </form>
  );
}
