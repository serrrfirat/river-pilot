import { useMemo } from 'react';
import { pendingSends, useOutbox, type SendState } from '../../outbox';
import type { Item, Thread } from '../../types';
import { messageOf } from '../../userMessage';
import { useTranscript } from '../../useTranscript';
import { isWorking } from './model';
import { transcripts } from './store';

const NO_ITEMS: Item[] = [];

/** One thing the user said about a card, and what came back. */
export interface Said {
  id: string;
  words: string;
  /** How far the message is, until its thread has it. */
  sending?: SendState;
  reply?: Item;
  /** The thread is still on it. */
  open: boolean;
}

/** A message about a card, split into the card's quote and the user's words under it. */
function splitQuote(text: string): { quote: string[]; words: string } | undefined {
  if (!text.startsWith('> ')) return undefined;
  const lines = text.split('\n');
  const end = lines.findIndex((line) => !line.startsWith('>'));
  if (end < 0) return undefined;
  return { quote: lines.slice(0, end), words: lines.slice(end).join('\n').trim() };
}

/** The thread a quote's first line links, which stays when the thread or project is renamed. */
const linked = (line: string) => /\]\((thread:[^)]+)\)/.exec(line)?.[1];

/**
 * Whether `quote` is of the card `about` quotes now: the same card by its first
 * two lines (where it is from and what it asks), whatever the rest has become.
 */
function sameCard(quote: readonly string[], about: readonly string[]): boolean {
  if (quote[1] !== about[1]) return false;
  const from = linked(about[0] ?? '');
  return from ? linked(quote[0] ?? '') === from : quote[0] === about[0];
}

const saysSomething = (item: Item) =>
  item.kind === 'assistant' &&
  item.state !== 'running' &&
  item.display !== 'background' &&
  !!item.text.trim();

/**
 * What was said about one card, oldest first, read from the conversation it was
 * said in: each message that quotes the card, with the last answer before the
 * next message. Nothing about a card is kept anywhere else.
 */
export function saidAbout(items: readonly Item[], about: string, working: boolean): Said[] {
  const card = about.split('\n');
  const said: Said[] = [];
  let current: Said | undefined;
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'peer') {
      current = undefined;
      if (item.kind === 'peer' || messageOf(item).type !== 'text') continue;
      const split = splitQuote(item.text);
      if (!split || !sameCard(split.quote, card)) continue;
      current = { id: item.id, words: split.words, open: false };
      said.push(current);
    } else if (current && saysSomething(item)) current.reply = item;
  }
  if (current && working) current.open = true;
  return said;
}

/** What a thread said once it had the user's answer to `question`. */
export function afterAnswer(
  items: readonly Item[],
  question: string,
  working: boolean,
): Pick<Said, 'reply' | 'open'> {
  let current: Pick<Said, 'reply' | 'open'> | undefined;
  let found: typeof current;
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'peer') {
      const message = messageOf(item);
      current = undefined;
      if (item.kind === 'user' && message.type === 'answer' && message.question === question)
        found = current = { open: false };
    } else if (current && saysSomething(item)) current.reply = item;
  }
  if (current && working) current.open = true;
  // Until the thread has the answer, it is still to come.
  return found ?? { open: true };
}

/** What was said to `chief` about the card `about` quotes, with what is still on its way. */
export function useSaidAbout(chief: Thread, about: string): Said[] {
  const { items } = useTranscript(transcripts, chief.id, NO_ITEMS);
  const outbox = useOutbox(chief.id);
  const working = isWorking(chief);
  return useMemo(() => {
    const card = about.split('\n');
    const said = saidAbout(items, about, working);
    const received = new Set(items.map((item) => item.id));
    for (const { item, state } of pendingSends([], outbox, received)) {
      const split = splitQuote(item.text);
      if (split && sameCard(split.quote, card))
        said.push({ id: item.id, words: split.words, sending: state, open: state !== 'failed' });
    }
    return said;
  }, [items, outbox, about, working]);
}

/** What `threadId` did with the answer to `question`, for the card it was given on. */
export function useAfterAnswer(thread: Thread | undefined, threadId: string, question: string) {
  const { items } = useTranscript(transcripts, threadId, NO_ITEMS);
  const working = !!thread && isWorking(thread);
  return useMemo(() => afterAnswer(items, question, working), [items, question, working]);
}
