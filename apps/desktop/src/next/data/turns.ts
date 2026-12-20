import type { Item } from '../../types';
import { messageOf, userMessageText } from '../../userMessage';

/** Who asked for a turn's work: the user, by asking or answering; another thread; or the clock. */
export type Asker = 'you' | 'answered' | 'thread' | 'scheduled';

/** One request and what the thread said once it had done it. */
export interface Turn {
  key: string;
  /** What started it, in a line: a message from the user, another thread or River Pilot's clock. */
  asked?: { by: Asker; from?: string; words: string; at?: string };
  /** Its last answer: what the thread said when it was through, or so far. */
  reply?: Item;
  /** The thread is still on it. */
  open: boolean;
  /** When it last moved: its answer, else its request. */
  at?: string;
}

/**
 * A thread's transcript as the requests it took and what it said after each,
 * oldest first. Only a turn's last answer stands for it: the notes it wrote on
 * the way ("I'll look at…") are the thread's own working, not news.
 */
export function turnsOf(items: readonly Item[], running: boolean): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | undefined;
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'peer') {
      current = { key: item.id, asked: askedOf(item), open: false, at: item.at };
      turns.push(current);
    } else if (
      item.kind === 'assistant' &&
      item.state !== 'running' &&
      item.display !== 'background' &&
      item.text.trim()
    ) {
      if (!current) {
        current = { key: item.id, open: false };
        turns.push(current);
      }
      current.reply = item;
      current.at = item.at ?? current.at;
    }
  }
  if (running && current) current.open = true;
  return turns;
}

function askedOf(item: Item): Turn['asked'] {
  const at = item.at;
  if (item.kind === 'peer') return { by: 'thread', from: item.from, words: lineOf(item.text), at };
  const message = messageOf(item);
  switch (message.type) {
    case 'answer': {
      // What the user picked or wrote, question by question.
      const picked = message.questions
        .map(({ answer }) =>
          answer?.skipped
            ? 'skipped'
            : [...(answer?.selected ?? []), answer?.text ?? '']
                .filter((part) => part.trim())
                .join(', '),
        )
        .filter(Boolean);
      return { by: 'answered', words: lineOf(picked.join('; ') || userMessageText(item)), at };
    }
    case 'request':
      return { by: 'thread', from: message.from, words: lineOf(message.text), at };
    case 'notice':
      return { by: 'scheduled', words: lineOf(userMessageText(item)), at };
    default:
      return { by: 'you', words: lineOf(userMessageText(item)), at };
  }
}

/** The first line someone wrote, as plain words: what they quoted is left out. */
export function lineOf(text: string, limit = 160): string {
  const line =
    text
      .split('\n')
      .map((each) => each.trim())
      .find((each) => each && !each.startsWith('>') && !each.startsWith('```')) ?? '';
  const words = plainWords(line);
  return words.length > limit ? `${words.slice(0, limit - 1).trimEnd()}…` : words;
}

/** The first paragraph of Markdown as plain words. */
export function firstParagraph(text: string): string {
  return plainWords(text.trim().split(/\n\s*\n/)[0] ?? '');
}

function plainWords(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*(#+|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Whether the turns' times are all but one moment, as a session brought over
 * from another tool before River Pilot kept its times reads: those times say
 * when it was brought over, not when the work happened, so they aren't shown.
 */
export function bunched(turns: readonly Turn[]): boolean {
  const times = turns.map((turn) => Date.parse(turn.at ?? '')).filter(Number.isFinite);
  if (times.length < 3) return false;
  return Math.max(...times) - Math.min(...times) < 5_000;
}
